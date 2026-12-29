import {
  DIFF_FOCUS_REFRESH_MS,
  DIFF_MAX_FILES,
  DIFF_TOTAL_MAX_BYTES,
  DIFF_REFRESH_COALESCE_MS,
  type DiffBaseChoice,
  type DiffFailed,
  type DiffFile,
  type DiffResult,
  type DiffSummary,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { call, onConnected } from "./connection";

/*
 * The working-tree diff of a thread's checkout. Invalidation is by workdir key: every ROOT thread
 * of a project shares the project's checkout (key `root`), so a root thread going idle refetches
 * every root-thread summary and open review of that project; a card thread has its own worktree
 * (key = its thread id), so it refetches only its own summary and review. Entries are ref-counted like `useThread`: the last unmount disposes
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

/** Patch batches a thread may have in flight at once. */
const PATCH_BATCHES_MAX = 2;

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
  readonly workdir: string;
  view: DiffSummaryView;
  readonly listeners: Set<() => void>;
  stopConnected: (() => void) | null;
  /** The sequence number of the latest read started. */
  started: number;
  /** The sequence number of the read whose outcome is shown: an older reply is dropped. */
  published: number;
}

const summaries = new Map<string, SummaryEntry>();

/** The workdir key of every thread that works in its project's root checkout. */
const ROOT_WORKDIR = "root";
const KEY_SEPARATOR = "\u0000";
/** The checkout a thread works in: its own worktree, or the project's root. */
const workdirOf = (threadId: string, worktree: boolean): string => (worktree ? threadId : ROOT_WORKDIR);
const invalidationKey = (projectId: string, workdir: string): string => `${projectId}${KEY_SEPARATOR}${workdir}`;

