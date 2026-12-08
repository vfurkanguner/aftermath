import type { ProjectGitStatus } from "@aftermath/contracts";
import { Effect } from "effect";
import { useCallback, useSyncExternalStore } from "react";
import { call, onConnected } from "./connection";

/*
 * UI 2 (2026-12-08): the project checkout's git status for the sidebar's git line (branch, ↑↓,
 * dirty). One entry per project, shared by every reader; read on mount, on every (re)connect, on
 * window focus and every `POLL_MS` while anything shows it, and after a Source Control action
 * (`refreshProjectGit`). Local reads only (`GetProjectGitStatus` never fetches). A failed read keeps
 * the last value; an entry nobody reads is dropped.
 */

const POLL_MS = 30_000;

interface Entry {
  value: ProjectGitStatus | null;
  readonly listeners: Set<() => void>;
  stop: (() => void) | null;
  /** The sequence number of the latest read started / published (an older reply is stale). */
  started: number;
  published: number;
}

const entries = new Map<string, Entry>();

const beginRead = (entry: Entry): ((value: ProjectGitStatus) => void) => {
  entry.started += 1;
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

const subscribe = (projectId: string, cb: () => void): (() => void) => {
  let entry = entries.get(projectId);
  if (entry === undefined) {
    entry = { value: null, listeners: new Set(), stop: null, started: 0, published: 0 };
    entries.set(projectId, entry);
  }
  const e = entry;
  e.listeners.add(cb);
  if (e.stop === null) {
    const stopConnected = onConnected((client) =>
      Effect.suspend(() => {
        const publish = beginRead(e);
        return client.GetProjectGitStatus({ projectId }).pipe(Effect.tap((value) => Effect.sync(() => publish(value))));
      }),
    );
    const id = setInterval(() => void refreshProjectGit(projectId), POLL_MS);
    const onFocus = () => void refreshProjectGit(projectId);
    window.addEventListener("focus", onFocus);
    e.stop = () => {
      stopConnected();
      clearInterval(id);
      window.removeEventListener("focus", onFocus);
    };
  }
  return () => {
    e.listeners.delete(cb);
    if (e.listeners.size === 0) {
      e.stop?.();
      e.stop = null;
      if (entries.get(projectId) === e) entries.delete(projectId);
    }
  };
};

/** The project checkout's git status, or null until the first read answers. */
export const useProjectGit = (projectId: string): ProjectGitStatus | null => {
  const sub = useCallback((cb: () => void) => subscribe(projectId, cb), [projectId]);
  // The reconnect listener reads at once when the connection is already open.
  return useSyncExternalStore(sub, () => entries.get(projectId)?.value ?? null);
};
