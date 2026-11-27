import {
  DIAGNOSTICS_RING,
  type EventBody,
  type ThreadEvent,
  type ThreadStatus,
  type Timing,
} from "@aftermath/contracts";
import { Context, Effect, Layer, PubSub, Semaphore, Stream } from "effect";
import { SqlClient } from "effect/sql";
import * as Events from "../db/events.js";
import { compactHistory } from "./coalesce.js";

/** Appends under the caller's already-held per-thread lock. */
export type LockedAppend = (turnId: string, body: EventBody) => Effect.Effect<ThreadEvent>;

const IDLE: ThreadStatus = "idle";
const P50 = 0.5;
const P95 = 0.95;

/** A fixed-size ring of durations, overwritten in a circle: recording never allocates. */
export interface TimingRing {
  readonly record: (ms: number) => void;
  /** Over the samples held (at most `DIAGNOSTICS_RING`); all zero when there are none. */
  readonly timing: () => Timing;
}

export const makeTimingRing = (): TimingRing => {
  const samples = new Float64Array(DIAGNOSTICS_RING);
  let next = 0;
  let held = 0;
  const at = (sorted: Float64Array, q: number): number =>
    sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  return {
    record: (ms) => {
      samples[next] = ms;
      next = (next + 1) % DIAGNOSTICS_RING;
      if (held < DIAGNOSTICS_RING) held += 1;
    },
    timing: () => {
      if (held === 0) return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
      const sorted = samples.slice(0, held).sort();
      return {
        count: held,
        p50Ms: at(sorted, P50),
        p95Ms: at(sorted, P95),
        maxMs: sorted[held - 1] ?? 0,
      };
    },
  };
};

/** Runs `effect` and records its wall time in `ring` however it ends (success, failure, defect). */
const timed = <A, E, R>(ring: TimingRing, effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const start = performance.now();
    return Effect.ensuring(
      effect,
      Effect.sync(() => ring.record(performance.now() - start)),
    );
  });

/** Counts and timings only: never a thread id or an event. */
export interface ThreadHubStats {
  readonly entries: number;
  readonly subscribers: number;
  readonly writers: number;
  readonly statuses: number;
  readonly appends: Timing;
  readonly replays: {
    readonly timing: Timing;
    readonly lastRows: number;
    readonly lastEvents: number;
  };
}

/**
 * Per-thread write lock and live-event PubSub. Reference-counted: an entry is pruned
 * once nobody writes, nobody subscribes and the thread is idle. A holder is counted in
 * the same synchronous step that looks the entry up, so nobody can hold a pruned entry.
 */
interface ThreadEntry {
  readonly lock: Semaphore.Semaphore;
  readonly pubsub: PubSub.PubSub<ThreadEvent>;
  writers: number;
  subscribers: number;
}
type Holder = "writers" | "subscribers";

/**
 * Persists thread events before publishing them, one writer at a time per thread,
 * and fans out workspace changes. Thread status lives here, in memory only.
 */
export class ThreadHub extends Context.Service<
  ThreadHub,
  {
    /** `Events.append`, then publish; serialized per thread. */
    readonly append: (
      threadId: string,
      turnId: string,
      body: EventBody,
    ) => Effect.Effect<ThreadEvent>;
    /** Appends all bodies in one DB transaction (all or none), then publishes them. */
    readonly appendAll: (
      threadId: string,
      turnId: string,
      bodies: ReadonlyArray<EventBody>,
    ) => Effect.Effect<ReadonlyArray<ThreadEvent>>;
    /** Runs `f` holding the thread's write lock; `f` appends through the given function. */
    readonly serialize: <A, E>(
      threadId: string,
      f: (append: LockedAppend) => Effect.Effect<A, E>,
    ) => Effect.Effect<A, E>;
    /** Persisted events with `seq > afterSeq`, then live ones; no gaps, no duplicates. */
    readonly subscribe: (threadId: string, afterSeq: number) => Stream.Stream<ThreadEvent>;
    readonly status: (threadId: string) => ThreadStatus;
    /** Sets the in-memory status; a change is a workspace change. */
    readonly setStatus: (threadId: string, status: ThreadStatus) => Effect.Effect<void>;
    readonly workspaceChanged: Effect.Effect<void>;
    /** Emits `build` at once, then again after every workspace change. */
    readonly watchWorkspace: <A>(build: Effect.Effect<A>) => Stream.Stream<A>;
    /** Diagnostics: O(entries), read-only. */
    readonly stats: () => ThreadHubStats;
  }
>()("aftermath/ThreadHub") {}

