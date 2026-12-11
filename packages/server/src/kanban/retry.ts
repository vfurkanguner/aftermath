import type { BoardColumn, CardRunKind } from "@aftermath/contracts";
import type { FailureClass } from "./failure-class.js";

/**
 * C1 §2: a transient failure is retried as a `queued` run gated by `card_runs.not_before`; the
 * engine's `promoteQueue` and `queuedIdle` skip it until then (it neither starts early nor holds
 * a slot). Pure: the engine decides with these, then writes.
 */

/** The wait before retry 1, 2 and 3 of a chain (`card_runs.retry_count` 0, 1, 2). */
export const RETRY_SCHEDULE_MS: ReadonlyArray<number> = [30_000, 120_000, 600_000];
/** An overload (the CLI already retried it): one retry, after 2 min. */
export const OVERLOADED_RETRY_MS = 120_000;

/** C1 §3: a rate-limited run waits this long past the reset. */
export const RATE_LIMIT_GRACE_MS = 60_000;
/** C1 §3: the wait when the reset is unknown or already past. */
export const RATE_LIMIT_FALLBACK_MS = 30 * 60_000;
/** C1 §3: consecutive rate-limit requeues per chain; the next rate limit gives up. */
export const RATE_LIMIT_MAX_REQUEUES = 12;

export type RetryDecision =
  /** `rateLimit`: a C1 §3 requeue (spends no `retry_count`; counted in the chain's streak). */
  | { readonly kind: "retry"; readonly notBefore: number; readonly rateLimit?: boolean }
  | { readonly kind: "give-up"; readonly message: string }
  | { readonly kind: "none" };

/** The card's error after the chain's last retry failed too (spec copy). */
export const giveUpMessage = (retries: number, error: string) =>
  `Gave up after ${retries} ${retries === 1 ? "retry" : "retries"}: ${error}`;

/**
 * What a failed run's end does: retry after a wait, give up (attention `failed` with
 * `giveUpMessage`), or nothing (any other class: today's failure). `retryCount` is the failed
 * run's own (the retries its chain already spent); a null class (unread) is never retried.
 */
export const retryDecision = (p: {
  readonly cls: FailureClass | null;
  readonly retryCount: number;
  readonly nowMs: number;
  readonly error: string;
}): RetryDecision => {
  if (p.cls === "transient") {
    const wait = RETRY_SCHEDULE_MS[p.retryCount];
    return wait === undefined
      ? { kind: "give-up", message: giveUpMessage(p.retryCount, p.error) }
      : { kind: "retry", notBefore: p.nowMs + wait };
  }
  if (p.cls === "overloaded") {
    return p.retryCount === 0
      ? { kind: "retry", notBefore: p.nowMs + OVERLOADED_RETRY_MS }
      : { kind: "give-up", message: giveUpMessage(p.retryCount, p.error) };
  }
  return { kind: "none" };
};

/*
 * 2026-12-11 (board steward): a review that ended without a verdict (`REVIEW_NO_VERDICT_COPY`) is
 * retried once on its own; a second one in the chain asks the owner (`review-error`). The card
 * keeps `review-error` with `STEWARD_REVIEW_RETRY_NOTE` until the retry starts (the start clears
 * it), so Metrics counts the stall, cleared with no owner action.
 */

/** The wait before the one automatic retry of a review that ended without a verdict. */
export const NO_VERDICT_RETRY_MS = 5_000;
/** The card's note while the retry waits (exact copy). */
export const STEWARD_REVIEW_RETRY_NOTE = "The review ended without a verdict: retrying it once on its own.";
/** Card activity of the retry (exact copy). */
export const STEWARD_REVIEW_RETRY_LINE = "Review ended without a verdict → retried automatically";

/** The decision for a review that ended without a verdict: retry once (the chain's first), else give up. */
export const noVerdictRetryDecision = (p: {
  readonly retryCount: number;
  readonly nowMs: number;
  readonly error: string;
}): RetryDecision =>
  p.retryCount === 0
    ? { kind: "retry", notBefore: p.nowMs + NO_VERDICT_RETRY_MS }
    : { kind: "give-up", message: giveUpMessage(p.retryCount, p.error) };

/**
 * C1 §3: when a rate-limited run may start again: 60 s after a future reset (epoch ms or ISO);
 * a past, missing or unparsable reset waits 30 min.
 */
export const rateLimitNotBefore = (resetsAt: number | string | null, nowMs: number): number => {
  const resets = typeof resetsAt === "string" ? Date.parse(resetsAt) : resetsAt;
  return resets !== null && Number.isFinite(resets) && resets > nowMs
    ? resets + RATE_LIMIT_GRACE_MS
    : nowMs + RATE_LIMIT_FALLBACK_MS;
};

/**
 * C1 §3: a rate-limit failure requeues the run until the reset, `streak` being the consecutive
 * rate-limit requeues its chain already made; after `RATE_LIMIT_MAX_REQUEUES` it gives up.
 */
export const rateLimitDecision = (p: {
  readonly streak: number;
  readonly resetsAt: number | string | null;
  readonly nowMs: number;
  readonly error: string;
}): RetryDecision =>
  p.streak >= RATE_LIMIT_MAX_REQUEUES
    ? { kind: "give-up", message: giveUpMessage(p.streak, p.error) }
    : { kind: "retry", notBefore: rateLimitNotBefore(p.resetsAt, p.nowMs), rateLimit: true };

/**
 * The kind of a failed run's retry: the same run kind (an implement run continues on its thread;
 * `send` still sends the first prompt to a thread never told the task). An owner's reply (the
 * chat's own turn) and an e2e set-up (the owner runs it again) are never retried: null.
 */
export const retryKind = (kind: CardRunKind): CardRunKind | null => {
  switch (kind) {
    case "first":
    case "continue":
    case "resume":
      return "continue";
    case "fix":
    case "review":
    case "test":
      return kind;
    case "reply":
    case "setup":
      return null;
  }
};

/** The column a run of `kind` belongs to (where `promoteQueue` looks for it). */
export const runColumn = (kind: CardRunKind): BoardColumn =>
  kind === "test" || kind === "setup" ? "test" : kind === "review" ? "review" : "in_progress";

/** A retry is made only while the card is still in the failed run's column with no other live run. */
export const retryAllowed = (
  card: { readonly column: BoardColumn } | null,
  column: BoardColumn,
  hasOtherLiveRun: boolean,
): boolean => card !== null && card.column === column && !hasOtherLiveRun;

/** A queued run still waits for its `not_before`. */
export const retryWaiting = (notBeforeMs: number | null, nowMs: number): boolean =>
  notBeforeMs !== null && notBeforeMs > nowMs;
