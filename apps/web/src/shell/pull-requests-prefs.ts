import { useCallback, useSyncExternalStore } from "react";
import { DEFAULT_PR_VIEW, isDefaultPrView, parsePrView, type PrView } from "./pull-requests-view";

/*
 * Pull requests' Filter and Sort, per project (design sync 2026-12-14): kept in `localStorage` as
 * `{ [projectId or "all"]: PrView }`; the default view is not stored. Every storage access is
 * guarded: a blocked store keeps the choice for this session only.
 */

export const PR_VIEW_KEY = "aftermath.pullRequests.view";

type Listener = () => void;

const readAll = (): Map<string, PrView> => {
  try {
    const raw = window.localStorage.getItem(PR_VIEW_KEY);
    if (raw === null) return new Map();
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return new Map();
    return new Map(Object.entries(value).map(([scope, v]) => [scope, parsePrView(v)]));
  } catch {
    return new Map();
  }
};

let views: Map<string, PrView> | null = null;
const listeners = new Set<Listener>();
const viewsNow = (): Map<string, PrView> => (views ??= readAll());

export const getPrView = (scope: string): PrView => viewsNow().get(scope) ?? DEFAULT_PR_VIEW;

export const setPrView = (scope: string, view: PrView): void => {
  const all = viewsNow();
  if (isDefaultPrView(view)) all.delete(scope);
  else all.set(scope, view);
  try {
    window.localStorage.setItem(PR_VIEW_KEY, JSON.stringify(Object.fromEntries(all)));
  } catch {
    // A blocked or full store: the choice holds for this session.
  }
  for (const cb of listeners) cb();
};

/** The view of `scope` (a project id, or "all"), and a setter that keeps it. */
export const usePrView = (scope: string): readonly [PrView, (next: PrView) => void] => {
  const sub = useCallback((cb: Listener) => {
    listeners.add(cb);
    return () => listeners.delete(cb);
  }, []);
  const view = useSyncExternalStore(sub, () => getPrView(scope));
  const set = useCallback((next: PrView) => setPrView(scope, next), [scope]);
  return [view, set] as const;
};

/** Tests: forget the views read from storage, so the next read takes it again. */
export const resetPrViewsForTest = (): void => {
  views = null;
};
