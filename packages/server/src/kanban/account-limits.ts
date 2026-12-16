import { MODEL_WINDOW_PREFIX, type RateLimitStatus } from "@aftermath/contracts";

/*
 * AFT-527 (2026-12-16): AFT-456 and AFT-457 stayed queued for over an hour with free slots, no
 * `not_before` and a rate-limit streak of 0, while other accounts' cards started at once. Their
 * account was held by the engine's in-memory account limit, which only ever grew: every dispatch
 * noted each `rejected` window of `rate_limits` (a model's own weekly window at 100% included), and
 * nothing took the limit back when a later usage check said the window was allowed again.
 *
 * Now the limits the windows show are read again (`observedAccountLimits`) and replace what the
 * engine held, and a model's own window never holds the whole account.
 */

/**
 * A window whose rejection holds every run of the account: the plan's own windows (`five_hour`,
 * `seven_day`, `overage`, ...). A model's weekly window (`seven_day_opus`, `seven_day_sonnet`, a
 * usage check's `seven_day_model:<name>`) only stops that model: a run on it fails as a rate limit
 * and is requeued until its reset (C1 §3), the account's other runs go on.
 */
export const accountWideWindow = (window: string): boolean =>
  window !== "seven_day_opus" && window !== "seven_day_sonnet" && !window.startsWith(MODEL_WINDOW_PREFIX);

/**
 * Per account, the latest future reset of its rejected account-wide windows (epoch ms). An account
 * absent from the result is not limited by its windows (its old limit, if any, is lifted).
 */
export const observedAccountLimits = (
  limits: ReadonlyArray<Pick<RateLimitStatus, "accountId" | "window" | "status" | "resetsAt">>,
  nowMs: number,
): Map<string, number> => {
  const out = new Map<string, number>();
  for (const limit of limits) {
    if (limit.status !== "rejected" || limit.resetsAt === null || !accountWideWindow(limit.window)) continue;
    const resets = Date.parse(limit.resetsAt);
    if (Number.isNaN(resets) || resets <= nowMs) continue;
    if (resets > (out.get(limit.accountId) ?? 0)) out.set(limit.accountId, resets);
  }
  return out;
};

/** Why a queued agent run (not a test run) has not started (`BoardCard.waitingFor`). */
export type QueuedAgentWhy =
  | "retry"
  | "account-login"
  | "rate-limit"
  | "dispatch-hold"
  | "thread-busy"
  | "agent-slot"
  | "card-moved"
  | "dispatcher";

/**
 * The first thing that holds a queued agent run, in the order the promotion checks them. Nothing
 * holds it: `dispatcher` (it starts at the next promotion; the watchdog's tick runs one). A run the
 * last promotion left out (its card is not in its run's column, or it has no live row) is
 * `card-moved`: no promotion starts it until its card is back.
 */
export const queuedAgentWhy = (s: {
  readonly cardMoved: boolean;
  readonly retryWaiting: boolean;
  readonly needsLogin: boolean;
  readonly limited: boolean;
  readonly dispatchHeld: boolean;
  readonly threadBusy: boolean;
  readonly agentSlotFree: boolean;
}): QueuedAgentWhy => {
  if (s.cardMoved) return "card-moved";
  if (s.retryWaiting) return "retry";
  if (s.needsLogin) return "account-login";
  if (s.limited) return "rate-limit";
  if (s.dispatchHeld) return "dispatch-hold";
  if (s.threadBusy) return "thread-busy";
  if (!s.agentSlotFree) return "agent-slot";
  return "dispatcher";
};
