import { useCallback, useSyncExternalStore } from "react";

/*
 * Sidebar rail v2 (docs/superpowers/specs/2026-12-13-ui-v2-board-cards.md, Goal 1): what the rail
 * picked. "All" (`null`) shows every project in the sidebar panel; a project tile narrows the panel
 * to that project. Kept across restarts; a project that is gone reads as "All".
 *
 * The workspace: only Personal exists until organizations land (Goal 5, "Workspaces: Personal and
 * organizations"); the tile and its menu already read from this list so that card only adds rows.
 */

const RAIL_PROJECT_KEY = "aftermath.rail.project";

export interface RailWorkspace {
  readonly id: string;
  readonly name: string;
  /** An organization's workspace (shared boards, members); Personal is not one. */
  readonly organization: boolean;
  /** The menu row's second line ("Only you · local boards", "5 members · 2 shared boards"). */
  readonly detail: string;
}

export const PERSONAL_WORKSPACE: RailWorkspace = {
  id: "personal",
  name: "Personal",
  organization: false,
  detail: "Only you · local boards",
};

/** The workspaces the tile's menu lists, the current one first. */
export const railWorkspaces = (): readonly RailWorkspace[] => [PERSONAL_WORKSPACE];

const readProject = (): string | null => {
  try {
    const raw = localStorage.getItem(RAIL_PROJECT_KEY);
    return raw === null || raw === "" ? null : raw;
  } catch {
    return null;
  }
};

let selected: string | null = readProject();
const listeners = new Set<() => void>();

/** Picks a project (`null`: All). */
export const selectRailProject = (projectId: string | null): void => {
  if (projectId === selected) return;
  selected = projectId;
  try {
    if (projectId === null) localStorage.removeItem(RAIL_PROJECT_KEY);
    else localStorage.setItem(RAIL_PROJECT_KEY, projectId);
  } catch {
    // Storage full or unavailable: the pick still holds for this session.
  }
  for (const l of listeners) l();
};

/** The picked project id as stored (it may name a project that is gone: see `railProjectOf`). */
export const useRailProject = (): string | null =>
  useSyncExternalStore(
    useCallback((l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    }, []),
    () => selected,
  );

/** The pick among `projectIds`: a stored id that no longer names a project is "All". */
export const railProjectOf = (stored: string | null, projectIds: readonly string[]): string | null =>
  stored !== null && projectIds.includes(stored) ? stored : null;

/** The projects the sidebar panel shows for the pick: all of them, or the picked one. */
export const visibleProjects = <P extends { readonly project: { readonly id: string } }>(
  projects: readonly P[],
  stored: string | null,
): readonly P[] => {
  const pick = railProjectOf(
    stored,
    projects.map((p) => p.project.id),
  );
  return pick === null ? projects : projects.filter((p) => p.project.id === pick);
};

const wordsOf = (name: string): string[] => name.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 0);

/**
 * Each project tile's mark (design: `Sidebar.dc.html`): one lowercase letter, the first of its
 * name. When an earlier tile already shows that letter, the first letter of a later word that is
 * still free ("aftermath", "aftermath-web" → "a", "w"); else the first letter anyway.
 */
export const projectMonograms = (names: readonly string[]): string[] => {
  const used = new Set<string>();
  return names.map((name) => {
    const letters = wordsOf(name).map((w) => w[0]!.toLowerCase());
    const mark = letters.find((l) => !used.has(l)) ?? letters[0] ?? "?";
    used.add(mark);
    return mark;
  });
};
