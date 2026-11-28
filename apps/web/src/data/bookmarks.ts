import { type Bookmark, BookmarkFailed } from "@aftermath/contracts";
import { useCallback, useSyncExternalStore } from "react";
import { pushNoticeToast } from "@/board/toast-store";

/*
 * Turn bookmarks in the renderer (phase 10, spec §11.7). One `Set` of bookmarked turn ids per
 * thread, loaded once when a rail first shows that thread; rails read it through
 * `useSyncExternalStore`. A toggle is optimistic: the tick flips at once, and the call is sent
 * after any earlier call for the same turn has answered, so the last toggle is the last write. A
 * reply that is not the turn's latest is dropped; a failed latest call puts back the last state
 * the server confirmed and shows a toast.
 */

type Result<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly error: unknown };

interface Transport {
  list(threadId: string | null): Promise<Result<ReadonlyArray<Bookmark>>>;
  set(threadId: string, turnId: string, on: boolean): Promise<Result<{ readonly on: boolean }>>;
}

/** Copy of the failure toast (fixed text, never server text). */
const SAVE_FAILED_TOAST = "Couldn't save the bookmark";

const NOT_WIRED: Result<never> = { ok: false, error: new BookmarkFailed({ reason: "db" }) };

/**
 * Until the bookmark RPCs are served (T11 commit B wires this to the RPC client), every call fails
 * with `BookmarkFailed{ reason: "db" }`: never a silent success.
 */
const transport: Transport = {
  list: () => Promise.resolve(NOT_WIRED),
  set: () => Promise.resolve(NOT_WIRED),
};

const EMPTY: ReadonlySet<string> = new Set();

interface ThreadMarks {
  marks: ReadonlySet<string>;
  load: "idle" | "loading" | "done";
  readonly listeners: Set<() => void>;
}

interface TurnSync {
  readonly threadId: string;
  readonly turnId: string;
  /** Sequence number of the latest toggle. */
  seq: number;
  /** The state the server last confirmed (or the state before the first toggle). */
  confirmed: boolean;
  /** Calls for this turn, chained so they reach the server in toggle order. */
  chain: Promise<void>;
}

const threads = new Map<string, ThreadMarks>();
const turns = new Map<string, TurnSync>();

const turnKey = (threadId: string, turnId: string): string => `${threadId}\n${turnId}`;

const entryOf = (threadId: string): ThreadMarks => {
  let entry = threads.get(threadId);
  if (entry === undefined) {
    entry = { marks: EMPTY, load: "idle", listeners: new Set() };
    threads.set(threadId, entry);
  }
  return entry;
};

const notify = (entry: ThreadMarks): void => {
  for (const listener of entry.listeners) listener();
};

const write = (threadId: string, turnId: string, on: boolean): void => {
  const entry = entryOf(threadId);
  if (entry.marks.has(turnId) === on) return;
  const next = new Set(entry.marks);
  if (on) next.add(turnId);
  else next.delete(turnId);
  entry.marks = next;
  notify(entry);
};

const load = (threadId: string): void => {
  const entry = entryOf(threadId);
  if (entry.load !== "idle") return;
  entry.load = "loading";
  void transport.list(threadId).then((result) => {
    if (!result.ok) {
      // Retried by the next rail that shows this thread.
      entry.load = "idle";
      return;
    }
    entry.load = "done";
    const next = new Set<string>();
    for (const bookmark of result.value) if (bookmark.threadId === threadId) next.add(bookmark.turnId);
    // A toggle still in flight wins over the listed state.
    for (const sync of turns.values()) {
      if (sync.threadId !== threadId) continue;
      sync.confirmed = next.has(sync.turnId);
      if (entry.marks.has(sync.turnId)) next.add(sync.turnId);
      else next.delete(sync.turnId);
    }
    entry.marks = next;
    notify(entry);
  });
};

/** The bookmarked turn ids of `threadId`; loads them on first use. The set is stable until it changes. */
export const useThreadBookmarks = (threadId: string): ReadonlySet<string> => {
  const subscribe = useCallback(
    (listener: () => void) => {
      const entry = entryOf(threadId);
      entry.listeners.add(listener);
      load(threadId);
      return () => {
        entry.listeners.delete(listener);
      };
    },
    [threadId],
  );
  const read = useCallback(() => threads.get(threadId)?.marks ?? EMPTY, [threadId]);
  return useSyncExternalStore(subscribe, read);
};

/** Flips the bookmark of a turn at once, then saves it; a failed save is rolled back with a toast. */
export const toggleBookmark = (threadId: string, turnId: string): void => {
  const key = turnKey(threadId, turnId);
  const before = entryOf(threadId).marks.has(turnId);
  let sync = turns.get(key);
  if (sync === undefined) {
    sync = { threadId, turnId, seq: 0, confirmed: before, chain: Promise.resolve() };
    turns.set(key, sync);
  }
  const on = !before;
  sync.seq += 1;
  const seq = sync.seq;
  const state = sync;
  write(threadId, turnId, on);
  state.chain = state.chain.then(() =>
    transport.set(threadId, turnId, on).then((result) => {
      if (result.ok) state.confirmed = result.value.on;
      if (seq !== state.seq) return;
      // The latest toggle answered: nothing is in flight for this turn any more.
      turns.delete(key);
      if (result.ok) {
        write(threadId, turnId, result.value.on);
        return;
      }
      write(threadId, turnId, state.confirmed);
      pushNoticeToast(SAVE_FAILED_TOAST);
    }),
  );
};

/** Every bookmark, newest first; empty when the list cannot be read. */
export const listBookmarks = async (): Promise<ReadonlyArray<Bookmark>> => {
  const result = await transport.list(null);
  return result.ok ? result.value : [];
};
