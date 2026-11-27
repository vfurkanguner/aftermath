import { Effect, Stream } from "effect";
import { useEffect, useSyncExternalStore } from "react";
import { onConnected } from "./connection";
import { emptyThreadView, foldThread, type ThreadView } from "./thread-view";

interface Entry {
  view: ThreadView;
  refs: number;
  dispose: (() => void) | null;
  listeners: Set<() => void>;
  subscribe: (cb: () => void) => () => void;
}

const entries = new Map<string, Entry>();

const entryFor = (threadId: string): Entry => {
  let e = entries.get(threadId);
  if (!e) {
    const listeners = new Set<() => void>();
    e = {
      view: emptyThreadView,
      refs: 0,
      dispose: null,
      listeners,
      subscribe: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };
    entries.set(threadId, e);
  }
  return e;
};

const acquire = (threadId: string): (() => void) => {
  const entry = entryFor(threadId);
  entry.refs += 1;
  if (entry.refs === 1) {
    // Re-runs on every reconnect and resumes from the last folded seq.
    entry.dispose = onConnected((client) =>
      Stream.runForEach(
        client.SubscribeThread({ threadId, afterSeq: entry.view.lastSeq }),
        (event) =>
          Effect.sync(() => {
            const next = foldThread(entry.view, event);
            if (next === entry.view) return;
            entry.view = next;
            for (const l of entry.listeners) l();
          }),
      ),
    );
  }
  return () => {
    entry.refs -= 1;
    if (entry.refs === 0) {
      entry.dispose?.();
      entry.dispose = null;
    }
  };
};

/** The folded view of a thread, live while a component uses it. */
export function useThread(threadId: string): ThreadView {
  useEffect(() => acquire(threadId), [threadId]);
  const entry = entryFor(threadId);
  return useSyncExternalStore(entry.subscribe, () => entry.view);
}
