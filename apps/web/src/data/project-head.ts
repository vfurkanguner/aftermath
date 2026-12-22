import type { ProjectHead } from "@aftermath/contracts";
import { Effect } from "effect";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { call, onConnected } from "./connection";

/*
 * One cache entry per checkout (the project's root, or one card thread's worktree), shared by
 * every mounted panel of it. The entry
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

/** The cache key: the project plus its root checkout or one card thread's worktree. */
const keyOf = (projectId: string, worktreeThreadId: string | null): string =>
  `${projectId}:${worktreeThreadId ?? "root"}`;

const headRequest = (projectId: string, worktreeThreadId: string | null) =>
  worktreeThreadId === null ? { projectId } : { projectId, threadId: worktreeThreadId };

const entryFor = (key: string): Entry => {
  let entry = entries.get(key);
  if (entry === undefined) {
    entry = {
      value: null,
      listeners: new Set(),
      stopConnected: null,
      started: 0,
      published: 0,
      inflight: 0,
    };
    entries.set(key, entry);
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

const refresh = async (projectId: string, worktreeThreadId: string | null): Promise<void> => {
  // Never re-creates an entry its last subscriber already dropped (an effect after unsubscribe).
  const entry = entries.get(keyOf(projectId, worktreeThreadId));
  if (entry === undefined) return;
  const publish = beginRead(entry);
  const r = await call((c) => c.GetProjectHead(headRequest(projectId, worktreeThreadId)));
  entry.inflight -= 1;
  if (r.ok) publish(r.value);
};

const subscribe = (projectId: string, worktreeThreadId: string | null, cb: () => void): (() => void) => {
  const key = keyOf(projectId, worktreeThreadId);
  const entry = entryFor(key);
  entry.listeners.add(cb);
  entry.stopConnected ??= onConnected((client) =>
    Effect.suspend(() => {
      const publish = beginRead(entry);
      return client.GetProjectHead(headRequest(projectId, worktreeThreadId)).pipe(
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
      if (entries.get(key) === entry) entries.delete(key);
    }
  };
};

/**
 * The last head read for the project's root checkout, without subscribing or reading (phase 10
 * T12's ⌘K command): `null` while no mounted panel of the project's root holds one.
 */
export const peekProjectHead = (projectId: string): ProjectHead | null =>
  entries.get(keyOf(projectId, null))?.value ?? null;

/** Diagnostics: project heads held (an entry lives while a header shows it). */
export const projectHeadDiagnostics = (): number => entries.size;

/**
 * The git head of the project's root (`worktreeThreadId` null) or of a card thread's worktree:
 * on mount, whenever `refreshKey` changes, and on every reconnect.
 */
export const useProjectHead = (
  projectId: string | null,
  worktreeThreadId: string | null,
  refreshKey: unknown,
): ProjectHead | null => {
  const key = projectId === null ? "" : keyOf(projectId, worktreeThreadId);
  // Stable per checkout, so a re-render never drops and re-registers the reconnect listener.
  const sub = useCallback(
    (cb: () => void) => (projectId === null ? () => {} : subscribe(projectId, worktreeThreadId, cb)),
    [projectId, worktreeThreadId],
  );
  const value = useSyncExternalStore(sub, () => (projectId === null ? null : (entries.get(key)?.value ?? null)));
  const mounted = useRef(false);
  useEffect(() => {
    if (projectId === null) return;
    const first = !mounted.current;
    mounted.current = true;
    // On mount, a read already running (the reconnect listener's, or another panel's) is it.
    if (first && (entries.get(key)?.inflight ?? 0) > 0) return;
    void refresh(projectId, worktreeThreadId);
  }, [projectId, worktreeThreadId, key, refreshKey]);
  return value;
};
