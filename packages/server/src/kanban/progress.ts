import { CARD_PROGRESS_MAX } from "@aftermath/contracts";

/*
 * C1 unattended §7: who may write a card's progress note (`board_set_progress`). The note itself
 * is stored in `cards.progress` (0031) and starts every run's prompt (`prompt.ts` `withProgress`).
 */

export const PROGRESS_REVIEW_REFUSED = "A review turn cannot write the card's progress note.";
export const PROGRESS_NO_CARD = "Only a card's own turn can write its progress note.";
export const PROGRESS_OTHER_CARD = "A turn writes only its own card's progress note.";
export const PROGRESS_TEXT_MISSING = "Give the note as text.";
export const PROGRESS_TOO_LONG = `The note is longer than ${CARD_PROGRESS_MAX} characters; shorten it.`;

/** Characters, not UTF-16 units (an emoji counts once). */
export const charCount = (text: string): number => Array.from(text).length;

/**
 * Whether a turn may write this progress note: null when it may, else the refusal. A review turn
 * never may; otherwise only the card whose thread the turn is on (`ownCardId`), never another card
 * named with `cardId`, and only a text of at most `CARD_PROGRESS_MAX` characters (trimmed).
 */
export const progressRefusal = (p: {
  readonly reviewThread: boolean;
  readonly ownCardId: string | null;
  readonly cardId: unknown;
  readonly text: unknown;
}): string | null => {
  if (p.reviewThread) return PROGRESS_REVIEW_REFUSED;
  if (p.ownCardId === null) return PROGRESS_NO_CARD;
  if (p.cardId !== undefined && p.cardId !== "" && p.cardId !== p.ownCardId) return PROGRESS_OTHER_CARD;
  if (typeof p.text !== "string") return PROGRESS_TEXT_MISSING;
  if (charCount(p.text.trim()) > CARD_PROGRESS_MAX) return PROGRESS_TOO_LONG;
  return null;
};