/** Open reviews: each refetches when its project is invalidated. */
interface DiffWatcher {
  readonly projectId: string;
  readonly workdir: string;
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
  const refreshing = entry.started > seq || pending.has(invalidationKey(entry.projectId, entry.workdir));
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

const flushWorkdir = (projectId: string, workdir: string): void => {
  pending.delete(invalidationKey(projectId, workdir));
  for (const entry of summaries.values()) {
    if (entry.projectId === projectId && entry.workdir === workdir) void readSummary(entry);
  }
  for (const w of watchers) if (w.projectId === projectId && w.workdir === workdir) w.refetch();
};

/**
 * Refetches every mounted summary and open review of one checkout, coalescing calls within
 * `DIFF_REFRESH_COALESCE_MS` into one read. `worktreeThreadId` null: the project's root checkout
 * (every root thread of the project); a thread id: that card thread's own worktree only.
 */
export const invalidateWorkdir = (projectId: string, worktreeThreadId: string | null): void => {
  const workdir = worktreeThreadId ?? ROOT_WORKDIR;
  // The numbers shown are about to be re-read: mark them until the read answers.
  for (const entry of summaries.values()) {
    if (entry.projectId !== projectId || entry.workdir !== workdir) continue;
    if (entry.view.refreshing || entry.view.summary === null) continue;
    entry.view = { ...entry.view, refreshing: true };
    for (const l of entry.listeners) l();
  }
  const key = invalidationKey(projectId, workdir);
  const timer = pending.get(key);
  if (timer !== undefined) clearTimeout(timer);
  pending.set(
    key,
    setTimeout(() => flushWorkdir(projectId, workdir), DIFF_REFRESH_COALESCE_MS),
  );
};

/** Every (project, checkout) pair something mounted shows. */
const mountedWorkdirs = (): Map<string, { projectId: string; worktreeThreadId: string | null }> => {
  const found = new Map<string, { projectId: string; worktreeThreadId: string | null }>();
  const add = (projectId: string, workdir: string): void => {
    found.set(invalidationKey(projectId, workdir), {
      projectId,
      worktreeThreadId: workdir === ROOT_WORKDIR ? null : workdir,
    });
  };
  for (const e of summaries.values()) add(e.projectId, e.workdir);
  for (const w of watchers) add(w.projectId, w.workdir);
  return found;
};

let lastFocusRefresh = Number.NEGATIVE_INFINITY;
const onFocus = (): void => {
  const now = performance.now();
  if (now - lastFocusRefresh < DIFF_FOCUS_REFRESH_MS) return;
  lastFocusRefresh = now;
  for (const { projectId, worktreeThreadId } of mountedWorkdirs().values()) {
    invalidateWorkdir(projectId, worktreeThreadId);
  }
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

const subscribeSummary = (
  threadId: string,
  projectId: string,
  workdir: string,
  cb: () => void,
): (() => void) => {
  let entry = summaries.get(threadId);
  if (entry === undefined) {
    entry = {
      threadId,
      projectId,
      workdir,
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
 * of its checkout. `projectId` is the thread's (a thread never changes project); `worktree` is
 * true for a card thread, whose checkout is its own.
 */
export const useDiffSummary = (threadId: string, projectId: string, worktree = false): DiffSummaryView => {
  const workdir = workdirOf(threadId, worktree);
  const sub = useCallback(
    (cb: () => void) => subscribeSummary(threadId, projectId, workdir, cb),
    [threadId, projectId, workdir],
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
  /** Files whose patch batch failed, with why; shown in place, never as a stale listing. */
  readonly failures: ReadonlyMap<string, DiffError>;
  /** Asks a failed file's patch again. */
  readonly retry: (path: string) => void;
  /** Patch bytes held now, and the most held at once (counts only). */
  readonly patchBytes: number;
  readonly patchBytesPeak: number;
}

/**
 * Loaded patches the client keeps at most: the server's total cap. Past it, the least recently
 * wanted patches of files away from the viewport are dropped (they load again when near).
 */
export const CLIENT_PATCH_MAX_BYTES = DIFF_TOTAL_MAX_BYTES;

/** UTF-8 byte length without allocating. */
export const utf8Bytes = (s: string): number => {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4;
      i += 1;
    } else n += 3;
  }
  return n;
};

/** A listed file's patch moved out of the listing: the listing keeps only what to list. */
const unloaded = (f: DiffFile): DiffFile => ({ ...f, patch: null, omitted: "not-requested" });

type OkDiff = Extract<DiffResult, { state: "ok" }>;

/**
 * The thread's diff while `enabled`, visible files first: each listing read lists every file
 * but asks patches only for the files currently wanted; patches for files that come near later
 * are fetched in batches. Read when enabled (so a re-shown pane refreshes), on every reconnect
 * and on every invalidation of its project. A failure keeps the last result (`error` set marks
 * it stale). Nothing runs while disabled.
 */
export const useDiff = (
  threadId: string,
  projectId: string,
  enabled: boolean,
  worktree = false,
  /** `head`: only what is not committed yet (the side panel's Changes tab). */
  base: DiffBaseChoice = "default",
  /** One repository of a thread that changed several; absent: the project's own. */
  repo?: string,
): DiffState => {
  const [listing, setListing] = useState<DiffResult | null>(null);
  const [patches, setPatches] = useState<ReadonlyMap<string, DiffFile>>(() => new Map());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<DiffError | null>(null);
  const [failures, setFailures] = useState<ReadonlyMap<string, DiffError>>(() => new Map());
  const [bytes, setBytes] = useState({ now: 0, peak: 0 });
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
    /** Patch batches awaiting an answer: capped, so a fast scroll cannot run many git pipelines. */
    batches: 0,
    /** Loaded patch bytes by path, least recently wanted first. */
    lru: new Map<string, number>(),
    bytes: 0,
    peak: 0,
    failed: new Map<string, DiffError>() as ReadonlyMap<string, DiffError>,
    flushQueued: false,
    alive: false,
    /** The base the held listing and patches were read against. */
    base,
    flush: (): void => undefined,
  });

  useEffect(() => {
    if (!enabled) return;
    const st = ref.current;
    st.alive = true;
    const baseArg = { ...(base === "head" ? { base } : {}), ...(repo === undefined ? {} : { repo }) };
    if (st.base !== base) {
      // Another base is another listing: nothing of the old one is shown as this one's.
      st.base = base;
      // A read of the old base still in flight is older than anything shown from now on.
      st.published = st.started;
      st.listing = null;
      st.patches = new Map();
      st.since = new Map();
      st.lru = new Map();
      st.bytes = 0;
      st.failed = new Map();
      setListing(null);
      setPatches(st.patches);
      setFailures(st.failed);
      setError(null);
    }
    /** Publishes `next`, first dropping patches past the byte budget (never a wanted one). */
    const publishPatches = (next: Map<string, DiffFile>): void => {
      const lru = new Map<string, number>();
      let total = 0;
      for (const [path, size] of st.lru) {
        if (next.has(path)) {
          lru.set(path, size);
          total += size;
        }
      }
      for (const [path, f] of next) {
        if (lru.has(path)) continue;
        const size = f.patch === null ? 0 : utf8Bytes(f.patch);
        lru.set(path, size);
        total += size;
      }
      for (const [path, size] of lru) {
        if (total <= CLIENT_PATCH_MAX_BYTES) break;
        if (st.wanted.has(path)) continue;
        lru.delete(path);
        next.delete(path);
        st.since.delete(path);
        total -= size;
      }
      st.lru = lru;
      st.bytes = total;
      st.peak = Math.max(st.peak, total);
      st.patches = next;
      setPatches(next);
      setBytes({ now: total, peak: st.peak });
    };
    const publishFailed = (next: ReadonlyMap<string, DiffError>): void => {
      st.failed = next;
      setFailures(next);
    };

    const flush = (): void => {
      st.flushQueued = false;
      const list = st.listing;
      if (!st.alive || list === null || list.state !== "ok") return;
      // Over the cap: the wanted wait for a running batch to land, which flushes again. Only
      // paths still wanted then (near the viewport) are asked; files scrolled away are skipped.
      if (st.batches >= PATCH_BATCHES_MAX) return;
      const listed = new Map(list.files.map((f) => [f.path, f]));
      const batch = [...st.wanted]
        .filter(
          (p) =>
            !st.inflight.has(p) &&
            !st.patches.has(p) &&
            !st.failed.has(p) &&
            listed.get(p)?.omitted === "not-requested",
        )
        .slice(0, DIFF_MAX_FILES);
      if (batch.length === 0) return;
      for (const p of batch) st.inflight.add(p);
      st.batches += 1;
      const since = st.started;
      void call((c) => c.GetDiff({ threadId, paths: batch, ...baseArg })).then((r) => {
        for (const p of batch) st.inflight.delete(p);
        st.batches -= 1;
        // A batch of another base (the owner switched meanwhile) is not this listing's.
        if (!st.alive || st.base !== base) return;
        // Whatever waited behind the cap goes now.
        if (st.wanted.size > 0) queueFlush();
        if (since < st.published) {
          // A listing read that began after this request is shown now: ask again against it.
          queueFlush();
          return;
        }
        if (!r.ok) {
          // These files failed, not the listing: each shows its reason and a retry.
          const reason = diffErrorOf(r.error);
          const failed = new Map(st.failed);
          for (const p of batch) failed.set(p, reason);
          publishFailed(failed);
          return;
        }
        if (r.value.state !== "ok") {
          // The tree changed under the listing (missing, no-git): these files have no patch to
          // wait for, so each shows a failure with a retry, never "loading".
          const failed = new Map(st.failed);
          for (const p of batch) failed.set(p, "unavailable");
          publishFailed(failed);
          return;
        }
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
      const r = await call((c) => c.GetDiff({ threadId, paths: asked, ...baseArg }));
      if (!st.alive || mine <= st.published || st.base !== base) return;
      st.published = mine;
      if (mine === st.started) setLoading(false);
      if (!r.ok) {
        setError(diffErrorOf(r.error));
        return;
      }
      const askedSet = new Set(asked);
      const next = new Map<string, DiffFile>();
      const since = new Map<string, number>();
      // Patches live in the byte-capped map only, never in the kept listing.
      let listed = r.value;
      if (r.value.state === "ok") {
        listed = {
          ...r.value,
          files: r.value.files.map((f) => (askedSet.has(f.path) && f.omitted === undefined ? unloaded(f) : f)),
        };
        for (const f of r.value.files) {
          if (askedSet.has(f.path)) {
            if (f.omitted !== undefined) continue;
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
      st.listing = listed;
      setListing(listed);
      setError(null);
      st.since = since;
      publishFailed(new Map());
      publishPatches(next);
      // Files that came near while this read ran.
      queueFlush();
    };
    const watcher: DiffWatcher = { projectId, workdir: workdirOf(threadId, worktree), refetch: () => void read() };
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
  }, [threadId, projectId, enabled, worktree, base, repo]);

  const want = useCallback((path: string, wanted: boolean) => {
    const st = ref.current;
    if (wanted) {
      st.wanted.add(path);
      // Most recently wanted last: evicted last.
      const size = st.lru.get(path);
      if (size !== undefined) {
        st.lru.delete(path);
        st.lru.set(path, size);
      }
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

  const retry = useCallback((path: string) => {
    const st = ref.current;
    if (!st.failed.has(path)) return;
    const next = new Map(st.failed);
    next.delete(path);
    st.failed = next;
    setFailures(next);
    st.flush();
  }, []);

  const refresh = useCallback(
    () => invalidateWorkdir(projectId, worktree ? threadId : null),
    [projectId, threadId, worktree],
  );
  return {
    result,
    loading: loading || (enabled && listing === null && error === null),
    error,
    refresh,
    want,
    failures,
    retry,
    patchBytes: bytes.now,
    patchBytesPeak: bytes.peak,
  };
};
