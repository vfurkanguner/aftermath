import { REVIEW_NO_VERDICT_COPY, type ReviewReport } from "@aftermath/contracts";

/*
 * Kanban agent pipeline: the pure decisions the engine takes at a pipeline run's end. No I/O.
 */

/** A review run that failed with no message of its own. */
export const REVIEW_FAILED_COPY = "The review run failed.";
/**
 * Spec decision 2: the reviewer changed the worktree (its `HEAD` or `git status`), so its verdict is
 * discarded. Task 4 computes `worktreeChanged`; until then it is always false.
 */
export const REVIEW_CHANGED_WORKTREE_COPY = "The reviewer changed the worktree, so its verdict was discarded.";

/**
 * Spec decision 2: the worktree as the review found it (its `HEAD` and a hash of
 * `git status --porcelain`). Task 4 records and compares it; Task 3 only carries the slot.
 */
export interface WorktreeFingerprint {
  readonly head: string;
  readonly statusHash: string;
}

export type ReviewDecision =
  | { readonly kind: "approve"; readonly report: ReviewReport }
  | { readonly kind: "changes"; readonly report: ReviewReport }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "interrupted" };

/**
 * A review turn's end, in order: stopped; failed (its message); a changed worktree; no verdict;
 * the verdict.
 */
export const reviewDecision = (p: {
  readonly outcome: "completed" | "failed" | "interrupted";
  readonly failedMessage: string | null;
  readonly report: ReviewReport | null;
  readonly worktreeChanged: boolean;
}): ReviewDecision => {
  if (p.outcome === "interrupted") return { kind: "interrupted" };
  if (p.outcome === "failed") return { kind: "error", message: p.failedMessage ?? REVIEW_FAILED_COPY };
  if (p.worktreeChanged) return { kind: "error", message: REVIEW_CHANGED_WORKTREE_COPY };
  if (p.report === null) return { kind: "error", message: REVIEW_NO_VERDICT_COPY };
  return p.report.verdict === "approve" ? { kind: "approve", report: p.report } : { kind: "changes", report: p.report };
};
