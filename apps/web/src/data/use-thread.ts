import { Effect, Stream } from "effect";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { onConnected } from "./connection";
import { emptyThreadView, foldEvents, type ThreadView } from "./thread-view";

/**
 * Listeners are told about new events once per animation frame; a window that paints no
 * frames is still told after this long, by a timer. The bound holds only where timers are not
 * throttled: E2E windows set `backgroundThrottling: false`, but Chromium aligns the timers of a
 * minimized real window to about 1 s, so there the fallback fires after about 1 s. Nobody sees
 * that window, and `awaitUserMessage`'s budget (seconds) absorbs it.
 */
export const NOTIFY_MAX_DELAY_MS = 100;
/** Folded views nobody uses that are kept for a quick reopen; the least recent go first. */
export const IDLE_VIEWS_MAX = 8;
/** A hidden panel keeps its stream this long, so a quick re-show needs no replay. */
export const STREAM_RELEASE_DELAY_MS = 10_000;

interface Entry {
  readonly threadId: string;
  view: ThreadView;
  /** Mounted users and pending `awaitUserMessage` checks: a retained view is never evicted. */
  retainers: number;
  /** Holders of the server stream: it runs while this is above 0. */
  live: number;
  dispose: (() => void) | null;
  readonly listeners: Set<() => void>;
}

/** Every folded view held: the retained, the streaming and the idle ones. */
const entries = new Map<string, Entry>();
/** Thread ids of entries with neither retainers nor a stream, least recent first (an LRU). */
const idle = new Set<string>();

// Frame-batched notify: one notify per frame for every changed view, or after
// `NOTIFY_MAX_DELAY_MS` when no frame comes; whichever fires first cancels the other.
const dirty = new Set<Entry>();
let frame: number | null = null;
let fallback: ReturnType<typeof setTimeout> | null = null;

const flush = (): void => {
  if (frame !== null) cancelAnimationFrame(frame);
  if (fallback !== null) clearTimeout(fallback);
  frame = null;
  fallback = null;
  const batch = [...dirty];
  dirty.clear();
  for (const entry of batch) for (const listener of [...entry.listeners]) listener();
};

const markDirty = (entry: Entry): void => {
  dirty.add(entry);
  if (frame === null) frame = requestAnimationFrame(flush);
  if (fallback === null) fallback = setTimeout(flush, NOTIFY_MAX_DELAY_MS);
};

const entryFor = (threadId: string): Entry => {
  let entry = entries.get(threadId);
  if (entry === undefined) {
    entry = { threadId, view: emptyThreadView, retainers: 0, live: 0, dispose: null, listeners: new Set() };
    entries.set(threadId, entry);
  }
  return entry;
};

/** An entry nobody retains or streams turns idle; idle ones past `IDLE_VIEWS_MAX` are dropped. */
const settle = (entry: Entry): void => {
  if (entry.retainers > 0 || entry.live > 0) return;
  idle.delete(entry.threadId);
  idle.add(entry.threadId);
  for (const threadId of idle) {
    if (idle.size <= IDLE_VIEWS_MAX) break;
    idle.delete(threadId);
    const evicted = entries.get(threadId);
    entries.delete(threadId);
    if (evicted !== undefined) dirty.delete(evicted);
  }
};

/** Keeps the thread's entry (the same object) and its view until the returned release. */
const retain = (threadId: string): { entry: Entry; release: () => void } => {
  const entry = entryFor(threadId);
  entry.retainers += 1;
  idle.delete(threadId);
  let released = false;
  return {
    entry,
    release: () => {
      if (released) return;
      released = true;
      entry.retainers -= 1;
      settle(entry);
    },
  };
};

/** Streams a retained entry from the server until the returned release. */
const acquire = (entry: Entry): (() => void) => {
  entry.live += 1;
  idle.delete(entry.threadId);
  if (entry.live === 1) {
    // Re-runs on every reconnect and resumes from the last folded seq; one fold per chunk.
    entry.dispose = onConnected((client) =>
      Stream.runForEachArray(
        client.SubscribeThread({ threadId: entry.threadId, afterSeq: entry.view.lastSeq }),
        (events) =>
          Effect.sync(() => {
            const next = foldEvents(entry.view, events);
            if (next === entry.view) return;
            entry.view = next;
            markDirty(entry);
          }),
      ),
    );
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.live -= 1;
    if (entry.live === 0) {
      entry.dispose?.();
      entry.dispose = null;
    }
    settle(entry);
  };
};

