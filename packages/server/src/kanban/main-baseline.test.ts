import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestReport } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as MainTestResults from "../db/main-test-results.js";
import * as Projects from "../db/projects.js";
import {
  baselineStep,
  type BranchVsMain,
  NO_BRANCH_INFO,
  failedSuiteStep,
  failureVerdict,
  type MainTestResult,
  outcomeWithBaseline,
  ownFailureLine,
  redOnMainFailures,
  redOnMainLine,
  reportWithBaseline,
  rerunFailedLine,
} from "./main-baseline.js";
import { stewardStallOf, testCatchUpStep } from "./pipeline.js";
import { decodeReport, reportMainCheck } from "./test-run.js";

/*
 * Harness 2026-12-13 (card "compare test failures with main's baseline and re-run only the failed
 * tests"): the decision table. The machine picker card (e83590f6) ran its suite 5 times with the
 * same 2 failures, each one "Tests failed on an old main → testing again, no round spent"; one of
 * them (phase-4 › four-chats-narrow) passed on main and was the card's own.
 */

/** A main commit before the card's merge base (the branch holds it; main went on from it). */
const OLDER_MAIN = "9".repeat(40);
/** The card's merge base with main. */
const OLD_MAIN = "a".repeat(40);
const NEW_MAIN = "b".repeat(40);
const OWN = "phase-4.spec.ts › four-chats-narrow";
const RED = "phase-10-audit.spec.ts › console is clean";
const NEW = "phase-9.spec.ts › brand new test";

const result = (name: string, failed: boolean, sha: string): MainTestResult => ({
  name,
  failed,
  sha,
  source: failed ? "main-check" : "nightly",
  at: "2026-12-13T10:00:00.000Z",
});
/** The card's branch is based on OLD_MAIN (it holds OLDER_MAIN too); main moved to NEW_MAIN since. */
const holdsOld: BranchVsMain = {
  holds: (sha) => sha === OLD_MAIN || sha === OLDER_MAIN,
  atOrAfterBase: (sha) => sha === OLD_MAIN || sha === NEW_MAIN,
};

describe("one failure against main's baseline", () => {
  test("harness 2026-12-23: failed only on a newer main the branch lacks: unknown (catch up and re-run there, never judged on a stale main)", () => {
    expect(failureVerdict(RED, result(RED, true, NEW_MAIN), holdsOld)).toEqual({ kind: "unknown", name: RED });
  });
  test("harness 2026-12-23: the result at the branch's merge base wins over a newer latest", () => {
    // Latest: passes on a newer main; at the base (the history): failed the same way.
    const atBase = { ...result(RED, true, OLD_MAIN), message: "Error: timeout of 30000ms exceeded" };
    expect(
      failureVerdict(RED, result(RED, false, NEW_MAIN), holdsOld, { atBase, cardMessage: "Error: timeout of 30500ms exceeded" }),
    ).toEqual({ kind: "red-on-main", name: RED, mainSha: OLD_MAIN });
    // Passed at the base: the card's own.
    expect(failureVerdict(RED, result(RED, true, NEW_MAIN), holdsOld, { atBase: result(RED, false, OLD_MAIN) })).toEqual({
      kind: "own",
      name: RED,
      mainSha: OLD_MAIN,
    });
  });
  test("harness 2026-12-23: red on main but failing another way is no pass", () => {
    const onMain = { ...result(RED, true, OLD_MAIN), message: "expect(locator).toHaveText(expected) failed" };
    expect(failureVerdict(RED, onMain, holdsOld, { cardMessage: "TypeError: Cannot read properties of undefined" })).toEqual({
      kind: "unknown",
      name: RED,
    });
    // Same way (only numbers and paths differ): main's.
    expect(
      failureVerdict(RED, { ...onMain, message: "Test timeout of 30000ms exceeded at /tmp/a/x.ts" }, holdsOld, {
        cardMessage: "Test timeout of 45000ms exceeded at /tmp/b/y.ts",
      }),
    ).toEqual({ kind: "red-on-main", name: RED, mainSha: OLD_MAIN });
  });
  test("passes on a main the branch has: the card's own", () => {
    expect(failureVerdict(OWN, result(OWN, false, OLD_MAIN), holdsOld)).toEqual({ kind: "own", name: OWN, mainSha: OLD_MAIN });
  });
  test("passes only on a main the branch lacks: unknown (main may have fixed it since)", () => {
    expect(failureVerdict(OWN, result(OWN, false, NEW_MAIN), holdsOld)).toEqual({ kind: "unknown", name: OWN });
  });
  test("failed only on an older main the branch is past: unknown (main may have fixed it, the card brought it back)", () => {
    expect(failureVerdict(RED, result(RED, true, OLDER_MAIN), holdsOld)).toEqual({ kind: "unknown", name: RED });
  });
  test("fails at the card's merge base itself: red on main", () => {
    expect(failureVerdict(RED, result(RED, true, OLD_MAIN), holdsOld)).toEqual({ kind: "red-on-main", name: RED, mainSha: OLD_MAIN });
  });
  test("nothing known about the branch: a failure on main is unknown, never red on main", () => {
    expect(failureVerdict(RED, result(RED, true, NEW_MAIN), NO_BRANCH_INFO)).toEqual({ kind: "unknown", name: RED });
  });
  test("no result on main: unknown", () => {
    expect(failureVerdict(NEW, undefined, holdsOld)).toEqual({ kind: "unknown", name: NEW });
  });
});

