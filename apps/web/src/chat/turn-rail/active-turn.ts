/*
 * The active turn of each thread (phase 10, spec §11.7): the turn list publishes its visible range
 * (the virtualizer's range, or the in-flow observer's), and the rail subscribes once. Module-level,
 * no timers. Active = the last turn when the view sits at the bottom, else the first visible one;
 * listeners hear only when that index changes.
 */

interface ThreadRange {
  first: number;
  last: number;
  atBottom: boolean;
  active: number;
}

/** No range published yet. */
const NONE = -1;

const ranges = new Map<string, ThreadRange>();
const listeners = new Map<string, Set<(index: number) => void>>();

const activeOf = (first: number, last: number, atBottom: boolean): number => (atBottom ? last : first);

/** Called by the turn list on each commit that may have moved its range. */
export const publishVisibleRange = (threadId: string, first: number, last: number, atBottom: boolean): void => {
  const active = first < 0 ? NONE : activeOf(first, last, atBottom);
  const previous = ranges.get(threadId);
  if (previous === undefined) ranges.set(threadId, { first, last, atBottom, active });
  else {
    previous.first = first;
    previous.last = last;
    previous.atBottom = atBottom;
    if (previous.active === active) return;
    previous.active = active;
  }
  const set = listeners.get(threadId);
  if (set === undefined) return;
  for (const fn of set) fn(active);
};

/** Forgets `threadId`'s range (its list unmounted); subscribers hear "none". */
export const clearVisibleRange = (threadId: string): void => {
  if (!ranges.delete(threadId)) return;
  const set = listeners.get(threadId);
  if (set === undefined) return;
  for (const fn of set) fn(NONE);
};

/** The active turn's index, or -1 before the list published a range. */
export const getActiveTurn = (threadId: string): number => ranges.get(threadId)?.active ?? NONE;

export const subscribeActiveTurn = (threadId: string, fn: (index: number) => void): (() => void) => {
  let set = listeners.get(threadId);
  if (set === undefined) {
    set = new Set();
    listeners.set(threadId, set);
  }
  set.add(fn);
  return () => {
    const current = listeners.get(threadId);
    if (current === undefined) return;
    current.delete(fn);
    if (current.size === 0) listeners.delete(threadId);
  };
};
