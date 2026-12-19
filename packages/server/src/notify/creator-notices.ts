import { type Board, type BoardCard, needsYouKey, needsYouOf } from "@aftermath/contracts";
import type { TransientWait } from "./board-notices.js";

/*
 * AFT-602: the chat that created a card hears what becomes of it. A one-line notice goes to the
 * card's creating chat when the card comes to need the owner, is held (a merge that waits, a test
 * run held while main is red, a follow-up nobody pulls), merges, or, for a goal, when all its cards
 * are done. Pure and coalesced like `BoardNoticeTracker`: per card it remembers each state it last
 * saw, and a notice goes out only when one changes into a state worth telling (once per card per
 * state: a board rebuilt every tick repeats nothing). A project's first board is taken silently.
 * Who created the card (`cards.created_by_thread_id`) is not on the board: the caller looks it up.
 */

export type CreatorNoticeKind = "needs-you" | "held" | "merged" | "goal-done";

export interface CreatorNotice {
  readonly kind: CreatorNoticeKind;
  readonly projectId: string;
  readonly cardId: string;
  /** The one line posted into the creating chat. */
  readonly text: string;
}

interface Seen {
  readonly needs: string | null;
  readonly hold: string | null;
  readonly merged: boolean;
  readonly goalDone: boolean;
}

export interface CardHold {
  /** The hold's identity: told once per key. */
  readonly key: string;
  readonly reason: string;
}

const isFollowUpNotPulled = (card: BoardCard): boolean => card.column === "todo" && card.todoWaiting?.kind === "follow-up";

/** Why the card is held without needing the owner as such, or null. */
export const holdOf = (card: BoardCard, cards: ReadonlyMap<string, BoardCard>, dependedOn: ReadonlySet<string>, transientWait: TransientWait): CardHold | null => {
  const merge = card.merge;
  if (card.column === "merge" && merge?.state === "waiting" && !transientWait(merge.reason)) {
    return { key: "merge-wait", reason: `its merge is held${merge.reason === null ? "" : `: ${merge.reason}`}` };
  }
  if (card.mainRedSlot?.standing === "held") {
    return { key: "main-red", reason: "its test run is held until main is green again" };
  }
  if (isFollowUpNotPulled(card) && dependedOn.has(card.id)) {
    return { key: "follow-up", reason: "it is a follow-up other cards wait on, and follow-ups are never started automatically: start it" };
  }
  const waiting = card.todoWaiting;
  if (card.column === "todo" && waiting?.kind === "dependency") {
    for (const dep of waiting.on) {
      const other = cards.get(dep.id);
      if (!dep.done && other !== undefined && isFollowUpNotPulled(other)) {
        return {
          key: `follow-up-dep:${dep.id}`,
          reason: `it waits on the follow-up ${label(other)}, which is never started automatically: start it`,
        };
      }
    }
  }
  return null;
};

const label = (card: BoardCard): string => `${card.key === undefined ? "" : `${card.key} `}“${card.title}”`;

const isGoalDone = (card: BoardCard): boolean =>
  card.kind === "goal" && card.progress !== undefined && card.progress.total > 0 && card.progress.done >= card.progress.total;

export class CreatorNoticeTracker {
  private readonly projects = new Map<string, Map<string, Seen>>();

  constructor(private readonly transientWait: TransientWait = () => false) {}

  observe(board: Board): ReadonlyArray<CreatorNotice> {
    const before = this.projects.get(board.projectId);
    const byId = new Map(board.cards.map((c) => [c.id, c] as const));
    const dependedOn = new Set(board.cards.flatMap((c) => c.dependsOn));
    const seen = new Map<string, Seen>();
    const notices: CreatorNotice[] = [];
    for (const card of board.cards) {
      const hold = holdOf(card, byId, dependedOn, this.transientWait);
      const now: Seen = {
        needs: needsYouKey(card, board.autoRounds),
        // A card that needs the owner is told as that; a hold is for the rest.
        hold: hold?.key ?? null,
        merged: card.merge?.state === "merged",
        goalDone: isGoalDone(card),
      };
      seen.set(card.id, now);
      if (before === undefined) continue;
      const was = before.get(card.id);
      const at = { projectId: board.projectId, cardId: card.id };
      const name = `${card.kind === "goal" ? "Goal" : "Card"} ${label(card)}`;
      if (now.needs !== null && now.needs !== (was?.needs ?? null)) {
        const reason = needsYouOf(card, board.autoRounds)?.reason ?? "it waits for you";
        notices.push({ ...at, kind: "needs-you", text: `${name} needs the owner: ${reason}.` });
      } else if (now.needs === null && hold !== null && now.hold !== (was?.hold ?? null)) {
        notices.push({ ...at, kind: "held", text: `${name} is held: ${hold.reason}.` });
      }
      if (now.merged && was !== undefined && !was.merged) {
        notices.push({ ...at, kind: "merged", text: `${name} merged.` });
      }
      if (now.goalDone && was !== undefined && !was.goalDone) {
        const n = card.progress?.total ?? 0;
        notices.push({ ...at, kind: "goal-done", text: `${name} is done: all ${n} of its card${n === 1 ? "" : "s"} are done.` });
      }
    }
    this.projects.set(board.projectId, seen);
    return notices;
  }

  /** Forgets every project not in `keep` (the projects that still have cards). */
  forgetExcept(keep: ReadonlySet<string>): void {
    for (const projectId of [...this.projects.keys()]) if (!keep.has(projectId)) this.projects.delete(projectId);
  }
}