describe("what a failed suite does", () => {
  const red = failureVerdict(RED, result(RED, true, OLD_MAIN), holdsOld);
  const own = failureVerdict(OWN, result(OWN, false, OLD_MAIN), holdsOld);
  const unknown = failureVerdict(NEW, undefined, holdsOld);

  test("every failure red on main: not blocking, the card passes", () => {
    expect(baselineStep({ verdicts: [red], omitted: 0, catchUp: true })).toEqual({ kind: "pass" });
    expect(baselineStep({ verdicts: [red], omitted: 0, catchUp: false })).toEqual({ kind: "pass" });
  });
  test("failures the report only counted are never passed", () => {
    expect(baselineStep({ verdicts: [red], omitted: 1, catchUp: false })).toEqual({ kind: "fail" });
  });
  test("the machine picker: main moved, one failure red on main, one its own → a fix round now, no old-main retest", () => {
    // Before: `testCatchUpStep` alone said "test again" (main moved, not yet tried on that commit).
    expect(testCatchUpStep({ autoPipeline: true, updateFromMain: true, behind: { main: "main", mainSha: NEW_MAIN }, tried: false, tries: 0 })).toBe(true);
    expect(baselineStep({ verdicts: [red, own], omitted: 0, catchUp: true })).toEqual({ kind: "fix" });
    expect(baselineStep({ verdicts: [own, unknown], omitted: 0, catchUp: true })).toEqual({ kind: "fix" });
  });
  test("main moved and nothing says it is the card's: catch up, re-running only the failures not red on main", () => {
    expect(baselineStep({ verdicts: [red, unknown], omitted: 0, catchUp: true })).toEqual({ kind: "catch-up", rerun: [NEW] });
  });
  test("main did not move (or already tried on it): a fix round as before", () => {
    expect(baselineStep({ verdicts: [unknown], omitted: 0, catchUp: false })).toEqual({ kind: "fail" });
    expect(baselineStep({ verdicts: [], omitted: 2, catchUp: false })).toEqual({ kind: "fail" });
  });
});

