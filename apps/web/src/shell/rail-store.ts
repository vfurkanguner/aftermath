import { useCallback, useSyncExternalStore } from "react";

/*
 * Sidebar rail v2 (docs/superpowers/specs/2026-12-13-ui-v2-board-cards.md, Goal 1): what the rail
 * picked. "All" (`null`) shows every project in the sidebar panel; a project tile narrows the panel
 * to that project. Kept across restarts; a project that is gone reads as "All".
 *
 * The workspace tile and which boards a workspace holds: workspace-store.ts.
 */

const RAIL_PROJECT_KEY = "aftermath.rail.project";
/** The dock's active chat when the pick was made (or last within it): see `followActiveChat`. */
const RAIL_PICKED_WITH_KEY = "aftermath.rail.pickedWith";

const read = (key: string): string | null => {
  try {
    const raw = localStorage.getItem(key);
    return raw === null || raw === "" ? null : raw;
  } catch {
    return null;
  }
};

const write = (key: string, value: string | null): void => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage full or unavailable: the value still holds for this session.
  }
};

let selected: string | null = read(RAIL_PROJECT_KEY);
let pickedWith: string | null = read(RAIL_PICKED_WITH_KEY);
/** The dock's active chat, as `followActiveChat` last heard it. */
let activeChat: string | null = null;
const listeners = new Set<() => void>();

const setPickedWith = (threadId: string | null): void => {
  if (threadId === pickedWith) return;
  pickedWith = threadId;
  write(RAIL_PICKED_WITH_KEY, threadId);
};

/** Picks a project (`null`: All). */
export const selectRailProject = (projectId: string | null): void => {
  if (projectId === selected) return;
  selected = projectId;
  write(RAIL_PROJECT_KEY, projectId);
  setPickedWith(activeChat);
  for (const l of listeners) l();
};

/**
 * A chat in `projectId` was opened or revealed: when the rail has another project picked, the
 * pick moves to that project, so the panel shows the chat (All stays All).
 */
export const revealRailProject = (projectId: string): void => {
  if (selected !== null && selected !== projectId) selectRailProject(projectId);
};

/**
 * The dock's active chat is now `threadId`, in `projectId` (`undefined`: no chat, or its project
 * is not loaded yet). A chat in another project than the pick moves the pick there, so its row
 * shows; but not the chat the pick was made beside: the dock restores it at launch, and a pick
 * of another project kept across a restart holds.
 */
export const followActiveChat = (threadId: string | null, projectId: string | undefined): void => {
  activeChat = threadId;
  if (projectId === undefined) return;
  if (selected === null || selected === projectId) setPickedWith(threadId);
  else if (threadId !== pickedWith) selectRailProject(projectId);
};

/** The picked project id as stored, outside React. */
export const getRailProject = (): string | null => selected;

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
