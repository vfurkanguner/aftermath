import type { ProjectGitStatus } from "@aftermath/contracts";
import { Effect } from "effect";
import { useCallback, useSyncExternalStore } from "react";
import { call, onConnected } from "./connection";

/*
 * UI 2 (2026-12-08): the project checkout's git status for the sidebar's git line (branch, ↑↓,
 * dirty). One entry per project, shared by every reader; read on mount, on every (re)connect and
 * after a Source Control action (`refreshProjectGit`). Then one timer and one focus listener for
 * all of them: an open (unfolded) project is read every `POLL_MS` and on window focus, a folded
 * one every `IDLE_POLL_MS` only (each read is a `git status` on the server). Local reads only
 * (`GetProjectGitStatus` never fetches). A failed read keeps the last value; an entry nobody reads
 * is dropped.
 */

const POLL_MS = 30_000;
const IDLE_POLL_MS = 300_000;

interface Entry {
  value: ProjectGitStatus | null;
  readonly listeners: Set<() => void>;
  /** Readers that show an open project: read at the fast pace and on focus. */
  active: number;
  /** When the last read started (ms). */
  readAt: number;
  stop: (() => void) | null;
  /** The sequence number of the latest read started / published (an older reply is stale). */
  started: number;
  published: number;
}

const entries = new Map<string, Entry>();

const beginRead = (entry: Entry): ((value: ProjectGitStatus) => void) => {
  entry.started += 1;
  entry.readAt = Date.now();
  const seq = entry.started;
  return (value) => {
    if (seq <= entry.published) return;
    entry.published = seq;
    entry.value = value;
    for (const l of entry.listeners) l();
  };
};

/** Reads the project's status again now (a no-op when nothing shows it). */
export const refreshProjectGit = async (projectId: string): Promise<void> => {
  const entry = entries.get(projectId);
  if (entry === undefined) return;
  const publish = beginRead(entry);
  const r = await call((c) => c.GetProjectGitStatus({ projectId }));
  if (r.ok) publish(r.value);
};

/** The one timer and focus listener, while any entry exists. */
let sharedStop: (() => void) | null = null;
const due = (entry: Entry, now: number): boolean => now - entry.readAt >= (entry.active > 0 ? POLL_MS : IDLE_POLL_MS) - 1_000;
const startShared = (): void => {
  if (sharedStop !== null) return;
  const tick = () => {
    const now = Date.now();
    for (const [projectId, entry] of entries) if (due(entry, now)) void refreshProjectGit(projectId);
  };
  const onFocus = () => {
    for (const [projectId, entry] of entries) if (entry.active > 0) void refreshProjectGit(projectId);
  };
  const id = setInterval(tick, POLL_MS);
  window.addEventListener("focus", onFocus);
  sharedStop = () => {
    clearInterval(id);
    window.removeEventListener("focus", onFocus);
  };
};
const stopSharedWhenIdle = (): void => {
  if (entries.size > 0) return;
  sharedStop?.();
  sharedStop = null;
};

const subscribe = (projectId: string, active: boolean, cb: () => void): (() => void) => {
  let entry = entries.get(projectId);
  if (entry === undefined) {
    entry = { value: null, listeners: new Set(), active: 0, readAt: 0, stop: null, started: 0, published: 0 };
    entries.set(projectId, entry);
  }
  const e = entry;
  e.listeners.add(cb);
  if (active) e.active += 1;
  if (e.stop === null) {
    e.stop = onConnected((client) =>
      Effect.suspend(() => {
        const publish = beginRead(e);
        return client.GetProjectGitStatus({ projectId }).pipe(Effect.tap((value) => Effect.sync(() => publish(value))));
      }),
    );
  }
  startShared();
  return () => {
    e.listeners.delete(cb);
    if (active) e.active -= 1;
    if (e.listeners.size === 0) {
      e.stop?.();
      e.stop = null;
      if (entries.get(projectId) === e) entries.delete(projectId);
      stopSharedWhenIdle();
    }
  };
};

/**
 * The project checkout's git status, or null until the first read answers. `active`: the reader
 * shows an open project (read every 30 s and on focus); a folded one is read every 5 min.
 */
export const useProjectGit = (projectId: string, active = false): ProjectGitStatus | null => {
  const sub = useCallback((cb: () => void) => subscribe(projectId, active, cb), [projectId, active]);
  // The reconnect listener reads at once when the connection is already open.
  return useSyncExternalStore(sub, () => entries.get(projectId)?.value ?? null);
};