describe("the Test stage's step for a failed suite (failedSuiteStep, as testEndWrite runs it)", () => {
  const red = failureVerdict(RED, result(RED, true, OLD_MAIN), holdsOld);
  const own = failureVerdict(OWN, result(OWN, false, OLD_MAIN), holdsOld);
  const unknown = failureVerdict(NEW, undefined, holdsOld);
  const base = { omitted: 0, catchUp: true, main: "main", mergeBase: OLD_MAIN } as const;

  test("regression (machine picker e83590f6): main moved, its own failure passes on main → a fix round now, never an old-main retest", () => {
    expect(failedSuiteStep({ ...base, verdicts: [red, own] })).toEqual({
      kind: "fix",
      lines: ["Own failure: “phase-4.spec.ts › four-chats-narrow” passes on main at aaaaaaa → back to the agent as a fix round"],
    });
  });
  test("main moved, failures unknown to main: retest re-running only those failed tests, since the old merge base", () => {
    expect(failedSuiteStep({ ...base, verdicts: [red, unknown] })).toEqual({
      kind: "retest",
      rerun: { tests: [NEW], sinceSha: OLD_MAIN },
      lines: ["Re-running only the 1 failed test and the specs main's new commits affect"],
    });
  });
  test("a failure only counted, or a clipped name: the retest runs the whole selection again", () => {
    expect(failedSuiteStep({ ...base, verdicts: [unknown], omitted: 3 })).toEqual({ kind: "retest", rerun: null, lines: [] });
    const clipped = failureVerdict("phase-9.spec.ts › a very long…", undefined, holdsOld);
    expect(failedSuiteStep({ ...base, verdicts: [clipped] })).toEqual({ kind: "retest", rerun: null, lines: [] });
  });
  test("main did not move: a fix round, as before", () => {
    expect(failedSuiteStep({ ...base, catchUp: false, verdicts: [unknown] })).toEqual({ kind: "fix", lines: [] });
  });
});

describe("the report and the activity name the test and main's sha", () => {
  const report: TestReport = {
    passed: 10,
    failed: 2,
    durationMs: 1,
    failures: [
      { name: RED, message: "1 console error" },
      { name: OWN, message: "permission toggle clipped" },
    ],
  };
  const red = failureVerdict(RED, result(RED, true, OLD_MAIN), holdsOld);
  const own = failureVerdict(OWN, result(OWN, false, OLD_MAIN), holdsOld);

  test("a failure red on main moves to pre-existing (not counted); the own one says main passes it", () => {
    expect(reportWithBaseline(report, [red, own])).toEqual({
      passed: 10,
      failed: 1,
      durationMs: 1,
      failures: [{ name: OWN, message: "Passes on main at aaaaaaa. permission toggle clipped" }],
      preExisting: [{ name: RED, message: "Also fails on main at aaaaaaa. 1 console error" }],
    });
  });
  test("every failure red on main: the outcome is a pass, the failures listed", () => {
    const only: TestReport = { ...report, failed: 1, failures: [report.failures[0]!] };
    const out = outcomeWithBaseline({ kind: "failed", report: only }, [red]);
    expect(out.kind).toBe("passed");
    expect(out.kind === "passed" ? out.report : null).toMatchObject({ failed: 0, failures: [], preExisting: [{ name: RED }] });
  });
  test("an own failure keeps the outcome failed", () => {
    expect(outcomeWithBaseline({ kind: "failed", report }, [red, own]).kind).toBe("failed");
  });
  test("no verdict changes nothing", () => {
    const failed = { kind: "failed" as const, report };
    expect(outcomeWithBaseline(failed, [failureVerdict(RED, undefined, holdsOld)])).toBe(failed);
  });
  test("activity lines (exact copy); none of them is the old-main stall", () => {
    expect(redOnMainLine(RED, NEW_MAIN)).toBe(
      "Red on main: “phase-10-audit.spec.ts › console is clean” also fails on main at bbbbbbb → not blocking, listed in the test report",
    );
    expect(ownFailureLine(OWN, OLD_MAIN)).toBe(
      "Own failure: “phase-4.spec.ts › four-chats-narrow” passes on main at aaaaaaa → back to the agent as a fix round",
    );
    expect(rerunFailedLine(1, "main")).toBe("Re-running only the 1 failed test and the specs main's new commits affect");
    for (const line of [redOnMainLine(RED, NEW_MAIN), ownFailureLine(OWN, OLD_MAIN), rerunFailedLine(2, "main")]) {
      expect(stewardStallOf(line)).toBeNull();
    }
  });
});

