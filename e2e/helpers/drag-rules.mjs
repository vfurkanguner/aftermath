// The pure rules of `dragCard` (e2e/helpers/board.ts): where it aims, when the board's drop
// indicator agrees, when a failed drag reads as a product bug, and when a drop missed its column.
// Kept apart from board.ts (Playwright, node:sqlite) so `node --test` covers them
// (scripts/board-e2e/drag-rules.test.mjs). Pure.

/** `slotPoint` aims this far down the card now at the slot (its first attempt). */
export const SLOT_AIM_FRACTION = 0.25;
/** The dragged card's centre this far down card k, per attempt: all above its middle (slot k). */
export const SLOT_BEFORE_FRACTIONS = Object.freeze([SLOT_AIM_FRACTION, 0.1, 0.4]);
/** For the end slot after the first attempt (below the last card): below the last card's middle. */
export const SLOT_AFTER_FRACTIONS = Object.freeze([0.75, 0.9]);

/**
 * The slot the board's indicator shows for a drop aimed at `toIndex` in a column of `n` cards (the
 * dragged one left out): any index past the end is the end, `n`.
 */
export const expectedSlot = (toIndex, n) => Math.min(toIndex, n);

/**
 * How many different aims `slotPoint` cycles through for `toIndex` among `n` cards: the "before
 * card k" fractions, or the end's (below the last card, then each "after" fraction).
 */
export const aimCycle = (toIndex, n) => (toIndex < n ? SLOT_BEFORE_FRACTIONS.length : SLOT_AFTER_FRACTIONS.length + 1);

/**
 * The aim of `attempt` for `toIndex` among `n` cards: a fraction of the card it is judged against
 * ("before" card k, or "after" the last), or "below" (under the last card), or "empty".
 */
export function aimOf(toIndex, n, attempt) {
  if (n === 0) return { kind: "empty" };
  if (toIndex < n) return { kind: "before", fraction: SLOT_BEFORE_FRACTIONS[attempt % SLOT_BEFORE_FRACTIONS.length] };
  const pick = attempt % aimCycle(toIndex, n);
  return pick === 0 ? { kind: "below" } : { kind: "after", fraction: SLOT_AFTER_FRACTIONS[pick - 1] };
}

/**
 * Whether the board's drop indicator (`shown`: its column and index, the dragged card left out)
 * means a drop at `toIndex` of `toColumn` holding `n` cards. `toIndex` "any": only the column
 * counts (a caller that checks the column, not the slot). An index of null (no line found in the
 * column's body) never matches a slot.
 */
export function indicatorMatches(shown, toColumn, toIndex, n) {
  if (shown === null || shown === undefined || shown.column !== toColumn) return false;
  if (toIndex === "any") return true;
  return shown.index !== null && shown.index === expectedSlot(toIndex, n);
}

/**
 * "product drag bug? " when the board showed another slot on at least one whole cycle of aims
 * (`cycle`, from `aimCycle`) that each put the dragged card's centre where the board's own rule
 * means the slot asked for; else "".
 */
export const dragVerdict = (boardDisagreed, cycle) => (cycle > 0 && boardDisagreed >= cycle ? "product drag bug? " : "");

/**
 * A "Dropped “<title>” in <column>…" announcement of this card naming another column than `label`
 * (another card's line is an earlier drag's, not yet replaced: no miss).
 */
export const missedDrop = (announced, title, label) =>
  announced.startsWith(`Dropped “${title}” in `) && !announced.includes(` in ${label}, `) && !announced.endsWith(` in ${label}.`);
