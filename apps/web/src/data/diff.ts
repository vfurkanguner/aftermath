import {
  DIFF_FOCUS_REFRESH_MS,
  DIFF_REFRESH_COALESCE_MS,
  type DiffFailed,
  type DiffResult,
  type DiffSummary,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { call, onConnected } from "./connection";

/*
 * The working-tree diff of a thread's checkout. Every thread of a project shares one checkout
 * today, so an invalidation is per project: it refetches every mounted summary and every open
 * review of that project. Entries are ref-counted like `useThread`: the last unmount disposes
 * the reconnect registration, and the window `focus` listener lives only while something is
 * mounted. A failed read keeps the last value and marks it stale, so an old number is never
 * shown as current. Nothing here logs a path or patch text.
 */

/** Why a diff could not be read: the server's `DiffFailed` reason, or the transport's. */
export type DiffError = DiffFailed["reason"] | "disconnected" | "unavailable";

export interface DiffSummaryView {
  readonly summary: DiffSummary | null;
  /** The last read failed: `summary` is an older value, not the tree as it is now. */
  readonly stale: boolean;
  readonly error: DiffError | null;
}

const EMPTY_VIEW: DiffSummaryView = { summary: null, stale: false, error: null };

const tagOf = (value: unknown): string | null =>
  typeof value === "object" && value !== null && "_tag" in value
    ? String((value as { _tag: unknown })._tag)
    : null;

/** A failed call's reason. `NotFound`, `DbError` and defects are all `unavailable`. */
export const diffErrorOf = (error: unknown): DiffError => {
  const tag = tagOf(error);
  if (tag === "Disconnected") return "disconnected";
  if (tag === "DiffFailed") return (error as DiffFailed).reason;
  return "unavailable";
};

// ---------------------------------------------------------------------------------------------
// Summary entries: one per thread, shared by every header that shows it.

interface SummaryEntry {
  readonly threadId: string;
  readonly projectId: string;
  view: DiffSummaryView;
  readonly listeners: Set<() => void>;
  stopConnected: (() => void) | null;
  /** The sequence number of the latest read started. */
  started: number;
  /** The sequence number of the read whose outcome is shown: an older reply is dropped. */
  published: number;
}

const summaries = new Map<string, SummaryEntry>();

/** Open reviews: each refetches when its project is invalidated. */
interface DiffWatcher {
  readonly projectId: string;
  readonly refetch: () => void;
}
const watchers = new Set<DiffWatcher>();

const readSummary = async (entry: SummaryEntry): Promise<void> => {
  entry.started += 1;
  const seq = entry.started;
  const r = await call((c) => c.GetDiffSummary({ threadId: entry.threadId }));
  if (seq <= entry.published) return;
  entry.published = seq;
  entry.view = r.ok
    ? { summary: r.value, stale: false, error: null }
    : { summary: entry.view.summary, stale: entry.view.summary !== null, error: diffErrorOf(r.error) };
  for (const l of entry.listeners) l();
};

// ---------------------------------------------------------------------------------------------
// Invalidation: coalesced per project, and on window focus.

const pending = new Map<string, ReturnType<typeof setTimeout>>();

const flushProject = (projectId: string): void => {
  pending.delete(projectId);
  for (const entry of summaries.values()) {
    if (entry.projectId === projectId) void readSummary(entry);
  }
  for (const w of watchers) if (w.projectId === projectId) w.refetch();
};

/**
 * Refetches every mounted summary and open review of `projectId`, coalescing calls within
 * `DIFF_REFRESH_COALESCE_MS` into one read.
 */
export const invalidateProject = (projectId: string): void => {
  const timer = pending.get(projectId);
  if (timer !== undefined) clearTimeout(timer);
  pending.set(
    projectId,
    setTimeout(() => flushProject(projectId), DIFF_REFRESH_COALESCE_MS),
  );
};

const mountedProjects = (): Set<string> => {
  const ids = new Set<string>();
  for (const e of summaries.values()) ids.add(e.projectId);
  for (const w of watchers) ids.add(w.projectId);
  return ids;
};

let lastFocusRefresh = Number.NEGATIVE_INFINITY;
const onFocus = (): void => {
  const now = performance.now();
  if (now - lastFocusRefresh < DIFF_FOCUS_REFRESH_MS) return;
  lastFocusRefresh = now;
  for (const id of mountedProjects()) invalidateProject(id);
};
let focusListening = false;

/** Adds the focus listener while anything is mounted, removes it (and pending timers) after. */
const syncFocusListener = (): void => {
  const want = summaries.size > 0 || watchers.size > 0;
  if (want && !focusListening) {
    window.addEventListener("focus", onFocus);
    focusListening = true;
  } else if (!want && focusListening) {
    window.removeEventListener("focus", onFocus);
    focusListening = false;
    for (const timer of pending.values()) clearTimeout(timer);
    pending.clear();
  }
};

/** Diagnostics, counts only: summary entries, open reviews, focus listener present. */
export const diffDiagnostics = (): { summaries: number; reviews: number; focusListener: boolean } => ({
  summaries: summaries.size,
  reviews: watchers.size,
  focusListener: focusListening,
});

// ---------------------------------------------------------------------------------------------
// Hooks.

const subscribeSummary = (threadId: string, projectId: string, cb: () => void): (() => void) => {
  let entry = summaries.get(threadId);
  if (entry === undefined) {
    entry = {
      threadId,
      projectId,
      view: EMPTY_VIEW,
      listeners: new Set(),
      stopConnected: null,
      started: 0,
      published: 0,
    };
    summaries.set(threadId, entry);
    syncFocusListener();
  }
  const e = entry;
  e.listeners.add(cb);
  // Runs at once when connected (the first read), and again on every reconnect. The read
  // never fails the listener: a failing one would be retried by the connection every 2 s.
  e.stopConnected ??= onConnected(() => Effect.promise(() => readSummary(e)));
  return () => {
    e.listeners.delete(cb);
    if (e.listeners.size === 0) {
      e.stopConnected?.();
      e.stopConnected = null;
      if (summaries.get(threadId) === e) summaries.delete(threadId);
      syncFocusListener();
    }
  };
};

/**
 * The thread's diff summary: read on first use, on every reconnect and on every invalidation
 * of its project. `projectId` is the thread's (a thread never changes project).
 */
export const useDiffSummary = (threadId: string, projectId: string): DiffSummaryView => {
  const sub = useCallback(
    (cb: () => void) => subscribeSummary(threadId, projectId, cb),
    [threadId, projectId],
  );
  return useSyncExternalStore(sub, () => summaries.get(threadId)?.view ?? EMPTY_VIEW);
};

export interface DiffState {
  readonly result: DiffResult | null;
  readonly loading: boolean;
  readonly error: DiffError | null;
  /** Refetches this project's summaries and reviews (coalesced). */
  readonly refresh: () => void;
}

/**
 * The thread's full diff while `enabled`: read when enabled, on every reconnect and on every
 * invalidation of its project. A failure keeps the last result (`error` set marks it stale).
 */
export const useDiff = (threadId: string, projectId: string, enabled: boolean): DiffState => {
  const [result, setResult] = useState<DiffResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<DiffError | null>(null);
  const seq = useRef({ started: 0, published: 0 });

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const counter = seq.current;
    const read = async (): Promise<void> => {
      counter.started += 1;
      const mine = counter.started;
      setLoading(true);
      const r = await call((c) => c.GetDiff({ threadId }));
      if (!alive || mine <= counter.published) return;
      counter.published = mine;
      if (mine === counter.started) setLoading(false);
      if (r.ok) {
        setResult(r.value);
        setError(null);
      } else {
        setError(diffErrorOf(r.error));
      }
    };
    const watcher: DiffWatcher = { projectId, refetch: () => void read() };
    watchers.add(watcher);
    syncFocusListener();
    const stop = onConnected(() => Effect.promise(read));
    return () => {
      alive = false;
      stop();
      watchers.delete(watcher);
      syncFocusListener();
    };
  }, [threadId, projectId, enabled]);

  const refresh = useCallback(() => invalidateProject(projectId), [projectId]);
  return { result, loading: loading || (enabled && result === null && error === null), error, refresh };
};