interface Lease {
  setLive: (on: boolean) => void;
  close: () => void;
}

/**
 * A component's hold on a thread: retained until `close`, streaming while live. Going
 * not-live releases the stream only after `STREAM_RELEASE_DELAY_MS`; going live again
 * cancels that, or re-acquires at once and resumes from `view.lastSeq`.
 *
 * The re-acquire runs in an effect, after the first render of the shown panel: that render
 * shows the view as it was at release time, so for the tens of ms until the replay lands an
 * approval resolved meanwhile still shows its buttons. A click in that window is harmless:
 * the server answers `ApprovalNotPending`, which `respond` ignores, and the replayed
 * `approval-resolved` then settles the card.
 */
const lease = (threadId: string): Lease => {
  const { entry, release } = retain(threadId);
  let stream: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stop = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    stream?.();
    stream = null;
  };
  return {
    setLive: (on) => {
      if (on) {
        if (timer !== null) clearTimeout(timer);
        timer = null;
        stream ??= acquire(entry);
      } else if (stream !== null && timer === null) {
        timer = setTimeout(stop, STREAM_RELEASE_DELAY_MS);
      }
    },
    close: () => {
      stop();
      release();
    },
  };
};

/**
 * The folded view of a thread, retained while the component is mounted. Its server stream
 * runs while `live`; once `live` turns false it is released after `STREAM_RELEASE_DELAY_MS`.
 */
export function useThread(threadId: string, live = true): ThreadView {
  const held = useRef<Lease | null>(null);
  // Declared before the store subscription, so the entry is retained before it is subscribed.
  useEffect(() => {
    const l = lease(threadId);
    held.current = l;
    return () => {
      held.current = null;
      l.close();
    };
  }, [threadId]);
  useEffect(() => {
    held.current?.setLive(live);
  }, [threadId, live]);
  const subscribe = useCallback(
    (cb: () => void) => {
      const entry = entryFor(threadId);
      entry.listeners.add(cb);
      return () => {
        entry.listeners.delete(cb);
      };
    },
    [threadId],
  );
  // Never creates an entry while rendering: an unknown thread reads as empty.
  return useSyncExternalStore(subscribe, () => entries.get(threadId)?.view ?? emptyThreadView);
}

/**
 * Diagnostics, counts only: folded views held (`entries`), those streaming (`live`), those
 * in use (`retained`) and those kept idle for a reopen (`idle`).
 */
export const threadDiagnostics = (): { entries: number; live: number; retained: number; idle: number } => {
  let live = 0;
  let retained = 0;
  for (const entry of entries.values()) {
    if (entry.live > 0) live += 1;
    if (entry.retainers > 0) retained += 1;
  }
  return { entries: entries.size, live, retained, idle: idle.size };
};

/** How many turns the thread's folded view holds right now (0 when none is held). */
export const turnCount = (threadId: string): number => entries.get(threadId)?.view.turns.length ?? 0;

/**
 * Whether the server received a send whose reply was lost (the socket dropped): resolves
 * true once a turn after the first `turnsBefore` carries exactly `text` as its user
 * message, false after `timeoutMs`. The thread is retained and streamed meanwhile, so its
 * view cannot be evicted and the replay after the reconnect is what answers.
 */
export const awaitUserMessage = (
  threadId: string,
  text: string,
  turnsBefore: number,
  timeoutMs: number,
): Promise<boolean> =>
  new Promise((resolve) => {
    const { entry, release } = retain(threadId);
    const stopStream = acquire(entry);
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (landed: boolean): void => {
      if (done) return;
      done = true;
      if (timer !== null) clearTimeout(timer);
      entry.listeners.delete(check);
      stopStream();
      release();
      resolve(landed);
    };
    const check = (): void => {
      if (entry.view.turns.slice(turnsBefore).some((t) => t.userText === text)) finish(true);
    };
    entry.listeners.add(check);
    timer = setTimeout(() => finish(false), timeoutMs);
    check();
  });
