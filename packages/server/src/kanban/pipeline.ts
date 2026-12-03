import {
  AUTO_ROUNDS_DEFAULT,
  AUTO_ROUNDS_MAX,
  AUTO_ROUNDS_MIN,
  REVIEW_CHANGED_WORKTREE_COPY,
  REVIEW_NO_VERDICT_COPY,
  ROUNDS_EXHAUSTED_COPY,
  type ReviewReport,
} from "@aftermath/contracts";
import { Option } from "effect";

/*
 * Kanban agent pipeline: the pure decisions the engine takes at a pipeline run's end. No I/O.
 */

/**
 * How a pipeline step's run starts (the review after a completed run, a fix, the test run an
 * approve requests): at the depth of the run whose end started it, so an agent turn inside the
 * step still counts `board.agentRunDepth` from the chain's real origin. The step is the
 * pipeline's own, never an agent's: it carries no agent label (its `byAgent` stays null).
 */
export const pipelineStart = (ended: { readonly depth: number; readonly byAgent: string | null }): { readonly depth: number } => ({
  depth: ended.depth,
});

/** `board.autoRounds` as stored: an integer in `AUTO_ROUNDS_MIN..AUTO_ROUNDS_MAX`, else the default. */
export const parseAutoRounds = (raw: Option.Option<string>): number => {
  if (Option.isNone(raw)) return AUTO_ROUNDS_DEFAULT;
  const text = raw.value.trim();
  if (!/^\d+$/.test(text)) return AUTO_ROUNDS_DEFAULT;
  const n = Number.parseInt(text, 10);
  return n >= AUTO_ROUNDS_MIN && n <= AUTO_ROUNDS_MAX ? n : AUTO_ROUNDS_DEFAULT;
};

export type NextRound = { readonly kind: "fix"; readonly round: number } | { readonly kind: "exhausted" };

/** An automatic return to In progress: round `used + 1` while it fits `limit`, else exhausted. */
export const nextRound = (used: number, limit: number): NextRound =>
  used + 1 <= limit ? { kind: "fix", round: used + 1 } : { kind: "exhausted" };

/** Card activity of the automatic moves (exact copy). */
export const REVIEW_APPROVED_LINE = "Review approved → Test (e2e)";
export const fixRunLine = (cause: "review" | "test", round: number, limit: number): string =>
  `${cause === "review" ? "Review requested changes" : "Tests failed"} → fix run ${round}/${limit}`;
/** The line is the same whatever the limit (the limit shows in the fix lines before it). */
export const roundsExhaustedLine = (_limit: number): string => ROUNDS_EXHAUSTED_COPY;

/** A review run that failed with no message of its own. */
export const REVIEW_FAILED_COPY = "The review run failed.";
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
