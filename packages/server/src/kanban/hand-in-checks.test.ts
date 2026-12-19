import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BugProof } from "@aftermath/contracts";
import { Effect } from "effect";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { parseStoredBugProof, reviewBugSection } from "./card-fields.js";
import {
  bugTestAtBase,
  HAND_IN_PASSED_LINE,
  HAND_IN_REFUSALS_MAX,
  handInDecision,
  handInFixPrompt,
  type HandInOutcome,
  handInReviewSection,
  type HandInRunner,
  needsBugBaseRun,
  refusalsInARow,
  runHandInChecks,
  setupErrorLine,
} from "./hand-in-checks.js";
import type { CheckOutcome } from "./merge-checks.js";

const run = <A>(e: Effect.Effect<A>) => Effect.runPromise(e);

/** A runner answering by command, recording where each ran. */
const runner = (answers: Record<string, CheckOutcome | null>, calls: Array<[string, string]> = []): HandInRunner => (cwd, command) =>
  Effect.sync(() => {
    calls.push([cwd, command]);
    return command in answers ? answers[command]! : { kind: "passed" };
  });

const failed = (tail: string, exitCode = 1): CheckOutcome => ({ kind: "failed", exitCode, tail, timedOut: false });

describe("runHandInChecks", () => {
  test("pass: every check ran in the worktree (each in its dir)", async () => {
    const calls: Array<[string, string]> = [];
    const out = await run(
      runHandInChecks({
        worktree: "/wt",
        checks: [
          { label: "typecheck", dir: "", command: "tsc" },
          { label: "unit tests: packages/a", dir: "packages/a", command: "vp test" },
          { label: "skipped", dir: "", command: "", skip: "no script" },
        ],
        run: runner({}, calls),
      }),
    );
    expect(out).toEqual({ kind: "passed" });
    expect(calls).toEqual([
      ["/wt", "tsc"],
      ["/wt/packages/a", "vp test"],
    ]);
  });

  test("fail: every failure is collected with its output's tail", async () => {
    const out = await run(
      runHandInChecks({
        worktree: "/wt",
        checks: [
          { label: "typecheck", dir: "", command: "tsc" },
          { label: "unit", dir: "", command: "test" },
        ],
        run: runner({ tsc: failed("error TS2322: nope"), test: failed("FAIL x.test.ts\nexpected 201, got 200") }),
      }),
    );
    expect(out.kind).toBe("failed");
    expect(out.kind === "failed" ? out.failures.map((f) => f.label) : []).toEqual(["typecheck", "unit"]);
    expect(out.kind === "failed" ? out.failures[1]!.tail : "").toContain("expected 201, got 200");
  });

  test("a check the harness could not run never refuses (unchecked)", async () => {
    expect(
      (await run(runHandInChecks({ worktree: "/wt", checks: [{ label: "t", dir: "", command: "x" }], run: runner({ x: null }) }))).kind,
    ).toBe("unchecked");
    const missing = await run(
      runHandInChecks({ worktree: "/wt", checks: [{ label: "t", dir: "", command: "x" }], run: runner({ x: failed("sh: x: command not found", 127) }) }),
    );
    expect(missing.kind).toBe("unchecked");
  });

  test("no check to run: none", async () => {
    expect(await run(runHandInChecks({ worktree: "/wt", checks: [], run: runner({}) }))).toEqual({ kind: "none" });
  });
});

describe("handInDecision (the cap)", () => {
  const failing: HandInOutcome = { kind: "failed", failures: [{ label: "typecheck", tail: "error" }] };

  test("passed hands in, with its line", () => {
    expect(handInDecision({ kind: "passed" }, 0)).toEqual({ kind: "hand-in", line: HAND_IN_PASSED_LINE });
    expect(handInDecision({ kind: "none" }, 0)).toEqual({ kind: "hand-in", line: null });
  });

  test("failed refuses until the cap, then hands in with the failures", () => {
    const lines: string[] = [];
    for (let i = 0; i < HAND_IN_REFUSALS_MAX; i++) {
      const d = handInDecision(failing, refusalsInARow(lines));
      expect(d.kind).toBe("refuse");
      lines.push("Started", d.line!);
    }
    expect(refusalsInARow(lines)).toBe(HAND_IN_REFUSALS_MAX);
    const last = handInDecision(failing, refusalsInARow(lines));
    expect(last.kind).toBe("hand-in-failing");
    lines.push(last.line!);
    // The count starts again after a hand-in.
    expect(refusalsInARow(lines)).toBe(0);
    expect(refusalsInARow([...lines, HAND_IN_PASSED_LINE])).toBe(0);
  });

  test("the fix prompt and the reviewer's section carry the output", () => {
    const failures = [{ label: "unit", tail: "expected 201, got 200" }];
    expect(handInFixPrompt(failures, 1, 2)).toContain("expected 201, got 200");
    expect(handInFixPrompt(failures, 1, 2)).toContain("try 1 of 2");
    expect(handInReviewSection(failures)).toContain("expected 201, got 200");
    expect(handInReviewSection(null)).toBeNull();
  });
});

