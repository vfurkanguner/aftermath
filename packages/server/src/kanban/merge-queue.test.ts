import { MERGE_CHECK_MAX_CHARS, MERGE_CHECKS_MAX } from "@aftermath/contracts";
import { Option } from "effect";
import { describe, expect, test } from "vite-plus/test";
import type { SavedApproval } from "../db/card-runs.js";
import {
  AFFECTED_E2E_TESTS,
  AFFECTED_UNIT_TESTS,
  affectedFormOf,
  PACKAGING_EXTERNALS,
  DEFAULT_MERGE_CHECKS,
  resolveChecks,
  runnableChecks,
  approvalCovers,
  mergeButtonRefusal,
  mergePreconditions,
  parseMergeAuto,
  parseMergeChecks,
  serializeMergeChecks,
  cleanMergeChecks,
  parseMergePaused,
  queueOrder,
  queuedByOnEnterDone,
  targetCheck,
} from "./merge-queue.js";

/** C3 Task 1: the merge queue's pure parts (spec §1, §2 steps 1–2). */

const card = (
  id: string,
  mergeState: string | null,
  mergeQueuedAt: number | null,
  column: "merge" | "done" | "in_progress" = "merge",
) => ({ id, column, mergeState, mergeQueuedAt }) as const;

describe("queueOrder", () => {
  test("cards in the queue, oldest merge_queued_at first", () => {
    const order = queueOrder([card("c", "queued", 30), card("a", "queued", 10), card("b", "waiting", 20)]);
    expect(order.map((c) => c.id)).toEqual(["a", "b", "c"]);
  });
  test("merging and waiting cards keep their place; merged, failed, conflict, reverted and none are out", () => {
    const order = queueOrder([
      card("m", "merging", 5),
      card("w", "waiting", 6),
      card("q", "queued", 7),
      card("done", "merged", 1),
      card("f", "failed", 2),
      card("x", "conflict", 3),
      card("r", "reverted", 4),
      card("n", null, null),
    ]);
    expect(order.map((c) => c.id)).toEqual(["m", "w", "q"]);
  });
  test("a card outside Merge is never in the queue (Done is on main)", () => {
    expect(queueOrder([card("a", "queued", 1, "in_progress")])).toEqual([]);
    expect(queueOrder([card("d", "queued", 1, "done")])).toEqual([]);
  });
  test("equal times order by id (stable across reads)", () => {
    expect(queueOrder([card("b", "queued", 1), card("a", "queued", 1)]).map((c) => c.id)).toEqual(["a", "b"]);
  });
});

describe("mergePreconditions", () => {
  const ok = { approvalCovers: true, dirty: false, ahead: 2, queuedBy: "pipeline" } as const;
  test("clean, ahead and approved: go", () => {
    expect(mergePreconditions(ok)).toEqual({ kind: "ok" });
  });
  test("uncommitted changes: refused", () => {
    expect(mergePreconditions({ ...ok, dirty: true })).toEqual({
      kind: "refuse",
      reason: "uncommitted changes in the card's worktree",
    });
  });
  test("no commits beyond the base: refused", () => {
    expect(mergePreconditions({ ...ok, ahead: 0 })).toEqual({ kind: "refuse", reason: "no commits beyond the base" });
  });
  test("changed after its approval: refused for the pipeline", () => {
    expect(mergePreconditions({ ...ok, approvalCovers: false })).toEqual({
      kind: "refuse",
      reason: "changed after its approval",
    });
  });
  test("owner-queued skips the approval check only", () => {
    expect(mergePreconditions({ ...ok, approvalCovers: false, queuedBy: "owner" })).toEqual({ kind: "ok" });
    expect(mergePreconditions({ ...ok, approvalCovers: false, dirty: true, queuedBy: "owner" }).kind).toBe("refuse");
    expect(mergePreconditions({ ...ok, approvalCovers: false, ahead: 0, queuedBy: "owner" }).kind).toBe("refuse");
  });
});

