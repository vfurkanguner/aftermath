import { ASK_OWNER_TOOL_NAME, type CardRunKind } from "@aftermath/contracts";

/*
 * AFT-565: a card's agent can stop for the owner's decision. Seen on another project: an agent
 * followed its card's rule and stopped to wait for the owner; its run ended with an empty diff, the
 * card went to Review, the review could only say "changes" on it (an approve needs a change), and
 * two fix rounds were spent before "rounds used up". The question never reached the owner.
 *
 * Now an implement or fix run that asked the owner (`board_ask_owner`, or a `task` problem report)
 * ends with the card kept in In progress and the `needs-decision` attention (the question as its
 * message): no review starts and no round is spent. A run that ended with no change at all (an
 * empty diff and no commit of its own) stops the same way: the review could never approve it. The
 * owner's reply in the card's chat clears it and starts a run with the answer. Pure: no I/O.
 */

export { ASK_OWNER_TOOL_NAME };
/** The question's longest length, in characters (clipped beyond). */
export const OWNER_QUESTION_MAX = 1000;
/** The empty-diff stop quotes at most this much of the agent's last message. */
export const NO_CHANGE_QUOTE_MAX = 600;

export const ASK_OWNER_EMPTY = "question is empty: ask the owner what you need decided, with the options you see.";
export const ASK_OWNER_NOT_A_CARD_RUN = "Only a card's own implement or fix run can ask its owner: this turn is not one.";
export const ASK_OWNER_RECORDED =
  "Recorded: when this turn ends, the card stays in In progress with your question in the owner's “Needs you” (no review starts, no round is spent). Write what you found and what you need decided in your progress note, then end your turn now; the owner's answer starts your next run.";

/** The empty-diff stop's message when the agent wrote no last message. */
export const NO_CHANGE_SILENT = "the run ended without a last message";

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** The tool's question, whitespace folded and clipped; null when empty. */
export const parseOwnerQuestion = (input: unknown): string | null => {
  const text = typeof input === "string" ? input.replace(/\s+/g, " ").trim() : "";
  return text === "" ? null : clip(text, OWNER_QUESTION_MAX);
};

/**
 * The runs that end in Review when they complete (implement and fix runs, the owner's reply),
 * so the ones an ask stops instead. A review, a test or a set-up run never asks.
 */
export const asksOwnerKinds: ReadonlySet<CardRunKind> = new Set<CardRunKind>(["first", "continue", "resume", "reply", "fix"]);

/** The empty-diff stop's message: `No change: <the agent's last message>`. */
export const noChangeMessage = (lastMessage: string | null): string => {
  const said = lastMessage?.replace(/\s+/g, " ").trim() ?? "";
  return `No change: ${said === "" ? NO_CHANGE_SILENT : clip(said, NO_CHANGE_QUOTE_MAX)}`;
};

/** The card's activity line when it stops for the owner. */
export const needsDecisionLine = (message: string): string => `Waiting for the owner's decision: ${clip(message, 300)}`;
/** AFT-604: the card's activity line when a completed run left uncommitted work (kept from Review). */
export const UNCOMMITTED_KEPT_LINE = "Uncommitted work: kept in In progress, not sent to Review (Resume asks the agent to commit)";
/** The card's activity line when the owner's reply clears it. */
export const DECISION_ANSWERED_LINE = "The owner answered: the card's agent runs with the answer";

/**
 * Where a completed implement or fix run goes. `asked`: the question the run asked the owner (or
 * null). `noChange`: the card's worktree has no change since its base and no commit of its own
 * (null: unread, which never stops the card). `lastMessage`: the agent's last reply.
 */
export const completedRunPlace = (p: {
  readonly kind: CardRunKind;
  readonly asked: string | null;
  readonly noChange: boolean | null;
  readonly lastMessage: string | null;
  /**
   * AFT-604: the refusal of a Review entry with uncommitted work (`reviewCommitRefusal`), or null.
   * Such a run stays in In progress with the reason: its review would only fail to start.
   */
  readonly uncommitted?: string | null;
}):
  | { readonly kind: "review" }
  | { readonly kind: "decision"; readonly message: string }
  | { readonly kind: "uncommitted"; readonly message: string } => {
  if (!asksOwnerKinds.has(p.kind)) return { kind: "review" };
  if (p.asked !== null) return { kind: "decision", message: p.asked };
  if (p.uncommitted != null) return { kind: "uncommitted", message: p.uncommitted };
  if (p.noChange === true) return { kind: "decision", message: noChangeMessage(p.lastMessage) };
  return { kind: "review" };
};
