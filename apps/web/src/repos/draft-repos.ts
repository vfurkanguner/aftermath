import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useProject } from "@/data/store";
import { useProjectRepos } from "./repos-store";

/*
 * Which of a project's repositories a new thread may change: all of them, less those the owner took
 * out in a composer. Kept per project, for the next thread too.
 */

const KEY = "aftermath.new-thread-repos.";
const listeners = new Set<() => void>();
const held = new Map<string, string>();

const leftOut = (projectId: string): string => {
  const known = held.get(projectId);
  if (known !== undefined) return known;
  let stored = "";
  try {
    stored = localStorage.getItem(KEY + projectId) ?? "";
  } catch {
    // This window remembers it.
  }
  held.set(projectId, stored);
  return stored;
};
const setLeftOut = (projectId: string, ids: ReadonlyArray<string>): void => {
  const next = ids.join(",");
  held.set(projectId, next);
  try {
    if (next === "") localStorage.removeItem(KEY + projectId);
    else localStorage.setItem(KEY + projectId, next);
  } catch {
    // This window remembers it.
  }
  for (const l of listeners) l();
};
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export interface DraftRepo {
  readonly id: string;
  readonly name: string;
  readonly branch: string | null;
  readonly picked: boolean;
  /** The project's own folder is always in. */
  readonly own: boolean;
  /** Its folder is gone. */
  readonly missing: boolean;
}

/** The pure part. */
export const draftRepos = (
  projectId: string,
  repos: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  read: ReadonlyArray<{ readonly id: string; readonly branch: string | null; readonly missing: boolean }>,
  out: ReadonlyArray<string>,
): ReadonlyArray<DraftRepo> =>
  repos.map((r) => {
    const own = r.id === projectId;
    const now = read.find((x) => x.id === r.id);
    const missing = now?.missing === true;
    return { id: r.id, name: r.name, branch: now?.branch ?? null, own, missing, picked: own || (!missing && !out.includes(r.id)) };
  });

export interface DraftRepos {
  /** Empty for a project with one repository. */
  readonly repos: ReadonlyArray<DraftRepo>;
  /** The others a new thread may change. */
  readonly others: ReadonlyArray<string>;
  readonly toggle: (id: string) => void;
}

const NONE: ReadonlyArray<DraftRepo> = [];

/** `enabled`: the thread starts here; elsewhere it works in the project's own folder alone. */
export function useDraftRepos(projectId: string | null, enabled: boolean): DraftRepos {
  const listed = useProject(enabled ? projectId : null)?.repos;
  const several = listed !== undefined && listed.length > 1;
  const { value } = useProjectRepos(projectId, several);
  const out = useSyncExternalStore(subscribe, () => (projectId === null ? "" : leftOut(projectId)));
  const repos = useMemo(() => (projectId === null || !several ? NONE : draftRepos(projectId, listed, value?.repos ?? [], out.split(","))), [projectId, several, listed, value, out]);
  const others = useMemo(() => repos.filter((r) => r.picked && !r.own).map((r) => r.id), [repos]);
  const toggle = useCallback(
    (id: string) => {
      if (projectId === null || id === projectId) return;
      const ids = leftOut(projectId).split(",").filter(Boolean);
      setLeftOut(projectId, ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);
    },
    [projectId],
  );
  return { repos, others, toggle };
}
