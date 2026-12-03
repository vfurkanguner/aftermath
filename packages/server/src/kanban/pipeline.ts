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

/**
 * The attention a run that failed to start leaves on its card, or null to leave the card alone:
 * a review `review-error` (only while the card is still in Review), a test or e2e set-up
 * `test-error`, any other `failed`.
 */
export const startFailureAttention = (
  kind: string,
  column: string | null,
): "review-error" | "test-error" | "failed" | null =>
  kind === "review" ? (column === "review" ? "review-error" : null) : kind === "test" || kind === "setup" ? "test-error" : "failed";

/**
 * Whether "Retry review" (Resume on a card in Review with no live run) may start a review: after a
 * review that errored, was stopped, or ran out of rounds; or on a card that has run (a thread) but
 * whose review never started: its newest run is no review (an end saved only by the background
 * retry), or a review cancelled in its window (Undo).
 */
export const retryReviewAllowed = (p: {
  readonly attention: string | null;
  readonly hasThread: boolean;
  readonly newest: { readonly kind: string; readonly state: string } | null;
}): boolean => {
  if (p.attention === "review-error" || p.attention === "interrupted" || p.attention === "rounds-exhausted") return true;
  if (p.attention !== null || !p.hasThread || p.newest === null) return false;
  return p.newest.kind !== "review" || p.newest.state === "cancelled";
};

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