export const threadHubLayer = Layer.effect(
  ThreadHub,
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const sql = Context.get(db, SqlClient.SqlClient);
    const entries = new Map<string, ThreadEntry>();
    const statuses = new Map<string, ThreadStatus>();
    // Each subscriber keeps at most one pending change: changes coalesce.
    const workspace = yield* PubSub.sliding<void>(1);
    const appendTimes = makeTimingRing();
    const replayTimes = makeTimingRing();
    let lastReplayRows = 0;
    let lastReplayEvents = 0;

    const prune = (threadId: string) => {
      const entry = entries.get(threadId);
      if (
        entry !== undefined &&
        entry.writers === 0 &&
        entry.subscribers === 0 &&
        !statuses.has(threadId)
      ) {
        entries.delete(threadId);
      }
    };

    const hold = (threadId: string, holder: Holder): Effect.Effect<ThreadEntry> =>
      Effect.suspend(() => {
        const existing = entries.get(threadId);
        if (existing !== undefined) {
          existing[holder] += 1;
          return Effect.succeed(existing);
        }
        return Effect.map(PubSub.unbounded<ThreadEvent>(), (pubsub) => {
          // A concurrent caller may have created the entry meanwhile; keep the first one.
          let entry = entries.get(threadId);
          if (entry === undefined) {
            entry = { lock: Semaphore.makeUnsafe(1), pubsub, writers: 0, subscribers: 0 };
            entries.set(threadId, entry);
          }
          entry[holder] += 1;
          return entry;
        });
      });

    const unhold = (threadId: string, entry: ThreadEntry, holder: Holder) =>
      Effect.sync(() => {
        entry[holder] -= 1;
        prune(threadId);
      });

    const publishAll = (entry: ThreadEntry, events: ReadonlyArray<ThreadEvent>) =>
      Effect.forEach(events, (event) => PubSub.publish(entry.pubsub, event), { discard: true });

    const lockedAppend =
      (threadId: string, entry: ThreadEntry): LockedAppend =>
      (turnId, body) =>
        timed(appendTimes, Events.append(threadId, turnId, body)).pipe(
          Effect.provideContext(db),
          Effect.tap((event) => publishAll(entry, [event])),
        );

    const withEntryLock = <A, E>(
      threadId: string,
      f: (entry: ThreadEntry) => Effect.Effect<A, E>,
    ): Effect.Effect<A, E> =>
      Effect.acquireUseRelease(
        hold(threadId, "writers"),
        (entry) => Semaphore.withPermit(entry.lock, Effect.suspend(() => f(entry))),
        (entry) => unhold(threadId, entry, "writers"),
      );

    const serialize = <A, E>(
      threadId: string,
      f: (append: LockedAppend) => Effect.Effect<A, E>,
    ): Effect.Effect<A, E> => withEntryLock(threadId, (entry) => f(lockedAppend(threadId, entry)));

    const append = (threadId: string, turnId: string, body: EventBody) =>
      serialize(threadId, (locked) => locked(turnId, body));

    const appendAll = (threadId: string, turnId: string, bodies: ReadonlyArray<EventBody>) =>
      withEntryLock(threadId, (entry) =>
        sql
          .withTransaction(
            Effect.forEach(bodies, (body) =>
              timed(appendTimes, Events.append(threadId, turnId, body)).pipe(
                Effect.provideContext(db),
              ),
            ),
          )
          .pipe(
            Effect.orDie,
            // Published only after the commit: a rolled-back batch is never seen live.
            Effect.tap((events) => publishAll(entry, events)),
          ),
      );

    const subscribe = (threadId: string, afterSeq: number): Stream.Stream<ThreadEvent> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const entry = yield* Effect.acquireRelease(hold(threadId, "subscribers"), (held) =>
            unhold(threadId, held, "subscribers"),
          );
          // Subscribe first, then read history: anything appended in between is in
          // both, and the seq filter drops the live copy.
          const subscription = yield* PubSub.subscribe(entry.pubsub);
          // Timed from the query to the end of compaction. Only the history is compacted:
          // the live tail below goes out event by event, as it is written.
          const replay = yield* timed(
            replayTimes,
            Events.after(threadId, afterSeq).pipe(
              Effect.map((events) => ({ rows: events.length, history: compactHistory(events) })),
            ),
          ).pipe(Effect.provideContext(db));
          const { history } = replay;
          lastReplayRows = replay.rows;
          lastReplayEvents = history.length;
          // A merged event carries its run's last seq, so this is the last row's seq.
          const lastSeq = history.at(-1)?.seq ?? afterSeq;
          return Stream.fromArray(history).pipe(
            Stream.concat(
              Stream.fromSubscription(subscription).pipe(
                Stream.filter((event) => event.seq > lastSeq),
              ),
            ),
          );
        }),
      );

    const workspaceChanged = PubSub.publish(workspace, undefined).pipe(Effect.asVoid);

    const setStatus = (threadId: string, status: ThreadStatus) =>
      Effect.suspend(() => {
        if ((statuses.get(threadId) ?? IDLE) === status) return Effect.void;
        if (status === IDLE) {
          statuses.delete(threadId);
          prune(threadId);
        } else {
          statuses.set(threadId, status);
        }
        return workspaceChanged;
      });

    const watchWorkspace = <A>(build: Effect.Effect<A>): Stream.Stream<A> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(workspace);
          return Stream.make(undefined).pipe(
            Stream.concat(Stream.fromSubscription(subscription)),
            Stream.mapEffect(() => build),
          );
        }),
      );

    const stats = (): ThreadHubStats => {
      let subscribers = 0;
      let writers = 0;
      for (const entry of entries.values()) {
        subscribers += entry.subscribers;
        writers += entry.writers;
      }
      return {
        entries: entries.size,
        subscribers,
        writers,
        statuses: statuses.size,
        appends: appendTimes.timing(),
        replays: {
          timing: replayTimes.timing(),
          lastRows: lastReplayRows,
          lastEvents: lastReplayEvents,
        },
      };
    };

    return ThreadHub.of({
      append,
      appendAll,
      serialize,
      subscribe,
      status: (threadId) => statuses.get(threadId) ?? IDLE,
      setStatus,
      workspaceChanged,
      watchWorkspace,
      stats,
    });
  }),
);
