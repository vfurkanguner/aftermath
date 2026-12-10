/*
 * UI 6: the dock tab menu's index arithmetic, on a group's tabs as a list of pinned flags (left to
 * right). Pure, so the rules are tested without a dock: pinned tabs stay left of every unpinned
 * one, a move never crosses that line, and the bulk closes spare pinned tabs.
 */

/** How many tabs are pinned; with pinned-first order kept, they are the first this many. */
export const pinnedCount = (pinned: readonly boolean[]): number => pinned.filter(Boolean).length;

export type BulkClose = "others" | "right" | "all";

/**
 * The indexes a bulk close removes, for the tab at `at`: "others" every tab but it, "right" the
 * tabs after it, "all" every tab. Pinned tabs are never in the list (only an explicit Close, or
 * ⌘W on the tab, closes a pinned tab).
 */
export const bulkCloseIndexes = (pinned: readonly boolean[], at: number, mode: BulkClose): number[] => {
  const out: number[] = [];
  pinned.forEach((isPinned, i) => {
    if (isPinned) return;
    if (mode === "others" && i === at) return;
    if (mode === "right" && i <= at) return;
    out.push(i);
  });
  return out;
};

/**
 * Where "Move left" (`-1`) or "Move right" (`1`) takes the tab at `at`; `null` when it cannot go:
 * at the end of the group, or at the line between pinned and unpinned tabs.
 */
export const moveIndex = (pinned: readonly boolean[], at: number, step: -1 | 1): number | null => {
  const to = at + step;
  if (to < 0 || to >= pinned.length) return null;
  if (pinned[to] !== pinned[at]) return null;
  return to;
};

/**
 * Where the tab at `at` goes once (un)pinned: a newly pinned tab becomes the last pinned one, an
 * unpinned tab the first unpinned one. `pinned` is the order before the change.
 */
export const pinIndex = (pinned: readonly boolean[], at: number, pin: boolean): number => {
  const count = pinnedCount(pinned);
  if (pin) return pinned[at] === true ? at : count;
  return pinned[at] === true ? count - 1 : at;
};

/**
 * The order that puts pinned tabs first, keeping each side's own order: a list of the current
 * indexes, in their new order. Equal to `[0, 1, …]` when the order is already right.
 */
export const pinnedFirstOrder = (pinned: readonly boolean[]): number[] => {
  const idx = pinned.map((_, i) => i);
  return [...idx.filter((i) => pinned[i] === true), ...idx.filter((i) => pinned[i] !== true)];
};

/** Whether the order already has every pinned tab before every unpinned one. */
export const isPinnedFirst = (pinned: readonly boolean[]): boolean =>
  pinnedFirstOrder(pinned).every((v, i) => v === i);
