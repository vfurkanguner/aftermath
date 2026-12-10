import type { ScmTarget } from "@aftermath/contracts";

/*
 * "Open in Source Control" (the side panel's Changes tab, 2026-12-10): a request for a project's
 * Source Control panel to show one checkout and select one file. Held here until that panel's body
 * takes it (it may not be mounted yet: its chunk loads on first open), then dropped.
 */

export interface ScmReveal {
  readonly target: ScmTarget;
  readonly path: string;
}

const pending = new Map<string, ScmReveal>();
const listeners = new Set<(projectId: string) => void>();

/** Asks the project's Source Control panel to show `target` with `path` selected. */
export const requestScmReveal = (projectId: string, reveal: ScmReveal): void => {
  pending.set(projectId, reveal);
  for (const l of listeners) l(projectId);
};

/** The project's pending request, removed from the queue. */
export const takeScmReveal = (projectId: string): ScmReveal | null => {
  const r = pending.get(projectId) ?? null;
  pending.delete(projectId);
  return r;
};

/** Called with a project id whenever a request for it arrives. */
export const onScmReveal = (listener: (projectId: string) => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
