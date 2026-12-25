import type { ThreadStatus } from "@aftermath/contracts";
import type { PartView, TurnView } from "@/data/thread-view";

/*
 * Voice mode's pure half (UI v3 P8d): which turn answers what was said, what of its reply is read
 * aloud, and what the loop does next. `voice-mode.ts` drives it; unit-tested.
 */

/** A reply read aloud stops near this many characters, at a sentence end; the chat holds the rest. */
export const SPOKEN_REPLY_MAX = 1_200;
export const SPOKEN_REST = "The rest is in the thread.";
/** A reply with nothing to read (tools only) is read as this. */
export const SPOKEN_EMPTY = "Done.";
const CODE_SPOKEN = "(code in the thread)";

/** What was sent and the last turn before it (null: the thread had none). */
export interface VoiceSent {
  readonly text: string;
  readonly afterTurnId: string | null;
}

export type VoiceReplyStep =
  /** The turn has not started, or runs. */
  | { readonly kind: "wait" }
  /** The turn stopped for the owner's approval: voice mode ends, the approval is theirs to read. */
  | { readonly kind: "approval" }
  /** The turn ended without a reply (failed or stopped). */
  | { readonly kind: "ended"; readonly state: "failed" | "interrupted" }
  | { readonly kind: "reply"; readonly turnId: string; readonly text: string };

const norm = (s: string): string => s.replace(/\s+/g, " ").trim();

/** The turn that carries `sent`: the first after `afterTurnId` whose message holds the words. */
export const turnForSent = (turns: ReadonlyArray<TurnView>, sent: VoiceSent): TurnView | undefined => {
  const from = sent.afterTurnId === null ? 0 : turns.findIndex((t) => t.turnId === sent.afterTurnId) + 1;
  // The last turn was trimmed from a partial view: only turns after it count; none is found yet.
  if (sent.afterTurnId !== null && from === 0) return undefined;
  const words = norm(sent.text);
  return turns.slice(from).find((t) => norm(t.userText).includes(words));
};

/** Where the loop stands on its sent utterance. */
export const voiceReplyStep = (
  turns: ReadonlyArray<TurnView>,
  status: ThreadStatus | undefined,
  sent: VoiceSent,
): VoiceReplyStep => {
  if (status === "awaiting-approval") return { kind: "approval" };
  const turn = turnForSent(turns, sent);
  if (turn === undefined || turn.state === "running") return { kind: "wait" };
  if (turn.parts.some((p) => p.kind === "approval" && p.decision === null && p.app !== true)) return { kind: "approval" };
  if (turn.state !== "completed") return { kind: "ended", state: turn.state };
  return { kind: "reply", turnId: turn.turnId, text: speakableReply(turn.parts) };
};

/** Markdown to plain sentences: no code, link targets, emphasis marks, headings or list marks. */
export const speakableMarkdown = (md: string): string =>
  md
    .replace(/```[\s\S]*?(```|$)/g, ` ${CODE_SPOKEN} `)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .split("\n")
    // A table row reads as noise: it stays in the chat.
    .filter((line) => !/^\s*\|.*\|\s*$/.test(line))
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/^\s*>\s?/, "")
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
        .replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/, ""),
    )
    .join("\n")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,!?:;]|$)/g, "$1$2")
    .replace(/~~(.+?)~~/g, "$1")
    // A line or paragraph that ends without punctuation ends as a sentence (a pause when read).
    .replace(/([^.!?:;,\s])[ \t]*\n\s*/g, "$1. ")
    .replace(/\s+/g, " ")
    .trim();

/** Cut at the last sentence end before `max` (else a word), with a pointer to the rest. */
export const capSpoken = (text: string, max = SPOKEN_REPLY_MAX): string => {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("! "), head.lastIndexOf("? "));
  const cut = sentence > max / 2 ? head.slice(0, sentence + 1) : head.slice(0, Math.max(head.lastIndexOf(" "), 1)).concat("…");
  return `${cut} ${SPOKEN_REST}`;
};

/** The agent's own reply (not a subagent's), read aloud: its text parts, plain, capped. */
export const speakableReply = (parts: ReadonlyArray<PartView>): string => {
  const text = parts
    .filter((p): p is Extract<PartView, { kind: "text" }> => p.kind === "text" && p.parent === undefined)
    .map((p) => p.text)
    .join("\n\n");
  const spoken = capSpoken(speakableMarkdown(text));
  return spoken === "" ? SPOKEN_EMPTY : spoken;
};