describe("main's baseline table", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const boot = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
    const dir = mkdtempSync(join(tmpdir(), "main-baseline-"));
    dirs.push(dir);
    return Effect.runPromise(body.pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie));
  };

  test("keeps the latest result of each test, with its sha and source; an older one never replaces it", async () => {
    const got = await boot(
      Effect.gen(function* () {
        const project = yield* Projects.insertOrGet({ name: "p", path: "/tmp/main-baseline-project" });
        yield* MainTestResults.record(project.id, [{ name: OWN, failed: false }, { name: RED, failed: false }], {
          sha: OLD_MAIN,
          source: "nightly",
          at: "2026-12-13T01:00:00.000Z",
        });
        yield* MainTestResults.record(project.id, [{ name: RED, failed: true }], {
          sha: NEW_MAIN,
          source: "main-check",
          at: "2026-12-13T12:00:00.000Z",
        });
        // A late write of an older run.
        yield* MainTestResults.record(project.id, [{ name: RED, failed: false }], {
          sha: OLD_MAIN,
          source: "nightly",
          at: "2026-12-13T02:00:00.000Z",
        });
        return yield* MainTestResults.latest(project.id, [OWN, RED, NEW]);
      }),
    );
    expect(got.get(OWN)).toMatchObject({ failed: false, sha: OLD_MAIN, source: "nightly" });
    expect(got.get(RED)).toMatchObject({ failed: true, sha: NEW_MAIN, source: "main-check" });
    expect(got.has(NEW)).toBe(false);
  });

  // Harness 2026-12-23: the latest row alone lost how a test fared at the commit a card is built on.
  test("the history keeps each test's result per sha with the failure's first line; the latest row keeps the line too", async () => {
    const got = await boot(
      Effect.gen(function* () {
        const project = yield* Projects.insertOrGet({ name: "p", path: "/tmp/main-baseline-history" });
        yield* MainTestResults.record(project.id, [{ name: RED, failed: true, message: "Error: boom\n    at x.ts:1" }], {
          sha: OLD_MAIN,
          source: "nightly",
          at: "2026-12-13T01:00:00.000Z",
        });
        yield* MainTestResults.record(project.id, [{ name: RED, failed: false }], {
          sha: NEW_MAIN,
          source: "merge-check",
          at: "2026-12-13T12:00:00.000Z",
        });
        return {
          latest: yield* MainTestResults.latest(project.id, [RED]),
          atOld: yield* MainTestResults.atSha(project.id, [RED, OWN], OLD_MAIN),
          atNew: yield* MainTestResults.atSha(project.id, [RED], NEW_MAIN),
        };
      }),
    );
    expect(got.latest.get(RED)).toMatchObject({ failed: false, sha: NEW_MAIN });
    expect(got.latest.get(RED)?.message).toBeUndefined();
    expect(got.atOld.get(RED)).toMatchObject({ failed: true, sha: OLD_MAIN, message: "Error: boom" });
    expect(got.atOld.has(OWN)).toBe(false);
    expect(got.atNew.get(RED)).toMatchObject({ failed: false });
  });

  // Harness 2026-12-14: the table had 0 rows, so every failure was unknown and red-on-main never
  // fired. The decision with no row, then with the rows a main check writes.
  test("the decision: no row → unknown (a round); the main check's rows → red on main (no round) or the card's own", async () => {
    const got = await boot(
      Effect.gen(function* () {
        const project = yield* Projects.insertOrGet({ name: "p", path: "/tmp/main-baseline-decision" });
        const decide = () =>
          MainTestResults.latest(project.id, [OWN, RED]).pipe(
            Effect.map((onMain) => [OWN, RED].map((name) => failureVerdict(name, onMain.get(name), holdsOld))),
          );
        const before = yield* decide();
        yield* MainTestResults.record(project.id, [{ name: OWN, failed: false }, { name: RED, failed: true }], {
          sha: OLD_MAIN,
          source: "main-check",
          at: "2026-12-14T07:00:00.000Z",
        });
        return { before, after: yield* decide() };
      }),
    );
    expect(got.before).toEqual([
      { kind: "unknown", name: OWN },
      { kind: "unknown", name: RED },
    ]);
    expect(baselineStep({ verdicts: got.before, omitted: 0, catchUp: false })).toEqual({ kind: "fail" });
    expect(got.after).toEqual([
      { kind: "own", name: OWN, mainSha: OLD_MAIN },
      { kind: "red-on-main", name: RED, mainSha: OLD_MAIN },
    ]);
    expect(baselineStep({ verdicts: got.after.slice(1), omitted: 0, catchUp: false })).toEqual({ kind: "pass" });
    expect(baselineStep({ verdicts: got.after, omitted: 0, catchUp: false })).toEqual({ kind: "fix" });
  });
});

