import type { EventBody, ThreadEvent, ThreadStatus } from "@aftermath/contracts";
import { Context, Effect, Layer, PubSub, Semaphore, Stream } from "effect";
import { SqlClient } from "effect/sql";
import * as Events from "../db/events.js";

/** Appends under the caller's already-held per-thread lock. */
export type LockedAppend = (turnId: string, body: EventBody) => Effect.Effect<ThreadEvent>;

const IDLE: ThreadStatus = "idle";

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
        Events.append(threadId, turnId, body).pipe(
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
              Events.append(threadId, turnId, body).pipe(Effect.provideContext(db)),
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
          const history = yield* Events.after(threadId, afterSeq).pipe(Effect.provideContext(db));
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

    return ThreadHub.of({
      append,
      appendAll,
      serialize,
      subscribe,
      status: (threadId) => statuses.get(threadId) ?? IDLE,
      setStatus,
      workspaceChanged,
      watchWorkspace,
    });
  }),
);
