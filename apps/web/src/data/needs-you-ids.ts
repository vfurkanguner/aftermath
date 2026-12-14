import { BOARD_COLUMNS, type BoardCard, type BoardColumn, needsYouOf, urgentFirst } from "@aftermath/contracts";

/**
 * "Needs you" (2026-12-07): the ids of the cards waiting for the owner (`needsYouOf`): Urgent
 * cards first (card fields), then board order. Follow-ups E: also recomputed when the owner archives or restores a card (`setCardArchived`),
 * so an archived card's row leaves the strip at once, not at the next board push.
 */
export const needsYouIds = (
  lists: Readonly<Record<BoardColumn, readonly string[]>>,
  cards: ReadonlyMap<string, BoardCard>,
  autoRounds: number,
): string[] => {
  const ids: string[] = [];
  for (const column of BOARD_COLUMNS) {
    for (const id of lists[column]) {
      const card = cards.get(id);
      if (card !== undefined && needsYouOf(card, autoRounds) !== null) ids.push(id);
    }
  }
  return urgentFirst(ids, (id) => cards.get(id)?.priority === "urgent");
};
