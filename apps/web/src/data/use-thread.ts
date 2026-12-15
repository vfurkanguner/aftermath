import type { ThreadEvent } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onConnected } from "./connection";
import { emptyThreadView, foldEvents, type ThreadView, type TurnView } from "./thread-view";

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
/**
 * The idle views together never hold more than this many bytes (approximate: UTF-16 text): a
 * count alone lets eight 500-turn threads sit idle at tens of MB (final review I2).
 */
export const IDLE_VIEWS_MAX_BYTES = 4 * 1024 * 1024;
/**
 * Hidden dock tabs keep their view (and their mounted turns) for a quick re-show while together
 * under this many bytes; past it the least recently hidden tab lets go of its view, and showing
 * it again replays it (final review I2).
 */
export const HIDDEN_VIEWS_MAX_BYTES = 8 * 1024 * 1024;
const UTF16_BYTES = 2;
/** A hidden panel keeps its stream this long, so a quick re-show needs no replay. */
export const STREAM_RELEASE_DELAY_MS = 10_000;
/**
 * `ensureTurnLoaded` gives up after this long: the replay has no end marker, so a turn id the
 * thread does not hold (deleted, or a stale search hit) is known only by its absence.
 */
export const ENSURE_TURN_TIMEOUT_MS = 15_000;

interface Entry {
  readonly threadId: string;
  view: ThreadView;
  /** Mounted users and pending `awaitUserMessage` checks: a retained view is never evicted. */
  retainers: number;
  /** Holders of the server stream: it runs while this is above 0. */
  live: number;
  dispose: (() => void) | null;
  /** The thread's listeners (`listenersOf`): the same set for every entry the thread ever gets. */
  readonly listeners: Set<() => void>;
  /**
   * When this window first held the thread's view (ms), kept across evictions (`firstHeld`): an
   * event written before it is history, not news.
   */
  readonly heldSince: number;
}

/**
 * Told of every batch folded into any thread's view, whoever holds it: the events, the view after
 * them and `heldSince` (`Entry`). Side panels' Tasks opens its tab from here, not from a mounted
 * panel, so a hidden chat's catch-up counts too.
 */
export type FoldListener = (
  threadId: string,
  events: ReadonlyArray<ThreadEvent>,
  view: ThreadView,
  heldSince: number,
) => void;
const foldListeners = new Set<FoldListener>();

export const onThreadFold = (listener: FoldListener): (() => void) => {
  foldListeners.add(listener);
  return () => foldListeners.delete(listener);
};

/** Every folded view held: the retained, the streaming and the idle ones. */
const entries = new Map<string, Entry>();
/** Thread ids of entries with neither retainers nor a stream, least recent first (an LRU). */
const idle = new Set<string>();

/**
 * Each thread's store subscribers, kept apart from its entry: an entry can be evicted while a
 * hidden panel stays subscribed (a tab past the hidden and idle budgets), and the entry it gets
 * when shown again must notify that same subscriber, or the replay never reaches the screen.
 * A thread's set lives while it has a subscriber or an entry.
 */
const threadListeners = new Map<string, Set<() => void>>();
const listenersOf = (threadId: string): Set<() => void> => {
  let set = threadListeners.get(threadId);
  if (set === undefined) {
    set = new Set();
    threadListeners.set(threadId, set);
  }
  return set;
};
const forgetListenersIfUnused = (threadId: string): void => {
  if (threadListeners.get(threadId)?.size === 0 && !entries.has(threadId)) threadListeners.delete(threadId);
};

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

/**
 * When each thread's view was first held in this window (ms). Outlives the view itself: an evicted
 * view held again is not new to this window, so what its agent did meanwhile still counts as news.
 * One number per thread ever opened.
 */
const firstHeld = new Map<string, number>();

const entryFor = (threadId: string): Entry => {
  let entry = entries.get(threadId);
  if (entry === undefined) {
    let heldSince = firstHeld.get(threadId);
    if (heldSince === undefined) {
      heldSince = Date.now();
      firstHeld.set(threadId, heldSince);
    }
    entry = {
      threadId,
      view: emptyThreadView,
      retainers: 0,
      live: 0,
      dispose: null,
      listeners: listenersOf(threadId),
      heldSince,
    };
    entries.set(threadId, entry);
  }
  return entry;
};

