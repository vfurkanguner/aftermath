import { useSyncExternalStore } from "react";

/*
 * The sidebar panel's Projects accordions (Sidebar.dc.html, owner 2026-12-15): which projects the
 * owner opened or closed by hand, kept in `localStorage` as `{ [projectId]: boolean }`. A project
 * without a choice is open when it is the panel's current project (the active chat's, else the
 * first), closed otherwise. The rail no longer picks a project: nothing filters the panel by one,
 * and "Reveal in sidebar" opens the project's accordion instead.
 */

export const KEY_PROJECT_ACCORDIONS = "aftermath.sidebar.projects";

const read = (): Readonly<Record<string, boolean>> => {
  try {
    const raw = window.localStorage.getItem(KEY_PROJECT_ACCORDIONS);
    if (raw === null) return {};
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(value)) if (typeof v === "boolean") out[k] = v;
    return out;
  } catch {
    return {};
  }
};

let choices: Readonly<Record<string, boolean>> = read();
const listeners = new Set<() => void>();

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** Every choice made, by project id. */
export const useProjectAccordions = (): Readonly<Record<string, boolean>> =>
  useSyncExternalStore(
    subscribe,
    () => choices,
    () => choices,
  );

/** The choices outside React. */
export const getProjectAccordions = (): Readonly<Record<string, boolean>> => choices;

export const setProjectAccordion = (projectId: string, open: boolean): void => {
  if (choices[projectId] === open) return;
  choices = { ...choices, [projectId]: open };
  try {
    window.localStorage.setItem(KEY_PROJECT_ACCORDIONS, JSON.stringify(choices));
  } catch {
    // A blocked or full store: the choice holds for this session.
  }
  for (const l of listeners) l();
};

/** Opens a project's accordion (Reveal in sidebar on a project or one of its chats). */
export const openProjectAccordion = (projectId: string): void => setProjectAccordion(projectId, true);

/** Whether `projectId`'s accordion is open: the owner's choice, else open for the current project. */
export const accordionOpen = (
  choicesNow: Readonly<Record<string, boolean>>,
  projectId: string,
  currentProjectId: string | undefined,
): boolean => choicesNow[projectId] ?? projectId === currentProjectId;
