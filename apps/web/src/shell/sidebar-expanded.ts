import { useSyncExternalStore } from "react";

/*
 * Which sidebar parents the owner opened or closed by hand, kept in `localStorage` as a JSON
 * object `{ [parentId]: boolean }`. A parent without a choice follows `defaultExpanded`. Every
 * storage access is guarded: a blocked or full store keeps the choices for this session only.
 */

export const KEY_EXPANDED = "aftermath.sidebar.expanded";

const readStored = (): string | null => {
  try {
    return window.localStorage.getItem(KEY_EXPANDED);
  } catch {
    return null;
  }
};

const writeStored = (value: string): void => {
  try {
    window.localStorage.setItem(KEY_EXPANDED, value);
  } catch {
    // A blocked or full store: the choice holds for this session.
  }
};

const parse = (raw: string | null): Readonly<Record<string, boolean>> => {
  if (raw === null) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(value)) if (typeof v === "boolean") out[k] = v;
    return out;
  } catch {
    return {};
  }
};

let choices: Readonly<Record<string, boolean>> = parse(readStored());
const listeners = new Set<() => void>();

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The owner's choice for `parentId`, or undefined when none was made. */
export const useExpandedChoice = (parentId: string): boolean | undefined =>
  useSyncExternalStore(
    subscribe,
    () => choices[parentId],
    () => undefined,
  );

/** Every choice made, for a tree that needs all its parents' state at once (keyboard order). */
export const useExpandedChoices = (): Readonly<Record<string, boolean>> =>
  useSyncExternalStore(
    subscribe,
    () => choices,
    () => choices,
  );

const commit = (next: Readonly<Record<string, boolean>>): void => {
  choices = next;
  writeStored(JSON.stringify(choices));
  for (const listener of listeners) listener();
};

export const setExpandedChoice = (parentId: string, open: boolean): void => {
  if (choices[parentId] === open) return;
  commit({ ...choices, [parentId]: open });
};

/**
 * Drops the choices of parents that are not in `threadIds` (the workspace's every thread): a
 * deleted chat's choice would otherwise stay in storage for good. Writes only when one is dropped.
 */
export const pruneExpandedChoices = (threadIds: ReadonlySet<string>): void => {
  const entries = Object.entries(choices);
  if (entries.length === 0) return;
  const kept = entries.filter(([id]) => threadIds.has(id));
  if (kept.length === entries.length) return;
  commit(Object.fromEntries(kept));
};
