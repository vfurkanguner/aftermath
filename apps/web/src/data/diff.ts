import {
  DIFF_FOCUS_REFRESH_MS,
  DIFF_MAX_FILES,
  DIFF_REFRESH_COALESCE_MS,
  type DiffFailed,
  type DiffFile,
  type DiffResult,
  type DiffSummary,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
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
  /** A refresh was asked for (a turn ended, focus, manual) and its read has not answered yet. */
  readonly refreshing: boolean;
}

const EMPTY_VIEW: DiffSummaryView = { summary: null, stale: false, error: null, refreshing: false };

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
  // Still refreshing when a newer read runs, or one is coalescing.
  const refreshing = entry.started > seq || pending.has(entry.projectId);
  entry.view = r.ok
    ? { summary: r.value, stale: false, error: null, refreshing }
    : {
        summary: entry.view.summary,
        stale: entry.view.summary !== null,
        error: diffErrorOf(r.error),
        refreshing,
      };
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
  // The numbers shown are about to be re-read: mark them until the read answers.
  for (const entry of summaries.values()) {
    if (entry.projectId !== projectId || entry.view.refreshing || entry.view.summary === null) continue;
    entry.view = { ...entry.view, refreshing: true };
    for (const l of entry.listeners) l();
  }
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
  /** The listing, with every patch loaded so far merged in. */
  readonly result: DiffResult | null;
  readonly loading: boolean;
  readonly error: DiffError | null;
  /** Refetches this project's summaries and reviews (coalesced). */
  readonly refresh: () => void;
  /**
   * Marks a file as wanted (its diff is near the viewport) or not. A wanted file whose patch was
   * not requested yet is fetched in the next batch; every listing read re-requests the wanted.
   */
  readonly want: (path: string, wanted: boolean) => void;
}

type OkDiff = Extract<DiffResult, { state: "ok" }>;

/**
 * The thread's diff while `enabled`, visible files first: each listing read lists every file
 * but asks patches only for the files currently wanted; patches for files that come near later
 * are fetched in batches. Read when enabled (so a re-shown pane refreshes), on every reconnect
 * and on every invalidation of its project. A failure keeps the last result (`error` set marks
 * it stale). Nothing runs while disabled.
 */
export const useDiff = (threadId: string, projectId: string, enabled: boolean): DiffState => {
  const [listing, setListing] = useState<DiffResult | null>(null);
  const [patches, setPatches] = useState<ReadonlyMap<string, DiffFile>>(() => new Map());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<DiffError | null>(null);
  const ref = useRef({
    started: 0,
    published: 0,
    listing: null as DiffResult | null,
    patches: new Map<string, DiffFile>() as ReadonlyMap<string, DiffFile>,
    /**
     * Per loaded patch, the latest listing read started when its request began. A patch whose
     * request began before the published listing's read is older than that listing: dropped.
     */
    since: new Map<string, number>(),
    wanted: new Set<string>(),
    inflight: new Set<string>(),
    flushQueued: false,
    alive: false,
    flush: (): void => undefined,
  });

  useEffect(() => {
    if (!enabled) return;
    const st = ref.current;
    st.alive = true;
    const publishPatches = (next: ReadonlyMap<string, DiffFile>): void => {
      st.patches = next;
      setPatches(next);
    };

    const flush = (): void => {
      st.flushQueued = false;
      const list = st.listing;
      if (!st.alive || list === null || list.state !== "ok") return;
      const listed = new Map(list.files.map((f) => [f.path, f]));
      const batch = [...st.wanted]
        .filter(
          (p) =>
            !st.inflight.has(p) &&
            !st.patches.has(p) &&
            listed.get(p)?.omitted === "not-requested",
        )
        .slice(0, DIFF_MAX_FILES);
      if (batch.length === 0) return;
      for (const p of batch) st.inflight.add(p);
      const since = st.started;
      void call((c) => c.GetDiff({ threadId, paths: batch })).then((r) => {
        for (const p of batch) st.inflight.delete(p);
        if (!st.alive) return;
        if (since < st.published) {
          // A listing read that began after this request is shown now: ask again against it.
          queueFlush();
          return;
        }
        if (!r.ok) {
          setError(diffErrorOf(r.error));
          return;
        }
        if (r.value.state !== "ok") return;
        const asked = new Set(batch);
        const next = new Map(st.patches);
        for (const f of r.value.files) {
          if (!asked.has(f.path)) continue;
          next.set(f.path, f);
          st.since.set(f.path, since);
        }
        publishPatches(next);
      });
    };
    const queueFlush = (): void => {
      if (st.flushQueued) return;
      st.flushQueued = true;
      // One batch for every file that came near in the same frame.
      queueMicrotask(flush);
    };
    st.flush = queueFlush;

    const read = async (): Promise<void> => {
      st.started += 1;
      const mine = st.started;
      const asked = [...st.wanted].slice(0, DIFF_MAX_FILES);
      setLoading(true);
      const r = await call((c) => c.GetDiff({ threadId, paths: asked }));
      if (!st.alive || mine <= st.published) return;
      st.published = mine;
      if (mine === st.started) setLoading(false);
      if (!r.ok) {
        setError(diffErrorOf(r.error));
        return;
      }
      st.listing = r.value;
      setListing(r.value);
      setError(null);
      const askedSet = new Set(asked);
      const next = new Map<string, DiffFile>();
      const since = new Map<string, number>();
      if (r.value.state === "ok") {
        for (const f of r.value.files) {
          if (askedSet.has(f.path)) {
            next.set(f.path, f);
            since.set(f.path, mine);
            continue;
          }
          // A patch fetched after this read began is at least as new as this listing.
          const loaded = st.patches.get(f.path);
          const at = st.since.get(f.path);
          if (loaded !== undefined && at !== undefined && at >= mine && f.omitted === "not-requested") {
            next.set(f.path, loaded);
            since.set(f.path, at);
          }
        }
      }
      st.since = since;
      publishPatches(next);
      // Files that came near while this read ran.
      queueFlush();
    };
    const watcher: DiffWatcher = { projectId, refetch: () => void read() };
    watchers.add(watcher);
    syncFocusListener();
    const stop = onConnected(() => Effect.promise(read));
    return () => {
      st.alive = false;
      st.flush = () => undefined;
      st.inflight.clear();
      stop();
      watchers.delete(watcher);
      syncFocusListener();
    };
  }, [threadId, projectId, enabled]);

  const want = useCallback((path: string, wanted: boolean) => {
    const st = ref.current;
    if (wanted) {
      st.wanted.add(path);
      st.flush();
    } else {
      st.wanted.delete(path);
    }
  }, []);

  const result = useMemo((): DiffResult | null => {
    if (listing === null || listing.state !== "ok") return listing;
    let changed = false;
    const files = listing.files.map((f) => {
      if (f.omitted !== "not-requested") return f;
      const loaded = patches.get(f.path);
      if (loaded === undefined) return f;
      changed = true;
      return loaded;
    });
    return changed ? ({ ...listing, files } satisfies OkDiff) : listing;
  }, [listing, patches]);

  const refresh = useCallback(() => invalidateProject(projectId), [projectId]);
  return {
    result,
    loading: loading || (enabled && listing === null && error === null),
    error,
    refresh,
    want,
  };
};
