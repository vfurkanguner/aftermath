import { createContext, useContext, useLayoutEffect, useRef, type RefObject } from "react";
import { riseIn, swapIn } from "./small-motion";

/*
 * Which rows of a live list just came to be in front of the owner. A row's own mount cannot say it:
 * a thread just opened, a turn scrolled back in and a fold just opened mount rows too. The list
 * knows (`useArrivals`), and its rows ask once, as they mount.
 */

export type Arrived = (id: string) => boolean;
export const ArrivalsContext = createContext<Arrived>(() => false);

const MOST_AT_ONCE = 4;

/**
 * For the list: a row is new when its id was not there the last time the list was drawn, and the
 * list is `live`. What it holds as it first mounts is history.
 */
export function useArrivals(live: boolean, ids: readonly string[]): Arrived {
  const seen = useRef<Set<string> | null>(null);
  seen.current ??= new Set(ids);
  const liveNow = useRef(live);
  liveNow.current = live;
  // Many at once are a thread catching up, not work happening.
  const caughtUp = useRef(false);
  caughtUp.current = ids.reduce((n, id) => (seen.current!.has(id) ? n : n + 1), 0) > MOST_AT_ONCE;
  const arrived = useRef<Arrived>((id) => liveNow.current && !caughtUp.current && !seen.current!.has(id));
  // After the rows' own layout effects: a parent's run last.
  useLayoutEffect(() => {
    for (const id of ids) seen.current!.add(id);
  });
  return arrived.current;
}

/** For a row: it rises into the list once, and its mark grows out of the live line's dots. */
export function useArrival(id: string, row: RefObject<Element | null>, mark?: RefObject<Element | null>): void {
  const arrived = useContext(ArrivalsContext);
  useLayoutEffect(() => {
    if (!arrived(id)) return;
    riseIn(row.current);
    swapIn(mark?.current);
    // Once, as it mounts.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
