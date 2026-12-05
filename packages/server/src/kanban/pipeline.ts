import {
  AGENT_RUN_DEPTH_MAX,
  AGENT_RUN_DEPTH_MIN,
  AUTO_ROUNDS_DEFAULT,
  AUTO_ROUNDS_MAX,
  AUTO_ROUNDS_MIN,
  type BoardColumn,
  MAX_RUNNING_MAX,
  MAX_RUNNING_MIN,
  REVIEW_CHANGED_WORKTREE_COPY,
  REVIEW_NO_VERDICT_COPY,
  ROUNDS_EXHAUSTED_COPY,
  type ReviewReport,
  TESTS_FAILED_COPY,
} from "@aftermath/contracts";
import { Option } from "effect";
import type { SavedApproval } from "../db/card-runs.js";
import type { ChangedFile, WorktreeFingerprint } from "../git/worktree.js";
import { REVIEW_NOT_RECORDED_COPY, VERDICT_APPROVE_EMPTY_DIFF } from "./review-tool.js";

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

/**
 * `board_create_card`: the columns it makes a card in by staging it and starting a run. A card
 * created in Review is placed there unstarted (no review is requested), so Review is not one.
 */
export const createStartsRun = (column: BoardColumn): boolean => column === "in_progress" || column === "test";

/**
 * C0 §5: `board_move_card`'s columns that start a run, each counted against the per-turn start
 * cap. A move into Review requests a review run, so Review counts here (unlike a create).
 */
export const moveStartsRun = (column: BoardColumn): boolean =>
  column === "in_progress" || column === "test" || column === "review";

/**
 * C0 §5: an agent's move past `board.agentRunDepth`: refused when it would start a run (In
 * progress, Test (e2e), or a review). An agent moving its own card into Review is the exception:
 * it hands in its own work, which always stays allowed.
 */
export const agentMoveTooDeep = (p: {
  readonly toColumn: BoardColumn;
  readonly depth: number;
  readonly agentRunDepth: number;
  readonly ownCard: boolean;
}): boolean => {
  if (p.depth <= p.agentRunDepth) return false;
  if (p.toColumn === "in_progress" || p.toColumn === "test") return true;
  return p.toColumn === "review" && !p.ownCard;
};

/** `board.autoRounds` as stored: an integer in `AUTO_ROUNDS_MIN..AUTO_ROUNDS_MAX`, else the default. */
export const parseAutoRounds = (raw: Option.Option<string>): number => {
  if (Option.isNone(raw)) return AUTO_ROUNDS_DEFAULT;
  const text = raw.value.trim();
  if (!/^\d+$/.test(text)) return AUTO_ROUNDS_DEFAULT;
  const n = Number.parseInt(text, 10);
  return n >= AUTO_ROUNDS_MIN && n <= AUTO_ROUNDS_MAX ? n : AUTO_ROUNDS_DEFAULT;
};

const inRange = (n: number | undefined, min: number, max: number): boolean =>
  n === undefined || (Number.isInteger(n) && n >= min && n <= max);

/**
 * `SetBoardSettings`' numeric fields, all checked before anything is written: the `CardInvalid`
 * reason of the first one out of range, or null when every given field is valid.
 */
