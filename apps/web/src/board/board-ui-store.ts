import { useCallback, useSyncExternalStore } from "react";

/*
 * UI 7: the board's view-only state, per project: the toolbar's filter, and the toolbar's
 * "New card" asking a column's `+` form to open. Nothing here reaches the server. Each card reads
 * only whether it matches, so typing in the filter re-renders just the cards that flip.
 *
 * Goals 2 (2026-12-11): the goals strip's goal filter (one goal's cards only), the board's view
 * (Flat or Group by goal, kept per project in `localStorage`), the lanes the owner collapsed, and
 * the "New goal" request.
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

/** Goals 2: the goal the strip filters the board to (its cards only); null shows every card. */
const goalFilters = new Map<string, string>();

export const setGoalFilter = (projectId: string, goalId: string | null): void => {
  if ((goalFilters.get(projectId) ?? null) === goalId) return;
  if (goalId === null) goalFilters.delete(projectId);
  else goalFilters.set(projectId, goalId);
  notify(filterListeners, projectId);
};

/** A goal chip's click: filter to that goal, or clear the filter when it is that goal already. */
export const toggleGoalFilter = (projectId: string, goalId: string): void =>
  setGoalFilter(projectId, goalFilters.get(projectId) === goalId ? null : goalId);

export const getGoalFilter = (projectId: string): string | null => goalFilters.get(projectId) ?? null;

