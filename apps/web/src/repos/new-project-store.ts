import type { FoundRepo } from "@aftermath/contracts";
import { useSyncExternalStore } from "react";

/*
 * The two ways to make a project of several repositories: a folder that holds some, and folders
 * picked one by one. Answers with the project's id, null when the owner left.
 */

export type NewProjectAsk =
  | { readonly kind: "found"; readonly path: string; readonly repos: ReadonlyArray<FoundRepo> }
  | { readonly kind: "folders" };

interface Pending {
  readonly ask: NewProjectAsk;
  readonly resolve: (projectId: string | null) => void;
}
let pending: Pending | null = null;
const listeners = new Set<() => void>();
const set = (next: Pending | null): void => {
  pending = next;
  for (const l of listeners) l();
};
const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const askNewProject = (ask: NewProjectAsk): Promise<string | null> =>
  new Promise((resolve) => {
    pending?.resolve(null);
    set({ ask, resolve });
  });

export const answerNewProject = (projectId: string | null): void => {
  const now = pending;
  set(null);
  now?.resolve(projectId);
};

export const useNewProjectAsk = (): NewProjectAsk | null => useSyncExternalStore(subscribe, () => pending?.ask ?? null);

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

/** "Last change 2 years ago", for a repository nobody touched in a year; null for one in use. */
export const lastChange = (changedAt: number, now: number): string | null => {
  const years = Math.floor((now - changedAt) / YEAR_MS);
  return years < 1 ? null : `Last change ${years === 1 ? "a year" : `${years} years`} ago`;
};

/** The ones in use; the newest alone when none is. */
export const pickedAtFirst = (repos: ReadonlyArray<FoundRepo>, now: number, max: number): ReadonlyArray<string> => {
  const used = repos.filter((r) => lastChange(r.changedAt, now) === null);
  return (used.length === 0 ? repos.slice(0, 1) : used.slice(0, max)).map((r) => r.path);
};
