import type { TurnView } from "@/data/thread-view";

/**
 * How a turn that ended without a reply says so, in place under the owner's message (2026-12-15:
 * a message got no answer and the chat showed nothing). Every end but a reply leaves a marker:
 * an error, a rate limit, a restart, the watchdog, or a session that ended with nothing from the
 * agent. The owner's own Stop reads "Stopped" and offers no way on: they stopped it.
 */
export type TurnEndKind = "failed" | "rate-limited" | "app-restart" | "watchdog" | "no-reply" | "stopped";

export interface TurnEndMarker {
  readonly kind: TurnEndKind;
  /** The card's headline. */
  readonly title: string;
  /** One line under it: why, or what is kept; null when the headline says it all. */
  readonly text: string | null;
  /** The raw error, when `text` says it in other words. */
  readonly details: string | null;
  /** Offers Continue and Start over (the thread's last turn only, see `isRetryable`). */
  readonly retry: boolean;
}

export const STOPPED_COPY = "Stopped";
export const WATCHDOG_IDLE_COPY = "It made no progress for a long time, so the board stopped it.";
export const WATCHDOG_TOTAL_COPY = "The turn ran too long, so the board stopped it.";

/** Failures the owner can read only as "try again": the raw text stays behind "Error details". */
const PLAIN_REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:ECONN\w+|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE)\b|fetch failed|socket hang up|network error|connection (?:error|reset|refused|closed|dropped)|timed out/i, "The connection dropped."],
  [/\boverloaded|\b(?:529|503)\b|service unavailable/i, "The service is busy right now."],
  [/internal server error|\bAPI Error: 5\d\d\b/i, "The service had a problem."],
];
const plainReason = (message: string): string | null => PLAIN_REASONS.find(([pattern]) => pattern.test(message))?.[1] ?? null;

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

/** How many of its own steps the turn finished. */
export const stepsDone = (parts: TurnView["parts"]): number =>
  parts.filter((p) => p.kind === "tool" && p.parent === undefined && p.output !== null && !p.isError).length;

/** "The first two steps are kept.", from the calls that finished; null when none did. */
export const keptText = (parts: TurnView["parts"]): string | null => {
  const n = stepsDone(parts);
  return n === 0 ? null : n === 1 ? "The first step is kept." : `The first ${NUMBER_WORDS[n] ?? n} steps are kept.`;
};

/**
 * The CLI's own text for a turn it answered with nothing (a prompt cut off by a session that
 * ended, then resumed): not a reply.
 */
const NO_RESPONSE_TEXT = "No response requested.";

/** "19:30" today, "Dec 16, 19:30" on another day, in this Mac's zone. */
export const resetTime = (iso: string, now: Date = new Date()): string | null => {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const time = at.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
  if (at.toDateString() === now.toDateString()) return time;
  return `${at.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
};

/** The agent answered: some text (other than the CLI's no-response line), a tool call or an ask. */
const replied = (turn: Pick<TurnView, "parts">): boolean =>
  turn.parts.some(
    (p) =>
      p.kind === "tool" ||
      p.kind === "approval" ||
      (p.kind === "text" && p.text.trim() !== "" && p.text.trim() !== NO_RESPONSE_TEXT),
  );

const isSlashCommand = (text: string): boolean => text.trimStart().startsWith("/");

type EndFields = Pick<
  TurnView,
  "state" | "error" | "failureReason" | "failureResetsAt" | "interruptedBy" | "userText" | "userAttachments" | "parts"
>;

const joined = (...texts: ReadonlyArray<string | null>): string | null => texts.filter((t) => t !== null).join(" ") || null;

/** The marker a turn's end leaves; null while it runs, and for a turn that replied. */
export const turnEndMarker = (turn: EndFields, agent = "The agent", now: Date = new Date()): TurnEndMarker | null => {
  switch (turn.state) {
    case "running":
      return null;
    case "failed": {
      const message = turn.error?.trim() ?? "";
      // An account or sandbox reason has its own card (sign in, switch the sandbox): its message as is.
      if (turn.failureReason !== null) {
        return { kind: "failed", title: `${agent} could not start`, text: message || null, details: null, retry: turn.failureReason !== "account-removed" };
      }
      const until = turn.failureResetsAt === null ? null : resetTime(turn.failureResetsAt, now);
      if (until !== null) return { kind: "rate-limited", title: `${agent} has reached its limit`, text: `It opens again at ${until}.`, details: null, retry: true };
      const plain = plainReason(message);
      return {
        kind: "failed",
        title: `${agent} stopped before finishing`,
        text: plain === null ? message || keptText(turn.parts) : joined(plain, keptText(turn.parts)),
        details: plain === null ? null : message,
        retry: true,
      };
    }
    case "interrupted":
      switch (turn.interruptedBy) {
        case "app-restart":
          return { kind: "app-restart", title: `Aftermath restarted while ${agent} was working`, text: keptText(turn.parts), details: null, retry: true };
        case "watchdog-idle":
          return { kind: "watchdog", title: `${agent} was stopped`, text: WATCHDOG_IDLE_COPY, details: null, retry: true };
        case "watchdog-total":
          return { kind: "watchdog", title: `${agent} was stopped`, text: WATCHDOG_TOTAL_COPY, details: null, retry: true };
        default:
          return { kind: "stopped", title: STOPPED_COPY, text: null, details: null, retry: false };
      }
    case "completed":
      // An unprompted turn (no owner message: no text and no attachment) has no message to
      // answer; its notice says why. A slash command (`/clear`, `/compact`) is answered by the
      // session itself, with no reply.
      if (turn.userText === "" && turn.userAttachments.length === 0) return null;
      if (isSlashCommand(turn.userText) || replied(turn)) return null;
      return { kind: "no-reply", title: `${agent} ended without a reply`, text: null, details: null, retry: true };
  }
};
