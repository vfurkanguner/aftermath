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
// The CLI's subscription limit: "You've hit your 5-hour limit · resets 12:40am (Europe/Istanbul)"
// (2026-12-05 23:00): the whole phrase on one line, never a bare `limit`.
const RATE_LIMIT_TEXT = [/^API Error: 429\b/, /\brate_limit_error\b/, /\busage limit\b/i, /\bhit your [^\n]*?\blimit\b/i];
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

// "resets 12:40am (Europe/Istanbul)", "resets 5pm (UTC)", "resets 17:30 (UTC)", and with a date
// (a weekly limit): "resets Dec 9, 4pm (Europe/Istanbul)", "resets Dec 9 at 4:30pm (UTC)".
const RESET_TEXT =
  /\bresets (?:([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*\(([^)\s]+)\)/i;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** The month index (0-11) of an English month name or its 3-letter (or "Sept") abbreviation; else -1. */
const monthIndex = (name: string) => {
  const lower = name.toLowerCase();
  const index = MONTHS.indexOf(lower.slice(0, 3));
  if (index === -1) return -1;
  const full = new Date(Date.UTC(2000, index, 1)).toLocaleString("en-US", { month: "long", timeZone: "UTC" });
  return lower.length === 3 || full.toLowerCase().startsWith(lower) ? index : -1;
};

/** The zone's offset from UTC at `atMs` (ms; positive east of UTC). Throws on an unknown zone. */
const zoneOffsetMs = (timeZone: string, atMs: number) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(atMs);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
  return wall - Math.floor(atMs / 1000) * 1000;
};

/** The epoch ms of a wall-clock time in `timeZone` (DST-safe: the offset is re-read at the guess). */
const zonedToUtc = (timeZone: string, y: number, m: number, d: number, hour: number, minute: number) => {
  const wall = Date.UTC(y, m, d, hour, minute);
  const guess = wall - zoneOffsetMs(timeZone, wall);
  return wall - zoneOffsetMs(timeZone, guess);
};

/**
 * C1 §3: when the CLI's subscription-limit text says the limit resets ("resets 12:40am
 * (Europe/Istanbul)"), the next occurrence of that wall-clock time in that zone after `nowMs`.
 * With a date ("resets Dec 9, 4pm (…)", a weekly limit) it is that wall-clock time in that zone
 * (DST-safe) in the year that puts it nearest `nowMs`, so Dec→Jan rolls over; null when that is
 * already past (a stale text). Null too when the text names no time, the date or time is invalid, or the zone is
 * unknown (the caller then waits 30 min). Used only when the account's `RateLimitStatus` has no
 * future `resetsAt`.
 */
export const limitResetFromText = (text: string | null, nowMs: number): number | null => {
  const match = text === null ? null : RESET_TEXT.exec(text);
  if (match === null) return null;
  const [, monthName, dayText, h, min, meridiem, timeZone] = match as unknown as [
    string,
    string | undefined,
    string | undefined,
    string,
    string | undefined,
    string | undefined,
    string,
  ];
  let hour = Number(h);
  const minute = min === undefined ? 0 : Number(min);
  if (minute > 59) return null;
  if (meridiem !== undefined) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
  } else if (hour > 23) return null;
  const month = monthName === undefined ? null : monthIndex(monthName);
  if (month === -1) return null;
  const day = Number(dayText);
  try {
    const today = new Date(nowMs + zoneOffsetMs(timeZone, nowMs));
    if (month !== null) {
      // The text names no year: the date nearest now, last year, this year or next ("Jan 2" read
      // on Dec 31 is next year's). One already past is a stale text: null (never a year's wait).
      let nearest: number | null = null;
      for (let year = today.getUTCFullYear() - 1; year <= today.getUTCFullYear() + 1; year += 1) {
        // Dec 32 or Feb 30 rolls over in Date.UTC: not a real date.
        if (new Date(Date.UTC(year, month, day)).getUTCDate() !== day) continue;
        const at = zonedToUtc(timeZone, year, month, day, hour, minute);
        if (nearest === null || Math.abs(at - nowMs) < Math.abs(nearest - nowMs)) nearest = at;
      }
      return nearest !== null && nearest > nowMs ? nearest : null;
    }
    for (let days = 0; days <= 1; days += 1) {
      const at = zonedToUtc(timeZone, today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + days, hour, minute);
      if (at > nowMs) return at;
    }
    return null;
  } catch {
    return null;
  }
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
