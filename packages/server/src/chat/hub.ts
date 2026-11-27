import type { EventBody, ThreadEvent, ThreadStatus } from "@aftermath/contracts";
import { Context, Effect, Layer, PubSub, Semaphore, Stream } from "effect";
import { SqlClient } from "effect/sql";
import * as Events from "../db/events.js";

/** Appends under the caller's already-held per-thread lock. */
export type LockedAppend = (turnId: string, body: EventBody) => Effect.Effect<ThreadEvent>;

const IDLE: ThreadStatus = "idle";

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
    const pubsubs = new Map<string, PubSub.PubSub<ThreadEvent>>();
    const locks = new Map<string, Semaphore.Semaphore>();
    const statuses = new Map<string, ThreadStatus>();
    // Each subscriber keeps at most one pending change: changes coalesce.
    const workspace = yield* PubSub.sliding<void>(1);

    const pubsubFor = (threadId: string): Effect.Effect<PubSub.PubSub<ThreadEvent>> =>
      Effect.suspend(() => {
        const existing = pubsubs.get(threadId);
        if (existing !== undefined) return Effect.succeed(existing);
        return Effect.map(PubSub.unbounded<ThreadEvent>(), (created) => {
          // A concurrent caller may have won the race; keep the first one.
          const raced = pubsubs.get(threadId);
          if (raced !== undefined) return raced;
          pubsubs.set(threadId, created);
          return created;
        });
      });

    const lockFor = (threadId: string): Semaphore.Semaphore => {
      let lock = locks.get(threadId);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(threadId, lock);
      }
      return lock;
    };

    const lockedAppend =
      (threadId: string): LockedAppend =>
      (turnId, body) =>
        Effect.gen(function* () {
          const event = yield* Events.append(threadId, turnId, body).pipe(Effect.provideContext(db));
          const pubsub = yield* pubsubFor(threadId);
          yield* PubSub.publish(pubsub, event);
          return event;
        });

    const serialize = <A, E>(
      threadId: string,
      f: (append: LockedAppend) => Effect.Effect<A, E>,
    ): Effect.Effect<A, E> =>
      Semaphore.withPermit(
        lockFor(threadId),
        Effect.suspend(() => f(lockedAppend(threadId))),
      );

    const append = (threadId: string, turnId: string, body: EventBody) =>
      serialize(threadId, (locked) => locked(turnId, body));

    const subscribe = (threadId: string, afterSeq: number): Stream.Stream<ThreadEvent> =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe first, then read history: anything appended in between is in
          // both, and the seq filter drops the live copy.
          const pubsub = yield* pubsubFor(threadId);
          const subscription = yield* PubSub.subscribe(pubsub);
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
        if (status === IDLE) statuses.delete(threadId);
        else statuses.set(threadId, status);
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
      serialize,
      subscribe,
      status: (threadId) => statuses.get(threadId) ?? IDLE,
      setStatus,
      workspaceChanged,
      watchWorkspace,
    });
  }),
);