describe("approvalCovers", () => {
  const approval: SavedApproval = {
    head: "h",
    treeSha256: "t",
    files: [{ path: "src/a.ts", sha256: "1", untracked: false }],
  };
  test("unchanged since the approval: covered", () => {
    expect(approvalCovers({ approval, files: [{ path: "src/a.ts", sha256: "1", untracked: false }] })).toBe(true);
  });
  test("a test file added after the approval (test turn): still covered", () => {
    expect(
      approvalCovers({
        approval,
        files: [
          { path: "src/a.ts", sha256: "1", untracked: false },
          { path: "src/a.test.ts", sha256: "2", untracked: false },
        ],
      }),
    ).toBe(true);
  });
  test("a product file changed after the approval: not covered", () => {
    expect(approvalCovers({ approval, files: [{ path: "src/a.ts", sha256: "9", untracked: false }] })).toBe(false);
  });
  test("no approval, or the files could not be read: not covered (fail closed)", () => {
    expect(approvalCovers({ approval: null, files: [] })).toBe(false);
    expect(approvalCovers({ approval, files: null })).toBe(false);
  });
});

describe("targetCheck", () => {
  test("the checkout on the card's base branch: the target", () => {
    expect(targetCheck({ headBranch: "main", detached: false, baseRef: "main" })).toEqual({ kind: "ok", target: "main" });
  });
  test("a full ref name for the base compares by branch", () => {
    expect(targetCheck({ headBranch: "main", detached: false, baseRef: "refs/heads/main" })).toEqual({
      kind: "ok",
      target: "main",
    });
  });
  test("another branch checked out: wait", () => {
    expect(targetCheck({ headBranch: "feature", detached: false, baseRef: "main" })).toEqual({
      kind: "wait",
      reason: "the checkout is on feature, not main",
    });
  });
  test("detached HEAD: wait", () => {
    expect(targetCheck({ headBranch: null, detached: true, baseRef: "main" })).toEqual({
      kind: "wait",
      reason: "detached HEAD",
    });
  });
  test("no base branch recorded for the card: wait", () => {
    expect(targetCheck({ headBranch: "main", detached: false, baseRef: null })).toEqual({
      kind: "wait",
      reason: "the card's base branch is unknown",
    });
  });
});

describe("entering Done", () => {
  test("queued only with merge.auto on, by whoever moved it", () => {
    expect(queuedByOnEnterDone({ auto: true, by: "pipeline" })).toBe("pipeline");
    expect(queuedByOnEnterDone({ auto: true, by: "owner" })).toBe("owner");
    expect(queuedByOnEnterDone({ auto: false, by: "owner" })).toBeNull();
  });
});

