import { type Board, type BoardNoticeKind, needsYouKey, needsYouOf } from "@aftermath/contracts";
import { urgentStallOf } from "../kanban/card-fields.js";

/*
 * "Needs you" (2026-12-07): which board changes become a notification. Pure and coalesced: it
 * remembers, per card, the needs-you state it last saw (`needsYouKey`) and whether it saw it
 * merged, and per project whether the merge queue was paused or stuck; a notice goes out only when
 * one of those changes into a state worth telling (at most one per card per state: a card that
 * stays stuck, or whose board is rebuilt a hundred times, is told once). A project's first board
 * is taken as it is, silently: an app start never replays what the owner already had.
 */

export interface BoardNotice {
  readonly kind: BoardNoticeKind;
  readonly projectId: string;
  /** The card concerned (`queue-*`: the card that stopped the queue, when one did). */
  readonly cardId: string | null;
  /** The card's thread, for the click (null: none yet). */
  readonly threadId: string | null;
  /** The card's title (`queue-paused` with no card: null). */
  readonly title: string | null;
  /** What is wrong, in the board's words; null: nothing to add. */
  readonly reason: string | null;
}

interface CardSeen {
  readonly needs: string | null;
  readonly merged: boolean;
  /** Goals 3: a goal's plan auto-applied, as its `updatedAt` (null: not so). */
  readonly autoPlanned: string | null;
  /** Card fields: why an Urgent card is stalled (`urgentStallOf`), or null. */
  readonly stalled: string | null;
}

interface ProjectSeen {
  readonly cards: Map<string, CardSeen>;
  paused: boolean;
  /** The card that holds the queue stuck, or null. */
  stuck: string | null;
}

/** A queue `waiting` reason that is only a pause for the card's own live run, not the queue failing. */
export type TransientWait = (reason: string | null) => boolean;

export class BoardNoticeTracker {
  private readonly projects = new Map<string, ProjectSeen>();

  constructor(private readonly transientWait: TransientWait = () => false) {}

  /** The notices `board`'s changes since the project's last board call for, in board order. */
  observe(board: Board): ReadonlyArray<BoardNotice> {
    const before = this.projects.get(board.projectId);
    const cards = new Map<string, CardSeen>();
    const notices: BoardNotice[] = [];
    let stuck: { readonly cardId: string; readonly title: string; readonly threadId: string | null; readonly reason: string | null } | null =
      null;
    for (const card of board.cards) {
      const seen: CardSeen = {
        needs: needsYouKey(card, board.autoRounds),
        merged: card.merge?.state === "merged",
        autoPlanned: card.plan?.state === "applied" && card.plan.appliedBy === "auto" ? card.plan.updatedAt : null,
        stalled: urgentStallOf(card),
      };
      cards.set(card.id, seen);
      const merge = card.merge;
      // A card that needs the owner itself is told as that; the queue's notice is for the rest.
      if (
        stuck === null &&
        seen.needs === null &&
        card.column === "merge" &&
        merge?.state === "waiting" &&
        !this.transientWait(merge.reason)
      ) {
        stuck = { cardId: card.id, title: card.title, threadId: card.threadId, reason: merge.reason };
      }
      if (before === undefined) continue;
      const was = before.cards.get(card.id);
      const base = { projectId: board.projectId, cardId: card.id, threadId: card.threadId, title: card.title };
      if (seen.needs !== null && seen.needs !== (was?.needs ?? null)) {
        notices.push({ ...base, kind: "needs-you", reason: needsYouOf(card, board.autoRounds)?.reason ?? null });
      }
      // Card fields: an Urgent card that stalls is told once per reason (not while it needs the
      // owner: that is its needs-you notice).
      if (seen.needs === null && seen.stalled !== null && seen.stalled !== (was?.stalled ?? null)) {
        notices.push({ ...base, kind: "urgent-stalled", reason: seen.stalled });
      }
      if (seen.merged && was !== undefined && !was.merged) {
        notices.push({ ...base, kind: "merged", reason: null });
      }
      // Goals 3: an automatically applied plan is told once (the owner did not approve it).
      if (seen.autoPlanned !== null && seen.autoPlanned !== (was?.autoPlanned ?? null)) {
        const n = card.plan?.cards ?? 0;
        notices.push({ ...base, kind: "goal-planned", reason: `${n} card${n === 1 ? "" : "s"} added to To do` });
      }
    }
    if (before !== undefined) {
      if (board.mergePaused && !before.paused) {
        notices.push({ kind: "queue-paused", projectId: board.projectId, cardId: null, threadId: null, title: null, reason: null });
      }
      if (stuck !== null && before.stuck === null) {
        notices.push({ kind: "queue-failing", projectId: board.projectId, ...stuck });
      }
    }
    this.projects.set(board.projectId, { cards, paused: board.mergePaused, stuck: stuck?.cardId ?? null });
    return notices;
  }

  /** Forgets a project (deleted): its next board is taken silently again. */
  forget(projectId: string): void {
    this.projects.delete(projectId);
  }

  /** Forgets every project not in `keep` (the projects that still have cards). */
  forgetExcept(keep: ReadonlySet<string>): void {
    for (const projectId of [...this.projects.keys()]) if (!keep.has(projectId)) this.projects.delete(projectId);
  }

  /** Diagnostics: projects and cards held. */
  size(): { readonly projects: number; readonly cards: number } {
    let cards = 0;
    for (const p of this.projects.values()) cards += p.cards.size;
    return { projects: this.projects.size, cards };
  }
}
