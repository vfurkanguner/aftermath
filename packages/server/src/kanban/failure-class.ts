import type { TurnFailureReason } from "@aftermath/contracts";

/**
 * C1 §1: why a card run failed, decided once where the run is set `failed` and stored on the run
 * (`card_runs.failure_class`). Retry (§2) and the rate-limit pause (§3) act on it; `permanent` is
 * the only class a human has to look at.
 */
export const FAILURE_CLASSES = ["transient", "overloaded", "rate-limit", "login", "permanent"] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

/** C1 §4: the watchdog's interrupt reasons; a watchdog hit fails the run as transient. */
export const WATCHDOG_REASONS = ["watchdog-idle", "watchdog-total"] as const;
export type WatchdogReason = (typeof WATCHDOG_REASONS)[number];

/** The part of a `RateLimitStatus` the classifier reads. */
export interface RateLimitView {
  readonly status: string;
  readonly resetsAt: string | null;
}

// Every pattern is anchored to the CLI's own error shape or matched as a whole word. Never a bare
// `network` or `5\d\d`: a failing test's output ("FAIL network.spec.ts:503") is permanent.
const RATE_LIMIT_TEXT = [/^API Error: 429\b/, /\brate_limit_error\b/, /\busage limit\b/i];
const OVERLOADED_TEXT = [/^API Error: 529\b/, /\boverloaded_error\b/];
const TRANSIENT_TEXT = [
  /^API Error: (?:5\d\d\b|Connection\b)/,
  /\bConnection lost\b/,
  /\bcomputer was asleep\b/,
  /\b(?:ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b/,
  /\bsocket hang up\b/,
];

const matches = (text: string, patterns: ReadonlyArray<RegExp>) => patterns.some((p) => p.test(text));

/**
 * Rejected with a reset still ahead: the same rule as the engine's `accountBlocks`. A rejected
 * status with a past, missing or unparsable `resetsAt` says nothing (no 30-min pause loop on a
 * stale row).
 */
const rejectedUntilFuture = (limit: RateLimitView | null, nowMs: number) => {
  if (limit === null || limit.status !== "rejected" || limit.resetsAt === null) return false;
  const resets = Date.parse(limit.resetsAt);
  return !Number.isNaN(resets) && resets > nowMs;
};

/**
 * The class of a failed run, from its error text (as stored in `card_runs.error`), its typed
 * reason (a turn failure reason, or a watchdog interrupt), and its account's rate-limit status.
 * Order: login, rate-limit, overloaded, transient, else permanent. The text patterns test the
 * trimmed text, so `^` anchors at the CLI's `API Error:` prefix, never inside other output.
 */
export const classifyFailure = (
  text: string | null,
  reason: TurnFailureReason | WatchdogReason | null,
  rateLimit: RateLimitView | null,
  nowMs: number,
): FailureClass => {
  if (reason === "account-login-required" || reason === "account-removed") return "login";
  if (reason === "watchdog-idle" || reason === "watchdog-total") return "transient";
  const t = (text ?? "").trim();
  if (matches(t, RATE_LIMIT_TEXT) || rejectedUntilFuture(rateLimit, nowMs)) return "rate-limit";
  if (matches(t, OVERLOADED_TEXT)) return "overloaded";
  if (matches(t, TRANSIENT_TEXT)) return "transient";
  return "permanent";
};

/**
 * The one status of an account's windows the classifier reads: the rejected window that resets
 * last in the future, else any rejected window (which then classifies nothing), else null.
 */
export const accountRateLimit = <L extends RateLimitView>(limits: ReadonlyArray<L>, nowMs: number): L | null => {
  let best: L | null = null;
  let bestResets = -Infinity;
  let anyRejected: L | null = null;
  for (const limit of limits) {
    if (limit.status !== "rejected") continue;
    anyRejected ??= limit;
    if (!rejectedUntilFuture(limit, nowMs)) continue;
    const resets = Date.parse(limit.resetsAt as string);
    if (resets > bestResets) {
      best = limit;
      bestResets = resets;
    }
  }
  return best ?? anyRejected;
};
