import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";

/*
 * Card order inside a column: fractional-indexing keys. They are base-62 ASCII
 * (`0-9A-Za-z`), so SQLite's `COLLATE BINARY` and JS `<` order them identically. Ranks are
 * generated only on the server; the client sends `(toColumn, toIndex)`, never a rank.
 */

/** A key longer than this makes the column rebalance in the same transaction. */
export const RANK_MAX_LENGTH = 48;

/**
 * The rank for a card inserted at `index` of a column whose ranks (ascending, the moved card
 * excluded) are `ranks`. `index` is clamped to `[0, ranks.length]`.
 */
export const rankAt = (ranks: readonly string[], index: number): string => {
  const at = Math.min(Math.max(Number.isFinite(index) ? Math.trunc(index) : 0, 0), ranks.length);
  return generateKeyBetween(ranks[at - 1] ?? null, ranks[at] ?? null);
};

export const needsRebalance = (rank: string): boolean => rank.length > RANK_MAX_LENGTH;

/** `n` fresh, evenly short keys for a whole column, in order. */
export const rebalance = (n: number): string[] => generateNKeysBetween(null, null, n);
