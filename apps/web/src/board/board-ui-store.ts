import { useCallback, useSyncExternalStore } from "react";

/*
 * UI 7: the board's view-only state, per project: the toolbar's filter, and the toolbar's
 * "New card" asking a column's `+` form to open. Nothing here reaches the server. Each card reads
 * only whether it matches, so typing in the filter re-renders just the cards that flip.
 */

type Listener = () => void;

const filters = new Map<string, string>();
const filterListeners = new Map<string, Set<Listener>>();

const listen = (map: Map<string, Set<Listener>>, key: string, cb: Listener): (() => void) => {
  let set = map.get(key);
  if (set === undefined) {
    set = new Set();
    map.set(key, set);
  }
  set.add(cb);
  return () => {
    set.delete(cb);
    if (set.size === 0) map.delete(key);
  };
};

const notify = (map: Map<string, Set<Listener>>, key: string): void => {
  for (const cb of map.get(key) ?? []) cb();
};

/** The filter as typed; matching ignores case and the spaces around it. */
export const setBoardFilter = (projectId: string, query: string): void => {
  if ((filters.get(projectId) ?? "") === query) return;
  if (query === "") filters.delete(projectId);
  else filters.set(projectId, query);
  notify(filterListeners, projectId);
};

export const useBoardFilter = (projectId: string): string => {
  const sub = useCallback((cb: Listener) => listen(filterListeners, projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => filters.get(projectId) ?? "");
};

/** Whether `title` passes `query` (empty: everything does). */
export const matchesFilter = (title: string, query: string): boolean => {
  const q = query.trim().toLocaleLowerCase();
  return q === "" || title.toLocaleLowerCase().includes(q);
};

/** The filter as typed, outside React (drag handlers, reveal). */
export const getBoardFilter = (projectId: string): string => filters.get(projectId) ?? "";

/**
 * How many of a column's cards pass the filter (all of them with no filter). Read through
 * `useBoardSelect`, so a rename that makes a card match, or stop matching, counts at once.
 */
export const shownCount = (ids: readonly string[], title: (id: string) => string | undefined, query: string): number =>
  query.trim() === "" ? ids.length : ids.filter((id) => matchesFilter(title(id) ?? "", query)).length;

/** The column header's count: `shown/total` while the filter hides some of its cards. */
export const columnCountText = (shown: number, total: number): string => (shown === total ? `${total}` : `${shown}/${total}`);

/**
 * Bringing a card into view (the "N need approval" button, a newly created card) when the filter
 * may hide it. `show`: it passes the filter. `clear`: the owner asked for it, so the filter goes and
 * the card shows. `skip`: an automatic reveal never clears what the owner typed.
 */
export type RevealPlan = "show" | "clear" | "skip";
export const revealPlan = (title: string, query: string, asked: boolean): RevealPlan =>
  matchesFilter(title, query) ? "show" : asked ? "clear" : "skip";

/** Clears the filter when it hides `title`; true when it did. */
export const unfilterFor = (projectId: string, title: string): boolean => {
  if (revealPlan(title, getBoardFilter(projectId), true) !== "clear") return false;
  setBoardFilter(projectId, "");
  return true;
};

/** Whether this card's title passes the board's filter. */
export const useCardMatches = (projectId: string, title: string): boolean => {
  const sub = useCallback((cb: Listener) => listen(filterListeners, projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => matchesFilter(title, filters.get(projectId) ?? ""));
};

/** The toolbar's "New card": opens this column's inline form (a counter, so each press counts). */
type NewCardColumn = "backlog" | "todo";
const newCardRequests = new Map<string, number>();
const newCardListeners = new Map<string, Set<Listener>>();
const requestKey = (projectId: string, column: NewCardColumn): string => `${projectId}\u0000${column}`;

export const requestNewCard = (projectId: string, column: NewCardColumn): void => {
  const key = requestKey(projectId, column);
  newCardRequests.set(key, (newCardRequests.get(key) ?? 0) + 1);
  notify(newCardListeners, key);
};

export const useNewCardRequest = (projectId: string, column: NewCardColumn): number => {
  const key = requestKey(projectId, column);
  const sub = useCallback((cb: Listener) => listen(newCardListeners, key, cb), [key]);
  return useSyncExternalStore(sub, () => newCardRequests.get(key) ?? 0);
};
