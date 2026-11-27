import type { ProjectHead } from "@aftermath/contracts";
import { Effect } from "effect";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { call, onConnected } from "./connection";

/*
 * One cache entry per project, shared by every panel of that project. The entry reads the
 * head on every (re)connect while anyone watches it; a failed read keeps the last value.
 */

interface Entry {
  value: ProjectHead | null;
  readonly listeners: Set<() => void>;
  stopConnected: (() => void) | null;
}

const entries = new Map<string, Entry>();

const entryFor = (projectId: string): Entry => {
  let entry = entries.get(projectId);
  if (entry === undefined) {
    entry = { value: null, listeners: new Set(), stopConnected: null };
    entries.set(projectId, entry);
  }
  return entry;
};

const publish = (entry: Entry, value: ProjectHead): void => {
  entry.value = value;
  for (const l of entry.listeners) l();
};

const refresh = async (projectId: string): Promise<void> => {
  const r = await call((c) => c.GetProjectHead({ projectId }));
  if (r.ok) publish(entryFor(projectId), r.value);
};

const subscribe = (projectId: string, cb: () => void): (() => void) => {
  const entry = entryFor(projectId);
  entry.listeners.add(cb);
  entry.stopConnected ??= onConnected((client) =>
    client
      .GetProjectHead({ projectId })
      .pipe(Effect.tap((value) => Effect.sync(() => publish(entry, value)))),
  );
  return () => {
    entry.listeners.delete(cb);
    if (entry.listeners.size === 0) {
      entry.stopConnected?.();
      entry.stopConnected = null;
    }
  };
};

/** The project's git head: on mount, whenever `refreshKey` changes, and on every reconnect. */
export const useProjectHead = (projectId: string, refreshKey: unknown): ProjectHead | null => {
  // Stable per project, so a re-render never drops and re-registers the reconnect listener.
  const sub = useCallback((cb: () => void) => subscribe(projectId, cb), [projectId]);
  const value = useSyncExternalStore(sub, () => entryFor(projectId).value);
  useEffect(() => {
    void refresh(projectId);
  }, [projectId, refreshKey]);
  return value;
};