describe("a run's failures that are main's (step 3: the same failure on several cards)", () => {
  const report = (over: Partial<TestReport>): TestReport => ({ passed: 0, failed: 0, durationMs: 1, failures: [], ...over });
  test("those the baseline found red on main, with main's sha", () => {
    const outcome = { kind: "failed" as const, report: report({ failed: 2, failures: [{ name: RED, message: "boom" }, { name: OWN, message: "x" }] }) };
    expect(redOnMainFailures(outcome, [{ kind: "red-on-main", name: RED, mainSha: NEW_MAIN }, { kind: "own", name: OWN, mainSha: NEW_MAIN }])).toEqual([
      { failure: { name: RED, message: "boom" }, mainSha: NEW_MAIN },
    ]);
  });
  test("a run the main check turned green: its pre-existing failures that failed at main", () => {
    const outcome = {
      kind: "passed" as const,
      report: report({ passed: 3, preExisting: [{ name: RED, message: "boom" }] }),
      mainCheck: { sha: NEW_MAIN, passed: [OWN], failed: [RED] },
    };
    expect(redOnMainFailures(outcome, [])).toEqual([{ failure: { name: RED, message: "boom" }, mainSha: NEW_MAIN }]);
    const { mainCheck: _checked, ...unchecked } = outcome;
    expect(redOnMainFailures(unchecked, [])).toEqual([]);
  });
});

describe("the adapter's main check in the report (its own sha, passes and same-way failures)", () => {
  const doc = (mainCheck: unknown) =>
    JSON.stringify({
      schemaVersion: "report-1",
      run: { results: [], summary: { selected: 0, passed: 0, failed: 0 }, ...(mainCheck === undefined ? {} : { mainCheck }) },
    });
  test("read with main's sha as the adapter saw it", () => {
    const parsed = decodeReport(doc({ sha: NEW_MAIN.toUpperCase(), passed: [OWN], failed: [RED] }));
    expect(Option.isSome(parsed) ? reportMainCheck(parsed.value) : "unreadable").toEqual({ sha: NEW_MAIN, passed: [OWN], failed: [RED] });
  });
  test("none, or no usable sha: nothing to record", () => {
    const none = decodeReport(doc(undefined));
    expect(Option.isSome(none) ? reportMainCheck(none.value) : "unreadable").toBeNull();
    const bad = decodeReport(doc({ sha: "main", passed: [OWN], failed: [] }));
    expect(Option.isSome(bad) ? reportMainCheck(bad.value) : "unreadable").toBeNull();
  });
});