describe("settings", () => {
  test("merge.auto defaults on; only \"false\" turns it off", () => {
    expect(parseMergeAuto(Option.none())).toBe(true);
    expect(parseMergeAuto(Option.some("false"))).toBe(false);
    expect(parseMergeAuto(Option.some("true"))).toBe(true);
    expect(parseMergeAuto(Option.some("junk"))).toBe(true);
  });
  test("merge.paused defaults off; only \"true\" pauses", () => {
    expect(parseMergePaused(Option.none())).toBe(false);
    expect(parseMergePaused(Option.some("true"))).toBe(true);
    expect(parseMergePaused(Option.some("junk"))).toBe(false);
  });
  test("merge.checks: a JSON list of commands, else the default", () => {
    // No install entry: the harness installs before the checks (merge-deps.ts); the task cache off.
    expect(DEFAULT_MERGE_CHECKS).toEqual(["npx vp run --no-cache -r typecheck", AFFECTED_UNIT_TESTS, PACKAGING_EXTERNALS]);
    expect(parseMergeChecks(Option.none())).toEqual(DEFAULT_MERGE_CHECKS);
    expect(parseMergeChecks(Option.some('["make check", " npm test "]'))).toEqual(["make check", "npm test"]);
    expect(parseMergeChecks(Option.some("[]"))).toEqual([]);
    expect(parseMergeChecks(Option.some("not json"))).toEqual(DEFAULT_MERGE_CHECKS);
    expect(parseMergeChecks(Option.some('[1, ""]'))).toEqual(DEFAULT_MERGE_CHECKS);
  });
  test("merge.checks: a list saved as an earlier default reads as today's, so it gets the packaging check", () => {
    // Follow-ups B: any edit in Board settings stored the default of its day; those boards would
    // otherwise merge an unbundled import without the packaging externals check.
    expect(parseMergeChecks(Option.some(JSON.stringify(["npx vp run --no-cache -r typecheck", AFFECTED_UNIT_TESTS])))).toEqual(
      DEFAULT_MERGE_CHECKS,
    );
    expect(
      parseMergeChecks(Option.some(JSON.stringify(["pnpm install --prefer-offline", "npx vp run -r typecheck", AFFECTED_UNIT_TESTS]))),
    ).toEqual(DEFAULT_MERGE_CHECKS);
    expect(parseMergeChecks(Option.some(JSON.stringify([" npx vp run -r typecheck ", AFFECTED_UNIT_TESTS])))).toContain(PACKAGING_EXTERNALS);
    // The owner's own list stays theirs, even one without the check.
    expect(parseMergeChecks(Option.some(JSON.stringify([AFFECTED_UNIT_TESTS, "npx vp run --no-cache -r typecheck"])))).toEqual([
      AFFECTED_UNIT_TESTS,
      "npx vp run --no-cache -r typecheck",
    ]);
    expect(parseMergeChecks(Option.some(JSON.stringify([AFFECTED_UNIT_TESTS])))).toEqual([AFFECTED_UNIT_TESTS]);
  });
  test("merge.checks: the owner removes packaging-externals in Board settings and it stays out (follow-ups E)", () => {
    const withoutPackaging = ["npx vp run --no-cache -r typecheck", AFFECTED_UNIT_TESTS];
    // Saved by this release: read back as saved, not upgraded to the default.
    expect(parseMergeChecks(Option.some(serializeMergeChecks(withoutPackaging)))).toEqual(withoutPackaging);
    expect(parseMergeChecks(Option.some(serializeMergeChecks(DEFAULT_MERGE_CHECKS)))).toEqual(DEFAULT_MERGE_CHECKS);
    // AFT-569: on a non-vp project, a verbatim saved DEFAULT_MERGE_CHECKS falls back to that project's defaults.
    const npmDefaults = ["npm run typecheck", "npm run test"];
    expect(parseMergeChecks(Option.some(serializeMergeChecks(DEFAULT_MERGE_CHECKS)), npmDefaults)).toEqual(npmDefaults);
    expect(parseMergeChecks(Option.some(serializeMergeChecks([])), npmDefaults)).toEqual([]);
    expect(parseMergeChecks(Option.some(serializeMergeChecks([])))).toEqual([]);
    // A blank entry or an install entry: as with the plain list.
    expect(parseMergeChecks(Option.some(serializeMergeChecks(["", "x"])))).toEqual(DEFAULT_MERGE_CHECKS);
    expect(parseMergeChecks(Option.some(serializeMergeChecks(["pnpm install", "x"])))).toEqual(["x"]);
  });
  test("merge.checks: a leftover pnpm install entry is dropped (the harness's step now)", () => {
    expect(parseMergeChecks(Option.some('["pnpm install --prefer-offline", "npx vp run -r typecheck"]'))).toEqual([
      "npx vp run -r typecheck",
    ]);
    expect(parseMergeChecks(Option.some('[" pnpm i ", "pnpm install"]'))).toEqual([]);
    expect(parseMergeChecks(Option.some('["pnpm installer-check", "npm install"]'))).toEqual(["pnpm installer-check", "npm install"]);
  });
  test("SetMergeSettings: checks trimmed, blank ones dropped, too many or too long refused", () => {
    expect(cleanMergeChecks([" make check ", "", "  ", "npm test"])).toEqual(["make check", "npm test"]);
    expect(cleanMergeChecks([])).toEqual([]);
    // Stored as JSON, they read back the same.
    expect(parseMergeChecks(Option.some(JSON.stringify(cleanMergeChecks([" a ", "b"]))))).toEqual(["a", "b"]);
    expect(cleanMergeChecks(Array.from({ length: MERGE_CHECKS_MAX + 1 }, (_, i) => `c${i}`))).toBeNull();
    expect(cleanMergeChecks(["x".repeat(MERGE_CHECK_MAX_CHARS + 1)])).toBeNull();
  });
});

