import { execFile } from "node:child_process";
import type { BoardColumn, CardStackEntry, WorkflowMergeConfig } from "@aftermath/contracts";

/*
 * Board Workflow v2.1 — Phase 4: Force-Push-Free Stacked Worktrees (`dependsOn`).
 *
 * Hardened against M6:
 *   1. `evaluateStackEligibility` enforces `card.column === "todo"` and `card.attention === null`.
 *   2. `parentSha` is strictly validated as a hex commit SHA before passing to `git`.
 *   3. Non-conflict `git merge` errors (missing git user config, bad SHA, hook error) return
 *      `{ kind: "error", reason }` instead of falsely reporting `{ kind: "conflict", conflictedFiles: [] }`.
 */

const STACKABLE_PARENT_COLUMNS: ReadonlySet<BoardColumn> = new Set(["review", "test", "merge"]);
const HEX_SHA = /^[0-9a-f]{7,64}$/i;

export interface StackCandidateCard {
  readonly id: string;
  readonly column: BoardColumn;
  readonly dependsOn: ReadonlyArray<string>;
  readonly attention: string | null;
}

export interface StackParentCard {
  readonly id: string;
  readonly column: BoardColumn;
  readonly attention: string | null;
  readonly branchSha: string | null;
}

export type StackEligibility =
  | { readonly eligible: true; readonly parentId: string; readonly parentSha: string }
  | { readonly eligible: false; readonly reason: string };

/** Determines whether a waiting Todo card may start stacked on top of its parent's branch. */
export const evaluateStackEligibility = (p: {
  readonly card: StackCandidateCard;
  readonly parent: StackParentCard | null;
  readonly config: WorkflowMergeConfig;
}): StackEligibility => {
  if (!p.config.allowStackedDeps) {
    return { eligible: false, reason: "stacked dependencies are disabled in workflow config" };
  }
  if (p.card.column !== "todo") {
    return { eligible: false, reason: `child card is in ${p.card.column}, not todo` };
  }
  if (p.card.attention !== null) {
    return { eligible: false, reason: `child card requires attention (${p.card.attention})` };
  }
  if (p.card.dependsOn.length !== 1) {
    return { eligible: false, reason: "only single-parent dependency chains can stack" };
  }
  if (p.parent === null) {
    return { eligible: false, reason: "parent card not found" };
  }
  if (!STACKABLE_PARENT_COLUMNS.has(p.parent.column)) {
    return {
      eligible: false,
      reason: `parent card is in ${p.parent.column}; stacking opens once parent reaches Verify/Review`,
    };
  }
  if (p.parent.attention !== null) {
    return { eligible: false, reason: `parent card requires attention (${p.parent.attention})` };
  }
  if (p.parent.branchSha === null || !HEX_SHA.test(p.parent.branchSha)) {
    return { eligible: false, reason: "parent card has no valid committed branch SHA yet" };
  }
  return { eligible: true, parentId: p.parent.id, parentSha: p.parent.branchSha };
};

const SAFE_STACK_GIT_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "commit.gpgsign=false",
] as const;

const runGit = (cwd: string, args: ReadonlyArray<string>): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> =>
  new Promise((resolve) => {
    execFile(
      "git",
      ["-C", cwd, ...SAFE_STACK_GIT_ARGS, ...args],
      {
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1" },
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        resolve({ ok: err === null, stdout: stdout.trim(), stderr: stderr.trim() });
      },
    );
  });

export type StackSyncOutcome =
  | { readonly kind: "up-to-date"; readonly headSha: string }
  | { readonly kind: "merged"; readonly headSha: string; readonly parentSha: string }
  | { readonly kind: "deferred"; readonly reason: string }
  | { readonly kind: "conflict"; readonly conflictedFiles: ReadonlyArray<string> }
  | { readonly kind: "error"; readonly reason: string };

/**
 * Propagates new parent commits into a stacked child worktree via `git merge --no-edit` (zero
 * force-push). Refuses safely if a child agent turn is live or the worktree has uncommitted edits,
 * and distinguishes real merge conflicts from git environment errors (M6).
 */
export const syncParentIntoChildAtBoundary = async (p: {
  readonly childWorktree: string;
  readonly parentSha: string;
  readonly childHasLiveRun: boolean;
}): Promise<StackSyncOutcome> => {
  if (!HEX_SHA.test(p.parentSha)) {
    return { kind: "error", reason: `invalid parent commit SHA: ${p.parentSha}` };
  }
  if (p.childHasLiveRun) {
    return { kind: "deferred", reason: "child card has an active agent turn; will sync at turn boundary" };
  }
  const status = await runGit(p.childWorktree, ["status", "--porcelain", "--ignore-submodules=dirty"]);
  if (!status.ok || status.stdout !== "") {
    return { kind: "deferred", reason: "child worktree has uncommitted edits; will sync once clean" };
  }
  const anc = await runGit(p.childWorktree, ["merge-base", "--is-ancestor", p.parentSha, "HEAD"]);
  if (anc.ok) {
    const head = await runGit(p.childWorktree, ["rev-parse", "HEAD"]);
    return { kind: "up-to-date", headSha: head.stdout };
  }

  const merge = await runGit(p.childWorktree, ["merge", "--no-edit", p.parentSha]);
  if (merge.ok) {
    const head = await runGit(p.childWorktree, ["rev-parse", "HEAD"]);
    return { kind: "merged", headSha: head.stdout, parentSha: p.parentSha };
  }

  const conflicts = await runGit(p.childWorktree, [
    "diff",
    "--no-ext-diff",
    "--ignore-submodules=dirty",
    "--name-only",
    "--diff-filter=U",
  ]);
  const conflictedFiles = conflicts.stdout === "" ? [] : conflicts.stdout.split("\n").filter((f) => f !== "");
  await runGit(p.childWorktree, ["merge", "--abort"]);

  if (conflictedFiles.length === 0) {
    return { kind: "error", reason: merge.stderr || "git merge failed without conflict markers" };
  }
  return { kind: "conflict", conflictedFiles };
};

/**
 * Orders cards bottom-up along parent→child stack chains so Merge Train always lands parents
 * before their stacked children. Preserves original order among unrelated cards.
 */
export const orderStacksBottomUp = <T extends { readonly id: string }>(
  cards: ReadonlyArray<T>,
  stacks: ReadonlyArray<Pick<CardStackEntry, "cardId" | "parentCardId">>,
): ReadonlyArray<T> => {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const parentOf = new Map(stacks.map((s) => [s.cardId, s.parentCardId]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const out: T[] = [];

  const visit = (id: string) => {
    if (visited.has(id) || visiting.has(id)) return;
    const card = byId.get(id);
    if (card === undefined) return;
    visiting.add(id);
    const parent = parentOf.get(id);
    if (parent !== undefined && byId.has(parent)) visit(parent);
    visiting.delete(id);
    visited.add(id);
    out.push(card);
  };

  for (const c of cards) visit(c.id);
  return out;
};
