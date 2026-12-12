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
}

export const PERSONAL_WORKSPACE: RailWorkspace = { id: "personal", name: "Personal", organization: false };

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

/** A project tile's mark: up to two letters of its name ("aftermath-web" → "AW", "posely" → "PO"). */
export const projectMonogram = (name: string): string => {
  const words = name
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return (words[0]![0]! + words[1]![0]!).toUpperCase();
};