/** A turn's approximate size, cached on the turn object (an unchanged turn keeps its identity). */
const turnBytes = new WeakMap<TurnView, number>();
const jsonChars = (value: unknown): number => {
  if (value === undefined || value === null) return 0;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
};
const bytesOfTurn = (turn: TurnView): number => {
  const known = turnBytes.get(turn);
  if (known !== undefined) return known;
  let chars = turn.userText.length + (turn.error?.length ?? 0);
  for (const part of turn.parts) {
    if (part.kind === "text" || part.kind === "reasoning" || part.kind === "notice") chars += part.text.length;
    else if (part.kind === "tool") chars += part.name.length + jsonChars(part.input) + (part.output?.length ?? 0);
    else chars += part.toolName.length + jsonChars(part.input) + (part.path?.length ?? 0);
  }
  const bytes = chars * UTF16_BYTES;
  turnBytes.set(turn, bytes);
  return bytes;
};
/** A view's approximate size in bytes: its text, as UTF-16. */
export const viewBytes = (view: ThreadView): number => {
  let bytes = 0;
  for (const turn of view.turns) bytes += bytesOfTurn(turn);
  return bytes;
};

/** Bytes the idle views hold together. */
const idleBytes = (): number => {
  let bytes = 0;
  for (const threadId of idle) {
    const entry = entries.get(threadId);
    if (entry !== undefined) bytes += viewBytes(entry.view);
  }
  return bytes;
};

/**
 * An entry nobody retains or streams turns idle; the least recent idle ones are dropped while
 * there are more than `IDLE_VIEWS_MAX` or they hold more than `IDLE_VIEWS_MAX_BYTES`.
 */
const settle = (entry: Entry): void => {
  if (entry.retainers > 0 || entry.live > 0) return;
  idle.delete(entry.threadId);
  idle.add(entry.threadId);
  let bytes = idleBytes();
  for (const threadId of idle) {
    if (idle.size <= IDLE_VIEWS_MAX && bytes <= IDLE_VIEWS_MAX_BYTES) break;
    idle.delete(threadId);
    const evicted = entries.get(threadId);
    entries.delete(threadId);
    if (evicted !== undefined) {
      bytes -= viewBytes(evicted.view);
      dirty.delete(evicted);
    }
    forgetListenersIfUnused(threadId);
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
            for (const listener of foldListeners) listener(entry.threadId, events, next, entry.heldSince);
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

/** A hidden lease's hold, as the hidden-tab budget sees it. */
interface HiddenHold {
  readonly entry: () => Entry | null;
  /** Lets go of the view: stream and retainer released, the holder told. */
  readonly drop: () => void;
}
/** Leases of hidden panels that still hold their view, least recently hidden first. */
const hidden = new Map<Lease, HiddenHold>();
/** Hidden leases that let go of their view under `HIDDEN_VIEWS_MAX_BYTES`, until shown again. */
let droppedHidden = 0;

const hiddenBytes = (): number => {
  let bytes = 0;
  for (const hold of hidden.values()) {
    const entry = hold.entry();
    if (entry !== null) bytes += viewBytes(entry.view);
  }
  return bytes;
};

/** Past `HIDDEN_VIEWS_MAX_BYTES`, the least recently hidden tabs let go of their views. */
const trimHidden = (): void => {
  let bytes = hiddenBytes();
  for (const [lease, hold] of hidden) {
    if (bytes <= HIDDEN_VIEWS_MAX_BYTES) break;
    const entry = hold.entry();
    bytes -= entry === null ? 0 : viewBytes(entry.view);
    hidden.delete(lease);
    hold.drop();
  }
};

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
const lease = (threadId: string, onDropped: (dropped: boolean) => void): Lease => {
  /** The retained entry, or `null` while dropped (a hidden tab past the hidden budget). */
  let held: { entry: Entry; release: () => void } | null = retain(threadId);
  let stream: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  const stop = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    stream?.();
    stream = null;
  };
  const self: Lease = {
    setLive: (on) => {
      if (closed) return;
      if (on) {
        hidden.delete(self);
        if (timer !== null) clearTimeout(timer);
        timer = null;
        if (held === null) {
          // Shown again after it let go: held anew (the idle cache may still have it), then replayed.
          held = retain(threadId);
          droppedHidden -= 1;
          onDropped(false);
        }
        stream ??= acquire(held.entry);
        return;
      }
      if (held === null) return;
      if (stream !== null && timer === null) {
        timer = setTimeout(() => {
          stop();
          // The view stops growing once its stream is released: the budget is checked again.
          if (hidden.has(self)) trimHidden();
        }, STREAM_RELEASE_DELAY_MS);
      }
      hidden.delete(self);
      hidden.set(self, {
        entry: () => held?.entry ?? null,
        drop: () => {
          if (held === null) return;
          stop();
          const { release } = held;
          held = null;
          droppedHidden += 1;
          release();
          onDropped(true);
        },
      });
      trimHidden();
    },
    close: () => {
      if (closed) return;
      closed = true;
      hidden.delete(self);
      stop();
      if (held === null) droppedHidden -= 1;
      held?.release();
      held = null;
    },
  };
  return self;
};

/**
 * The thread's folded view as it is now, without a hold of its own: for a component that sits
 * beside the panel's turn list (whose `useThread` lease keeps the view and its stream), so a
 * hidden panel's view is held, counted against the hidden-tab budget, and let go once, not once
 * per reader. An unheld thread reads as empty.
 */
export function useThreadSnapshot(threadId: string): ThreadView {
  const subscribe = useCallback(
    (cb: () => void) => {
      const listeners = listenersOf(threadId);
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
        forgetListenersIfUnused(threadId);
      };
    },
    [threadId],
  );
  return useSyncExternalStore(subscribe, () => entries.get(threadId)?.view ?? emptyThreadView);
}

