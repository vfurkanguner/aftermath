import { MERGE_CHECK_MAX_CHARS, MERGE_CHECKS_MAX } from "@aftermath/contracts";
import { Option } from "effect";
import { describe, expect, test } from "vite-plus/test";
import type { SavedApproval } from "../db/card-runs.js";
import {
  AFFECTED_UNIT_TESTS,
  PACKAGING_EXTERNALS,
  DEFAULT_MERGE_CHECKS,
  approvalCovers,
  mergeButtonRefusal,
  mergePreconditions,
  parseMergeAuto,
  parseMergeChecks,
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
