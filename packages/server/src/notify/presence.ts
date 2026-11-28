import { PRESENCE_THREADS_MAX } from "@aftermath/contracts";
import { Context, Effect, Layer, PubSub, Stream } from "effect";

/*
 * Which thread panels are visible, per RPC connection (`ReportPresence`). A connection's report
 * replaces its previous one; a closed connection's report is dropped (`drop`, wired to the RPC
 * server's disconnect), so a dead renderer never keeps a thread "visible". Held state is one set
 * per live connection that reports at least one thread; an empty report frees its entry.
 */

export interface PresenceShape {
  readonly report: (connectionId: number, threadIds: ReadonlyArray<string>) => Effect.Effect<void>;
  readonly drop: (connectionId: number) => Effect.Effect<void>;
  readonly isVisible: (threadId: string) => boolean;
  /** Signals (no payload) every change of the visible set; never emits while nothing changes. */
  readonly changes: Stream.Stream<void>;
  /** Diagnostics: connections holding a report. */
  readonly stats: () => { readonly connections: number };
}

export class Presence extends Context.Service<Presence, PresenceShape>()("aftermath/Presence") {}

/** One pending change is all a listener needs: it re-reads `isVisible`. */
const CHANGE_CAPACITY = 1;

const sameSet = (a: ReadonlySet<string> | undefined, b: ReadonlySet<string>) => {
  if (a === undefined) return b.size === 0;
  if (a.size !== b.size) return false;
  for (const id of b) if (!a.has(id)) return false;
  return true;
};

export const presenceLayer = Layer.effect(
  Presence,
  Effect.gen(function* () {
    const changesHub = yield* PubSub.sliding<void>(CHANGE_CAPACITY);
    yield* Effect.addFinalizer(() => PubSub.shutdown(changesHub));
    const byConnection = new Map<number, ReadonlySet<string>>();
    const changed = PubSub.publish(changesHub, undefined).pipe(Effect.asVoid);

    const report: PresenceShape["report"] = (connectionId, threadIds) =>
      Effect.suspend(() => {
        const next = new Set(threadIds.slice(0, PRESENCE_THREADS_MAX));
        if (sameSet(byConnection.get(connectionId), next)) return Effect.void;
        if (next.size === 0) byConnection.delete(connectionId);
        else byConnection.set(connectionId, next);
        return changed;
      });

    const drop: PresenceShape["drop"] = (connectionId) =>
      Effect.suspend(() => (byConnection.delete(connectionId) ? changed : Effect.void));

    const isVisible: PresenceShape["isVisible"] = (threadId) => {
      for (const ids of byConnection.values()) if (ids.has(threadId)) return true;
      return false;
    };

    return {
      report,
      drop,
      isVisible,
      changes: Stream.fromPubSub(changesHub),
      stats: () => ({ connections: byConnection.size }),
    };
  }),
);
