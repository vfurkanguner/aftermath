import { designNoteOf, GUEST_MESSAGE_MAX_CHARS, type GuestChatLine } from "@aftermath/contracts";
import { splitQuote } from "@/chat/quote";
import type { ProposeFailure } from "./guest-client";

/** What the guest's page says and how it groups the chat, free of React. */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** "Expires in 23 h": whole units, rounded down, so it never promises more than there is. */
export const expiresText = (expiresAt: number, now: number): string => {
  const left = expiresAt - now;
  if (left < MINUTE_MS) return "Expires in under a minute";
  if (left < HOUR_MS) return `Expires in ${Math.floor(left / MINUTE_MS)} min`;
  if (left < 2 * DAY_MS) return `Expires in ${Math.floor(left / HOUR_MS)} h`;
  return `Expires in ${Math.floor(left / DAY_MS)} days`;
};

export const PROPOSE_FAILED: Record<Exclude<ProposeFailure, "empty" | "ended">, string> = {
  "too-long": `That is too long. Keep it under ${GUEST_MESSAGE_MAX_CHARS.toLocaleString("en-US")} characters.`,
  "too-many": "The owner has many of your messages waiting. Try again once they have looked at some.",
  offline: "The owner's Mac did not answer. Your message is still here; try again.",
};

export interface GuestTurn {
  /** Null: the agent spoke first (a chat that starts in the middle). */
  readonly user: string | null;
  readonly replies: ReadonlyArray<string>;
}

/** The chat's lines as turns: what was asked, then every reply to it. */
export const turnsOf = (lines: ReadonlyArray<GuestChatLine>): ReadonlyArray<GuestTurn> => {
  const turns: { user: string | null; replies: string[] }[] = [];
  for (const line of lines) {
    if (line.role === "user") turns.push({ user: line.text, replies: [] });
    else if (turns.length === 0) turns.push({ user: null, replies: [line.text] });
    else turns.at(-1)!.replies.push(line.text);
  }
  return turns;
};

/** A sent message as the app draws it: its place on a design or the words it answers, then its own words. */
export const messageParts = (text: string): { readonly label: string | null; readonly quote: string | null; readonly text: string } => {
  const note = designNoteOf(text);
  return { label: note?.label ?? null, ...splitQuote(note?.text ?? text) };
};
