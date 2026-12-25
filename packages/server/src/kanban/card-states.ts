import type { BoardCard, Thread, Workspace } from "@aftermath/contracts";

/*
 * A card chat's row in the sidebar says what its board card says: the workspace's `Thread.card`
 * carries the board's own badge, queue position and live run kind (`BoardCard`'s, computed by
 * the board service). Pure; `board-service.ts` reads the cards and the engine.
 */

/** The board's state of one card, as `BoardCard` and a card chat's `Thread.card` carry it. */
export type CardState = Pick<BoardCard, "badge" | "queuePosition" | "liveKind">;

/**
 * Everything a card chat's row shows about its card, read in one go: the badge and the card's
 * column, title and attention from the same cards row. The thread snapshot's own `card` is not
 * republished on a move, so its column may be stale; this one overwrites it, so the row (and
 * its Delete rule) never pairs a fresh badge with an old column.
 */
export type CardChatState = CardState &
  Pick<NonNullable<Thread["card"]>, "column" | "title" | "attention"> &
  Pick<NonNullable<Thread["card"]>, "key" | "held">;

/**
 * The workspace with each card chat's `card` carrying its state; `stateOf` answers undefined for
 * a card it does not know (its row stays as it was). A project with no card chat is untouched.
 */
export const applyCardStates = (
  workspace: Workspace,
  stateOf: (projectId: string, cardId: string) => CardChatState | undefined,
): Workspace => ({
  projects: workspace.projects.map((entry) => {
    if (!entry.threads.some((th) => th.card !== undefined)) return entry;
    const threads = entry.threads.map((th): Thread => {
      if (th.card === undefined) return th;
      const state = stateOf(entry.project.id, th.card.id);
      return state === undefined ? th : { ...th, card: { ...th.card, ...state } };
    });
    return { ...entry, threads };
  }),
});

/** The projects with a card chat: the only ones whose cards are read. */
export const projectsWithCardChats = (workspace: Workspace): ReadonlyArray<string> =>
  workspace.projects.filter((p) => p.threads.some((th) => th.card !== undefined)).map((p) => p.project.id);

/** What a re-emit on a board change compares: only the card chats' states (a move included). */
export const cardStatesKey = (workspace: Workspace): string =>
  JSON.stringify(
    workspace.projects.flatMap((p) =>
      p.threads.flatMap((th) =>
        th.card === undefined
          ? []
          : [
              [
                th.id,
                th.card.column,
                th.card.title,
                th.card.attention,
                th.card.badge ?? null,
                th.card.queuePosition ?? null,
                th.card.liveKind ?? null,
                th.card.key ?? null,
                th.card.held ?? false,
              ],
            ],
      ),
    ),
  );
