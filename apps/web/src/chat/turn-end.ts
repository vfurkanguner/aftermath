import type { TurnView } from "@/data/thread-view";

/**
 * How a turn that ended without a reply says so, in place under the owner's message (2026-12-15:
 * a message got no answer and the chat showed nothing). Every end but a reply leaves a marker:
 * an error, a rate limit, a restart, the watchdog, or a session that ended with nothing from the
 * agent. The owner's own Stop reads "Stopped" and offers no Retry.
 */
export type TurnEndKind = "failed" | "rate-limited" | "app-restart" | "watchdog" | "no-reply" | "stopped";

export interface TurnEndMarker {
  readonly kind: TurnEndKind;
  /** The short reason the chat shows. */
  readonly text: string;
  /** Offers Retry (the thread's last turn only, see `isRetryable`). */
  readonly retry: boolean;
}

export const SESSION_ERROR_COPY = "The session ended with an error";
export const NO_REPLY_COPY = "The session ended without a reply";
export const APP_RESTART_COPY = "The app restarted during this turn";
export const STOPPED_COPY = "Stopped";
export const WATCHDOG_IDLE_COPY = "Stopped by the board's watchdog — no progress";
export const WATCHDOG_TOTAL_COPY = "Stopped by the board's watchdog — the turn ran too long";
const RATE_LIMITED_COPY = "Rate limited";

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

/** The marker a turn's end leaves; null while it runs, and for a turn that replied. */
export const turnEndMarker = (turn: EndFields, now: Date = new Date()): TurnEndMarker | null => {
  switch (turn.state) {
    case "running":
      return null;
    case "failed": {
      const message = turn.error?.trim() ?? "";
      // An account or sandbox reason has its own card (log in, switch the sandbox): its message as is.
      if (turn.failureReason !== null) {
        return { kind: "failed", text: message || SESSION_ERROR_COPY, retry: turn.failureReason !== "account-removed" };
      }
      const until = turn.failureResetsAt === null ? null : resetTime(turn.failureResetsAt, now);
      if (until !== null) return { kind: "rate-limited", text: `${RATE_LIMITED_COPY} until ${until}`, retry: true };
      return { kind: "failed", text: message === "" ? SESSION_ERROR_COPY : `${SESSION_ERROR_COPY}: ${message}`, retry: true };
    }
    case "interrupted":
      switch (turn.interruptedBy) {
        case "app-restart":
          return { kind: "app-restart", text: APP_RESTART_COPY, retry: true };
        case "watchdog-idle":
          return { kind: "watchdog", text: WATCHDOG_IDLE_COPY, retry: true };
        case "watchdog-total":
          return { kind: "watchdog", text: WATCHDOG_TOTAL_COPY, retry: true };
        default:
          return { kind: "stopped", text: STOPPED_COPY, retry: false };
      }
    case "completed":
      // An unprompted turn (no owner message: no text and no attachment) has no message to
      // answer; its notice says why. A slash command (`/clear`, `/compact`) is answered by the
      // session itself, with no reply.
      if (turn.userText === "" && turn.userAttachments.length === 0) return null;
      if (isSlashCommand(turn.userText) || replied(turn)) return null;
      return { kind: "no-reply", text: NO_REPLY_COPY, retry: true };
  }
};