export const boardSettingsInvalid = (p: {
  readonly maxRunning?: number | undefined;
  readonly agentRunDepth?: number | undefined;
  readonly autoRounds?: number | undefined;
}): "max-running" | "agent-run-depth" | "auto-rounds" | null => {
  if (!inRange(p.maxRunning, MAX_RUNNING_MIN, MAX_RUNNING_MAX)) return "max-running";
  if (!inRange(p.agentRunDepth, AGENT_RUN_DEPTH_MIN, AGENT_RUN_DEPTH_MAX)) return "agent-run-depth";
  if (!inRange(p.autoRounds, AUTO_ROUNDS_MIN, AUTO_ROUNDS_MAX)) return "auto-rounds";
  return null;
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
export const roundsExhaustedLine = (): string => ROUNDS_EXHAUSTED_COPY;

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

/** A pipeline step that failed to start after the card may have moved (the card's `last_error`). */
export const PIPELINE_STEP_FAILED_COPY = "The next pipeline step could not start.";

/**
 * The attention a pipeline step that failed to start leaves on its card (no run live), by the
 * fix's cause (`null` for an approve's test step) and where the card now is: a test failure's fix
 * puts `tests-failed` back; otherwise `review-error` while still in Review (Retry review),
 * `test-error` in Test (e2e), else `failed` (Resume). Never an idle card with no way on.
 */
export const stepFailureAttention = (
  cause: "review" | "test" | null,
  column: string,
): { readonly attention: "tests-failed" | "review-error" | "test-error" | "failed"; readonly message: string } => {
  if (cause === "test") return { attention: "tests-failed", message: TESTS_FAILED_COPY };
  const attention = column === "review" ? "review-error" : column === "test" ? "test-error" : "failed";
  return { attention, message: PIPELINE_STEP_FAILED_COPY };
};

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

/** C0 §4: an approve whose approval could not be taken (the change list or fingerprint unread). */
export const REVIEW_APPROVAL_UNSAVED_COPY = "The approval could not be saved: the card's changes could not be read.";

/**
 * A review turn's end, in order: stopped; failed (its message); a changed worktree; no verdict;
 * an approve with no approval to save (C0 §4, fail closed); the verdict.
 */
export const reviewDecision = (p: {
  readonly outcome: "completed" | "failed" | "interrupted";
  readonly failedMessage: string | null;
  readonly report: ReviewReport | null;
  readonly worktreeChanged: boolean;
  /**
   * No `SavedApproval` was taken at the turn's end; an approve then counts as an error. Required,
   * so no caller can let an approve through without saying whether its approval was saved.
   */
  readonly approvalMissing: boolean;
}): ReviewDecision => {
  if (p.outcome === "interrupted") return { kind: "interrupted" };
  if (p.outcome === "failed") return { kind: "error", message: p.failedMessage ?? REVIEW_FAILED_COPY };
  if (p.worktreeChanged) return { kind: "error", message: REVIEW_CHANGED_WORKTREE_COPY };
  if (p.report === null) return { kind: "error", message: REVIEW_NO_VERDICT_COPY };
  if (p.report.verdict === "approve") {
    return p.approvalMissing
      ? { kind: "error", message: REVIEW_APPROVAL_UNSAVED_COPY }
      : { kind: "approve", report: p.report };
  }
  return { kind: "changes", report: p.report };
};

/**
 * C0 §4: the engine's refusal of a verdict before it is recorded (a tool error the reviewer can
 * act on), or null to record it. An approve needs a change: none since the card's base is
 * `VERDICT_APPROVE_EMPTY_DIFF`; a change list that could not be read (`null`) is refused too
 * (fail closed), as a verdict not recorded, which the reviewer may submit again.
 */
export const approveRefusal = (
  verdict: ReviewReport["verdict"],
  files: ReadonlyArray<ChangedFile> | null,
): string | null => {
  if (verdict !== "approve") return null;
  if (files === null) return REVIEW_NOT_RECORDED_COPY;
  return files.length === 0 ? VERDICT_APPROVE_EMPTY_DIFF : null;
};

/**
 * C0 §4: the approval an approve saves on its run: the worktree's fingerprint at the review
 * turn's end and the files changed since the card's base. None when either could not be read, or
 * nothing changed (there is nothing to approve).
 */
export const approvalSnapshot = (
  fingerprint: WorktreeFingerprint | null,
  files: ReadonlyArray<ChangedFile> | null,
): SavedApproval | null =>
  fingerprint === null || files === null || files.length === 0
    ? null
    : { head: fingerprint.head, treeSha256: fingerprint.treeSha256, files };