describe("mergeButtonRefusal (the owner's Merge button)", () => {
  test("queues a card in Merge (or one that passed Merge into Done) that is not merged, reverted or in the queue", () => {
    expect(mergeButtonRefusal({ column: "merge", mergeState: null })).toBeNull();
    expect(mergeButtonRefusal({ column: "merge", mergeState: "failed" })).toBeNull();
    expect(mergeButtonRefusal({ column: "merge", mergeState: "conflict" })).toBeNull();
    expect(mergeButtonRefusal({ column: "done", mergeState: null })).toBeNull();
  });
  test("refuses outside Merge and Done, merged, reverted, and already queued", () => {
    expect(mergeButtonRefusal({ column: "review", mergeState: null })).toBe("the card is not in Merge or Done");
    expect(mergeButtonRefusal({ column: "done", mergeState: "merged" })).toBe("the card is already merged");
    expect(mergeButtonRefusal({ column: "done", mergeState: "reverted" })).toMatch(/reverted/);
    for (const s of ["queued", "merging", "waiting"] as const) {
      expect(mergeButtonRefusal({ column: "merge", mergeState: s })).toBe("the card is already in the merge queue");
    }
  });
});

describe("merge checks run the affected tests, never a whole suite (owner rule 2026-12-07)", () => {
  const paths = ["packages/server/src/kanban/engine.ts", "apps/web/src/board/card-badges.tsx", "docs/x.md"];
  /** Every package has a package.json, and the tree has the e2e selector. */
  const withSelector = (rel: string) => rel.endsWith("/package.json") || rel === "scripts/board-e2e.mjs";
  /** Every package has a package.json; no e2e selector (another project). */
  const noSelector = (rel: string) => rel.endsWith("/package.json");
  const BASE = "abc123";

  test("only whole-suite commands with a known affected form are recognised; others are the owner's", () => {
    for (const c of ["npx vp test", "vp test --run", "npx vp test run --passWithNoTests", "npx vp run -r test"])
      expect(affectedFormOf(c), c).toBe(AFFECTED_UNIT_TESTS);
    // Another runner (npm's script, jest, plain vitest): no per-package form is known, as written.
    for (const c of ["npm test", "pnpm test", "npm run test", "vitest run", "npx jest"]) expect(affectedFormOf(c), c).toBeNull();
    for (const c of ["npx vp run e2e", "vp run e2e:all", "pnpm e2e", "node e2e/run.mjs --all", "AFTERMATH_E2E_TARGET=dev node e2e/run.mjs"])
      expect(affectedFormOf(c), c).toBe(AFFECTED_E2E_TESTS);
    for (const c of ["npx vp test packages/server", "node e2e/run.mjs --grep foo", "npx vp run --no-cache -r typecheck", "pnpm lint"])
      expect(affectedFormOf(c), c).toBeNull();
  });

  test("a whole unit suite runs as the touched packages' tests, its label saying so", () => {
    expect(resolveChecks(["npx vp test"], paths, withSelector, BASE)).toEqual([
      { label: "unit tests: apps/web (affected only; configured: npx vp test)", dir: "apps/web", command: "../../node_modules/.bin/vp test --run --passWithNoTests" },
      { label: "unit tests: packages/server (affected only; configured: npx vp test)", dir: "packages/server", command: "../../node_modules/.bin/vp test --run --passWithNoTests" },
    ]);
  });

  test("affected e2e tests: the Test column's selector against the merge's base; a whole e2e suite runs as that", () => {
    const selector = { label: "e2e tests: affected", dir: "", command: "node scripts/board-e2e.mjs --base abc123 --no-main-check --output .aftermath/merge-e2e" };
    // Review 2026-12-14: the merge check never runs the adapter's main check (it cannot fit the
    // check's limit; the merge queue asks main itself).
    const adapterRuns = [...resolveChecks([AFFECTED_E2E_TESTS], paths, withSelector, BASE), ...resolveChecks(["pnpm e2e"], paths, withSelector, BASE)].filter(
      (c) => c.command.includes("board-e2e.mjs"),
    );
    expect(adapterRuns).toHaveLength(2);
    for (const c of adapterRuns) expect(c.command, c.label).toContain("--no-main-check");
    expect(resolveChecks([AFFECTED_E2E_TESTS], paths, withSelector, BASE)).toEqual([selector]);
    expect(resolveChecks(["npx vp run e2e:all"], paths, withSelector, BASE)).toEqual([
      { ...selector, label: "e2e tests: affected (affected only; configured: npx vp run e2e:all)" },
    ]);
  });

  test("review 3: a configured check never disappears; where no affected form covers the merge, it runs as configured", () => {
    // A whole e2e suite with no selector in the tree (another project): as configured.
    expect(resolveChecks(["pnpm e2e"], paths, noSelector, BASE)).toEqual([
      { label: "pnpm e2e", dir: "", command: "pnpm e2e" },
    ]);
    // AFT-562: `affected-e2e-tests` asked for where it cannot be is skipped with a note (not run,
    // never a failing check): see "Aftermath-only checks" below.
    expect(runnableChecks(resolveChecks([AFFECTED_E2E_TESTS], paths, noSelector, BASE))).toEqual([]);
    // A single-package repo (src/ at the root): the unit suite as configured, never no check.
    expect(resolveChecks(["npx vp test"], ["src/index.ts"], () => false, BASE)).toEqual([
      { label: "npx vp test", dir: "", command: "npx vp test" },
    ]);
    // A root file next to package files (a shared config): the whole suite too.
    expect(resolveChecks(["npx vp test"], ["vite.config.ts", "packages/server/src/a.ts"], withSelector, BASE)[0]?.command).toBe("npx vp test");
    // Only prose changed: no package to select from, so as configured.
    expect(resolveChecks(["npx vp test"], ["docs/x.md"], withSelector, BASE)).toEqual([
      { label: "npx vp test", dir: "", command: "npx vp test" },
    ]);
    // `npm test` (any runner) always runs as written.
    expect(resolveChecks(["npm test"], paths, withSelector, BASE)).toEqual([{ label: "npm test", dir: "", command: "npm test" }]);
  });

  test("AFT-562: Aftermath-only checks whose script is missing are skipped with a note, never failed", () => {
    // Another project: no scripts/board-e2e.mjs, no packaging externals script.
    const resolved = resolveChecks([AFFECTED_E2E_TESTS, PACKAGING_EXTERNALS, "pnpm run test"], paths, noSelector, BASE);
    expect(runnableChecks(resolved)).toEqual([{ label: "pnpm run test", dir: "", command: "pnpm run test" }]);
    expect(resolved.flatMap((c) => (c.skip === undefined ? [] : [c.skip]))).toEqual([
      "Merge check skipped: affected-e2e-tests (this project has no scripts/board-e2e.mjs)",
      "Merge check skipped: packaging-externals (this project has no scripts/check-packaging-externals.mjs)",
    ]);
    // Nothing that would run fails on purpose.
    for (const c of resolved) expect(c.command, c.label).not.toMatch(/exit 2/);
  });

  test("the defaults stay typecheck and the affected unit tests; other commands run as written", () => {
    expect(DEFAULT_MERGE_CHECKS).toEqual(["npx vp run --no-cache -r typecheck", AFFECTED_UNIT_TESTS, PACKAGING_EXTERNALS]);
    expect(resolveChecks(["pnpm lint"], paths, withSelector, BASE)).toEqual([{ label: "pnpm lint", dir: "", command: "pnpm lint" }]);
  });
});