describe("bugTestAtBase", () => {
  let tmp = "";
  afterEach(async () => {
    if (tmp !== "") await rm(tmp, { recursive: true, force: true });
    tmp = "";
  });

  const proof: BugProof = {
    testFile: "src/a.test.ts",
    testName: "returns 201",
    command: "run-the-test",
    failedBefore: "agent says it failed",
    passedAfter: "agent says it passed",
    recordedAt: "2026-12-19T00:00:00.000Z",
  };

  const setup = async () => {
    tmp = await mkdtemp(join(tmpdir(), "hand-in-test-"));
    const worktree = join(tmp, "wt");
    await mkdir(join(worktree, "src"), { recursive: true });
    await writeFile(join(worktree, "src/a.test.ts"), "the card's test");
    return worktree;
  };

  const deps = (outcome: CheckOutcome | null, seen: { file?: string; removed?: string }) => ({
    tmp,
    checkout: (dir: string) => Effect.promise(() => mkdir(dir, { recursive: true }).then(() => true)),
    remove: (dir: string) => Effect.sync(() => void (seen.removed = dir)),
    modules: () => Effect.succeed(true),
    run: ((cwd: string) =>
      Effect.promise(async () => {
        seen.file = await readFile(join(cwd, "src/a.test.ts"), "utf8");
        return outcome;
      })) as HandInRunner,
  });

  test("the card's test runs in the base checkout; failing there is recorded", async () => {
    const worktree = await setup();
    const seen: { file?: string; removed?: string } = {};
    const r = await run(
      bugTestAtBase({ worktree, baseSha: "abc123def456", proof, now: new Date(0), deps: deps(failed("expected 201, got 200"), seen) }),
    );
    expect(seen.file).toBe("the card's test");
    expect(r).toMatchObject({ result: "failed", sha: "abc123def456", recordedAt: proof.recordedAt });
    expect(r.detail).toContain("expected 201");
    expect(seen.removed).toBeDefined();
    expect(existsSync(seen.removed!)).toBe(false);
  });

  test("passing at the base is recorded, and the reviewer is told", async () => {
    const worktree = await setup();
    const r = await run(bugTestAtBase({ worktree, baseSha: "abc", proof, now: new Date(0), deps: deps({ kind: "passed" }, {}) }));
    expect(r.result).toBe("passed");
    const stored = parseStoredBugProof(JSON.stringify({ ...proof, atBase: r }));
    expect(stored?.atBase?.result).toBe("passed");
    expect(needsBugBaseRun(stored)).toBe(false);
    expect(reviewBugSection(stored, (t) => t)).toContain("PASSED there");
  });

  test("a re-recorded test needs its base run again", () => {
    const atBase = { result: "failed" as const, sha: "a", detail: "", checkedAt: "x", recordedAt: "old" };
    expect(needsBugBaseRun({ ...proof, atBase })).toBe(true);
    expect(needsBugBaseRun(proof)).toBe(true);
    expect(needsBugBaseRun(null)).toBe(false);
  });

  test("a run that never reached its test at the base is not counted as its failure", async () => {
    const worktree = await setup();
    const missing = await run(
      bugTestAtBase({
        worktree,
        baseSha: "abc",
        proof,
        now: new Date(0),
        deps: deps(failed("Error: Cannot find module './fixtures/orders.js' imported from src/a.test.ts"), {}),
      }),
    );
    expect(missing.result).toBe("unchecked");
    expect(missing.detail).toContain("Cannot find module");
    const tool = await run(bugTestAtBase({ worktree, baseSha: "abc", proof, now: new Date(0), deps: deps(failed("sh: vp: command not found", 127), {}) }));
    expect(tool.result).toBe("unchecked");
    expect(setupErrorLine("FAIL src/a.test.ts\nexpected 201, got 200")).toBeNull();
  });

  test("a test file outside the repository is not run", async () => {
    const worktree = await setup();
    const r = await run(
      bugTestAtBase({ worktree, baseSha: "abc", proof: { ...proof, testFile: "../x" }, now: new Date(0), deps: deps({ kind: "passed" }, {}) }),
    );
    expect(r.result).toBe("unchecked");
  });
});