/**
 * The folded view of a thread, retained while the component is mounted. Its server stream
 * runs while `live`; once `live` turns false it is released after `STREAM_RELEASE_DELAY_MS`.
 * A hidden (not live) holder may be told to let go of the view (`dropped`, under
 * `HIDDEN_VIEWS_MAX_BYTES`): it then reads as empty until it is live again, and replays.
 */
export function useThread(threadId: string, live = true): { view: ThreadView; dropped: boolean } {
  const held = useRef<Lease | null>(null);
  const [dropped, setDropped] = useState(false);
  // Declared before the store subscription, so the entry is retained before it is subscribed.
  useEffect(() => {
    const l = lease(threadId, setDropped);
    held.current = l;
    return () => {
      held.current = null;
      l.close();
      setDropped(false);
    };
  }, [threadId]);
  useEffect(() => {
    held.current?.setLive(live);
  }, [threadId, live]);
  // Subscribed to the thread, not to one entry: a dropped tab's entry may be evicted and a new one
  // created when it is shown again (see `threadListeners`).
  const subscribe = useCallback(
    (cb: () => void) => {
      const listeners = listenersOf(threadId);
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
        forgetListenersIfUnused(threadId);
      };
    },
    [threadId],
  );
  // Never creates an entry while rendering: an unknown thread reads as empty.
  const view = useSyncExternalStore(subscribe, () =>
    dropped ? emptyThreadView : (entries.get(threadId)?.view ?? emptyThreadView),
  );
  return { view, dropped };
}

/**
 * Diagnostics, counts and sizes only: folded views held (`entries`), those streaming (`live`),
 * those in use (`retained`) and those kept idle for a reopen (`idle`, `idleBytes`); hidden tabs
 * still holding their view (`hidden`, `hiddenBytes`) and those that let go of it (`hiddenDropped`).
 */
export const threadDiagnostics = (): {
  entries: number;
  live: number;
  retained: number;
  idle: number;
  idleBytes: number;
  hidden: number;
  hiddenBytes: number;
  hiddenDropped: number;
} => {
  let live = 0;
  let retained = 0;
  for (const entry of entries.values()) {
    if (entry.live > 0) live += 1;
    if (entry.retainers > 0) retained += 1;
  }
  return {
    entries: entries.size,
    live,
    retained,
    idle: idle.size,
    idleBytes: idleBytes(),
    hidden: hidden.size,
    hiddenBytes: hiddenBytes(),
    hiddenDropped: droppedHidden,
  };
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

/** Why `ensureTurnLoaded` rejected: the thread's view never held the turn in time. */
export class TurnNotLoaded extends Error {
  override readonly name = "TurnNotLoaded";
}

/**
 * Resolves once the thread's folded view holds `turnId` (phase 10: a Spotlight message hit or a
 * turn-rail tick in a far turn). The whole thread is replayed into memory and only rendering is
 * virtualized, so there is no page to fetch: the thread is retained and streamed until its view
 * contains the turn, then let go (the panel opened for it holds its own lease by then). Rejects
 * with `TurnNotLoaded` after `ENSURE_TURN_TIMEOUT_MS`. No new RPC.
 */
export const ensureTurnLoaded = (threadId: string, turnId: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const { entry, release } = retain(threadId);
    const stopStream = acquire(entry);
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (found: boolean): void => {
      if (done) return;
      done = true;
      if (timer !== null) clearTimeout(timer);
      entry.listeners.delete(check);
      stopStream();
      release();
      if (found) resolve();
      else reject(new TurnNotLoaded());
    };
    const check = (): void => {
      if (entry.view.turns.some((t) => t.turnId === turnId)) finish(true);
    };
    entry.listeners.add(check);
    timer = setTimeout(() => finish(false), ENSURE_TURN_TIMEOUT_MS);
    check();
  });
