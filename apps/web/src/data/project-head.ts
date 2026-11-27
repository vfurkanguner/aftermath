import type { ProjectHead } from "@aftermath/contracts";
import { Effect } from "effect";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { call, onConnected } from "./connection";

/*
 * One cache entry per project, shared by every mounted panel of that project. The entry
 * reads the head on every (re)connect while anyone watches it; a failed read keeps the last
 * value. An entry nobody watches is dropped, so a removed project leaves nothing behind.
 */

interface Entry {
  value: ProjectHead | null;
  readonly listeners: Set<() => void>;
  stopConnected: (() => void) | null;
  /** The sequence number of the latest read started. */
  started: number;
  /** The sequence number of the read whose value is shown: an older reply is stale. */
  published: number;
  /** Reads still running. */
  inflight: number;
}

const entries = new Map<string, Entry>();

const entryFor = (projectId: string): Entry => {
  let entry = entries.get(projectId);
  if (entry === undefined) {
    entry = {
      value: null,
      listeners: new Set(),
      stopConnected: null,
      started: 0,
      published: 0,
      inflight: 0,
    };
    entries.set(projectId, entry);
  }
  return entry;
};

/** Starts a read; the returned function publishes its reply unless a newer read already did. */
const beginRead = (entry: Entry): ((value: ProjectHead) => void) => {
  entry.started += 1;
  entry.inflight += 1;
  const seq = entry.started;
  return (value) => {
    if (seq <= entry.published) return;
    entry.published = seq;
    entry.value = value;
    for (const l of entry.listeners) l();
  };
};

const refresh = async (projectId: string): Promise<void> => {
  // Never re-creates an entry its last subscriber already dropped (an effect after unsubscribe).
  const entry = entries.get(projectId);
  if (entry === undefined) return;
  const publish = beginRead(entry);
  const r = await call((c) => c.GetProjectHead({ projectId }));
  entry.inflight -= 1;
  if (r.ok) publish(r.value);
};

const subscribe = (projectId: string, cb: () => void): (() => void) => {
  const entry = entryFor(projectId);
  entry.listeners.add(cb);
  entry.stopConnected ??= onConnected((client) =>
    Effect.suspend(() => {
      const publish = beginRead(entry);
      return client.GetProjectHead({ projectId }).pipe(
        Effect.tap((value) => Effect.sync(() => publish(value))),
        Effect.ensuring(Effect.sync(() => (entry.inflight -= 1))),
      );
    }),
  );
  return () => {
    entry.listeners.delete(cb);
    if (entry.listeners.size === 0) {
      entry.stopConnected?.();
      entry.stopConnected = null;
      if (entries.get(projectId) === entry) entries.delete(projectId);
    }
  };
};

/** Diagnostics: project heads held (an entry lives while a header shows it). */
export const projectHeadDiagnostics = (): number => entries.size;

/** The project's git head: on mount, whenever `refreshKey` changes, and on every reconnect. */
export const useProjectHead = (projectId: string, refreshKey: unknown): ProjectHead | null => {
  // Stable per project, so a re-render never drops and re-registers the reconnect listener.
  const sub = useCallback((cb: () => void) => subscribe(projectId, cb), [projectId]);
  const value = useSyncExternalStore(sub, () => entries.get(projectId)?.value ?? null);
  const mounted = useRef(false);
  useEffect(() => {
    const first = !mounted.current;
    mounted.current = true;
    // On mount, a read already running (the reconnect listener's, or another panel's) is it.
    if (first && (entries.get(projectId)?.inflight ?? 0) > 0) return;
    void refresh(projectId);
  }, [projectId, refreshKey]);
  return value;
};
