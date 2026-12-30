import { type CommentAnswer, commentAnswerOf, type LineComment, lineCommentsOf, type QueuedMessage } from "@aftermath/contracts";
import type { PartView, TurnView } from "@/data/thread-view";

/*
 * What became of the comments a thread was sent: they stay under their lines, with the agent's
 * answer to each, until the owner writes about something else. Pure.
 */

export type SentState = "queued" | "sent" | "next" | "working" | "done" | "question";

export interface SentComment extends LineComment {
  /** Unique among the thread's comments. */
  readonly id: string;
  readonly state: SentState;
  /** The agent's words: what it did, or what it asks. */
  readonly answer: string;
  readonly choices: ReadonlyArray<string>;
}

/** Each comment's newest answer in a turn, by number. */
export const answersIn = (parts: ReadonlyArray<PartView>): ReadonlyMap<number, CommentAnswer> => {
  const out = new Map<number, CommentAnswer>();
  for (const p of parts) {
    const a = p.kind === "tool" && p.output !== null ? commentAnswerOf(p.name, p.output, p.isError === true) : null;
    if (a !== null) out.set(a.n, a);
  }
  return out;
};

const place = (c: LineComment): string => JSON.stringify([c.path, c.side, c.code, c.start]);

const ofTurn = (turn: TurnView): ReadonlyArray<SentComment> | null => {
  const read = lineCommentsOf(turn.userText);
  if (read === null) return null;
  const answers = answersIn(turn.parts);
  const running = turn.state === "running";
  return read.comments.map((c, i) => {
    const a = answers.get(i + 1);
    // Work a turn stopped in the middle of goes on no more.
    const state: SentState = a !== undefined && (a.state !== "working" || running) ? a.state : running && answers.size > 0 ? "next" : "sent";
    return { ...c, id: `${turn.turnId}:${i}`, state, answer: a?.text ?? "", choices: a?.choices ?? [] };
  });
};

/** The comments to show under their lines: the last messages' that carried some, then the queued ones'. A later one takes an earlier one's place on the same lines. */
export const sentComments = (turns: ReadonlyArray<TurnView>, queue: ReadonlyArray<QueuedMessage>): ReadonlyArray<SentComment> => {
  const groups: Array<ReadonlyArray<SentComment>> = [];
  for (const turn of turns.toReversed()) {
    const own = ofTurn(turn);
    if (own === null) break;
    groups.unshift(own);
  }
  for (const m of queue) {
    const read = lineCommentsOf(m.text);
    if (read !== null) groups.push(read.comments.map((c, i) => ({ ...c, id: `${m.id}:${i}`, state: "queued" as const, answer: "", choices: [] })));
  }
  return groups.flatMap((group, g) => {
    const later = new Set(groups.slice(g + 1).flat().map(place));
    return group.filter((c) => !later.has(place(c)));
  });
};

/** How many of a running message's comments are dealt with; null when it carried none. */
export const commentsProgress = (turn: Pick<TurnView, "userText" | "parts">): { readonly done: number; readonly of: number } | null => {
  const read = lineCommentsOf(turn.userText);
  if (read === null) return null;
  const answers = answersIn(turn.parts);
  return { done: read.comments.filter((_, i) => (answers.get(i + 1)?.state ?? "working") !== "working").length, of: read.comments.length };
};