export const useGoalFilter = (projectId: string): string | null => {
  const sub = useCallback((cb: Listener) => listen(filterListeners, projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => goalFilters.get(projectId) ?? null);
};

/** Whether a card of `parentId` (its goal; undefined: none) passes the goal filter `goal`. */
export const matchesGoal = (parentId: string | undefined, goal: string | null): boolean =>
  goal === null || parentId === goal;

/** Clears both filters (a drag, or a reveal the owner asked for, shows the whole board). */
export const clearBoardFilters = (projectId: string): void => {
  setBoardFilter(projectId, "");
  setGoalFilter(projectId, null);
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
 * How many of a column's cards pass the filter and the goal filter (all of them with neither). Read
 * through `useBoardSelect`, so a rename that makes a card match, or stop matching, counts at once.
 */
export const shownCount = (
  ids: readonly string[],
  title: (id: string) => string | undefined,
  query: string,
  goal: string | null = null,
  parentOf: (id: string) => string | undefined = () => undefined,
): number =>
  query.trim() === "" && goal === null
    ? ids.length
    : ids.filter((id) => title(id) !== undefined && matchesFilter(title(id) ?? "", query) && matchesGoal(parentOf(id), goal)).length;

/** The column header's count: `shown/total` while the filter hides some of its cards. */
export const columnCountText = (shown: number, total: number): string => (shown === total ? `${total}` : `${shown}/${total}`);

/**
 * Bringing a card into view (the "N need approval" button, a newly created card) when the filter
 * may hide it. `show`: it passes the filter. `clear`: the owner asked for it, so the filter goes and
 * the card shows. `skip`: an automatic reveal never clears what the owner typed.
 */
export type RevealPlan = "show" | "clear" | "skip";
export const revealPlan = (title: string, query: string, asked: boolean, goalOk = true): RevealPlan =>
  matchesFilter(title, query) && goalOk ? "show" : asked ? "clear" : "skip";

/** Clears the filters when they hide this card (`parentId`: its goal); true when it did. */
export const unfilterFor = (projectId: string, title: string, parentId?: string): boolean => {
  const goalOk = matchesGoal(parentId, getGoalFilter(projectId));
  if (revealPlan(title, getBoardFilter(projectId), true, goalOk) !== "clear") return false;
  clearBoardFilters(projectId);
  return true;
};

/** Whether this card passes the board's filter (its title) and the goal filter (its goal). */
export const useCardMatches = (projectId: string, title: string, parentId?: string): boolean => {
  const sub = useCallback((cb: Listener) => listen(filterListeners, projectId, cb), [projectId]);
  return useSyncExternalStore(
    sub,
    () => matchesFilter(title, filters.get(projectId) ?? "") && matchesGoal(parentId, goalFilters.get(projectId) ?? null),
  );
};

/**
 * The toolbar's "New card": opens this column's inline form (a counter, so each press counts).
 * Goals 2: the goal drawer's "Add card to this goal" asks the same, with the goal to pre-fill.
 */
type NewCardColumn = "backlog" | "todo";
const newCardRequests = new Map<string, number>();
const newCardGoals = new Map<string, string>();
const newCardListeners = new Map<string, Set<Listener>>();
const requestKey = (projectId: string, column: NewCardColumn): string => `${projectId}\u0000${column}`;

export const requestNewCard = (projectId: string, column: NewCardColumn, goalId?: string): void => {
  const key = requestKey(projectId, column);
  newCardRequests.set(key, (newCardRequests.get(key) ?? 0) + 1);
  if (goalId === undefined) newCardGoals.delete(key);
  else newCardGoals.set(key, goalId);
  notify(newCardListeners, key);
};

/** The goal the last request asked the form to pre-fill (undefined: none). */
export const newCardRequestGoal = (projectId: string, column: NewCardColumn): string | undefined =>
  newCardGoals.get(requestKey(projectId, column));

export const useNewCardRequest = (projectId: string, column: NewCardColumn): number => {
  const key = requestKey(projectId, column);
  const sub = useCallback((cb: Listener) => listen(newCardListeners, key, cb), [key]);
  return useSyncExternalStore(sub, () => newCardRequests.get(key) ?? 0);
};

/** Goals 2: the toolbar's "New goal": opens the goals strip's inline form (a counter, like New card). */
const newGoalRequests = new Map<string, number>();
const newGoalListeners = new Map<string, Set<Listener>>();

export const requestNewGoal = (projectId: string): void => {
  newGoalRequests.set(projectId, (newGoalRequests.get(projectId) ?? 0) + 1);
  notify(newGoalListeners, projectId);
};

export const useNewGoalRequest = (projectId: string): number => {
  const sub = useCallback((cb: Listener) => listen(newGoalListeners, projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => newGoalRequests.get(projectId) ?? 0);
};

/*
 * Goals 2: the board's view, per project: `flat` (the columns, as always) or `goals` (a swimlane
 * per goal, and "No goal"). Kept in `localStorage` as `{ [projectId]: "goals" }`; flat is the
 * default and is not stored. Every storage access is guarded: a blocked store keeps the choice for
 * this session only.
 */
export type BoardView = "flat" | "goals";
export const BOARD_VIEW_KEY = "aftermath.board.view";

const readViews = (): Map<string, BoardView> => {
  try {
    const raw = window.localStorage.getItem(BOARD_VIEW_KEY);
    if (raw === null) return new Map();
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return new Map();
    return new Map(Object.entries(value).filter((e): e is [string, BoardView] => e[1] === "goals"));
  } catch {
    return new Map();
  }
};

let views: Map<string, BoardView> | null = null;
const viewListeners = new Map<string, Set<Listener>>();
const viewsNow = (): Map<string, BoardView> => (views ??= readViews());

export const getBoardView = (projectId: string): BoardView => viewsNow().get(projectId) ?? "flat";

export const setBoardView = (projectId: string, view: BoardView): void => {
  const all = viewsNow();
  if (getBoardView(projectId) === view) return;
  if (view === "flat") all.delete(projectId);
  else all.set(projectId, view);
  try {
    window.localStorage.setItem(BOARD_VIEW_KEY, JSON.stringify(Object.fromEntries(all)));
  } catch {
    // A blocked or full store: the choice holds for this session.
  }
  notify(viewListeners, projectId);
};

export const useBoardView = (projectId: string): BoardView => {
  const sub = useCallback((cb: Listener) => listen(viewListeners, projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => getBoardView(projectId));
};

/** Tests: forget the views read from storage, so the next read takes it again. */
export const resetBoardViewsForTest = (): void => {
  views = null;
};

/** Goals 2: the swimlanes the owner collapsed, per project (this session only). */
const collapsedLanes = new Map<string, ReadonlySet<string>>();
const laneListeners = new Map<string, Set<Listener>>();
const NO_LANES: ReadonlySet<string> = new Set();

export const toggleLane = (projectId: string, laneId: string): void => {
  const next = new Set(collapsedLanes.get(projectId) ?? NO_LANES);
  if (next.has(laneId)) next.delete(laneId);
  else next.add(laneId);
  collapsedLanes.set(projectId, next);
  notify(laneListeners, projectId);
};

export const useCollapsedLanes = (projectId: string): ReadonlySet<string> => {
  const sub = useCallback((cb: Listener) => listen(laneListeners, projectId, cb), [projectId]);
  return useSyncExternalStore(sub, () => collapsedLanes.get(projectId) ?? NO_LANES);
};
