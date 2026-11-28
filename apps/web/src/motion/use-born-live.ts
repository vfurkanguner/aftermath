import { useState } from "react";

/*
 * Which turns are "born live": first seen while the owner is already looking at a thread, not
 * part of the history that opens with it. Only those animate in (spec 11.6.7). The thread view
 * has no "loaded" flag (history replays through the same stream as live events), so it is read
 * from the shape of what arrives: history comes in bulk or on top of turns already shown, a live
 * turn is ONE new turn after the thread was populated, or the first turn of an empty thread
 * while it runs.
 *
 * Failure modes this must not have: an enter on history, on a virtualised remount (a turn
 * scrolled out and back in) or on a thread switch (the same turn id is already decided), and a
 * second enter for a turn that already played. A live turn is therefore handed out ONCE.
 */

interface Tracker {
  /** Every turn id this session has seen in the thread. */
  readonly seen: Set<string>;
  /** The thread had turns on the previous call. */
  populated: boolean;
}

const trackers = new Map<string, Tracker>();
/** Live turns that have not played their enter yet. */
const pending = new Set<string>();

/**
 * Called by the thread's turn list on every render, before its turns render. Idempotent: calling
 * it twice with the same turns changes nothing.
 */
export const trackTurns = (
  threadId: string,
  turns: ReadonlyArray<{ readonly turnId: string; readonly state: string }>,
): void => {
  let tracker = trackers.get(threadId);
  if (tracker === undefined) {
    tracker = { seen: new Set(), populated: false };
    trackers.set(threadId, tracker);
  }
  const fresh = turns.filter((turn) => !tracker.seen.has(turn.turnId));
  const [only] = fresh;
  if (fresh.length === 1 && only !== undefined) {
    const firstOfEmpty = !tracker.populated && turns.length === 1 && only.state === "running";
    if (tracker.populated || firstOfEmpty) pending.add(only.turnId);
  }
  for (const turn of fresh) tracker.seen.add(turn.turnId);
  tracker.populated = turns.length > 0;
};

/** The thread's list unmounted: forget what it had seen (bounded state; a re-open reads as history). */
export const releaseTurns = (threadId: string): void => {
  const tracker = trackers.get(threadId);
  if (tracker === undefined) return;
  for (const id of tracker.seen) pending.delete(id);
  trackers.delete(threadId);
};

/**
 * True for the instance that mounts a born-live turn first, false for history and for every
 * remount of the same turn. Stable for the life of the component.
 */
export function useBornLive(turnId: string): boolean {
  const [born] = useState(() => pending.delete(turnId));
  return born;
}
