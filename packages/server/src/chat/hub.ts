import {
  DIAGNOSTICS_RING,
  type Actor,
  type AgentEvent,
  type EventBody,
  type SubagentRun,
  type ThreadEvent,
  type ThreadStatus,
  type Timing,
} from "@aftermath/contracts";
import { Context, Effect, Layer, PubSub, Semaphore, Stream } from "effect";
import { SqlClient } from "effect/sql";
import * as Events from "../db/events.js";
import { compactHistory } from "./coalesce.js";

/** Appends under the caller's already-held per-thread lock. */
/** `actor`: the remote account the event is by (remote-access Task 11); absent for everything else. */
export type LockedAppend = (turnId: string, body: EventBody, actor?: Actor) => Effect.Effect<ThreadEvent>;

const IDLE: ThreadStatus = "idle";

/** The tools that start a subagent: Claude Code's `Agent` (formerly `Task`). */
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task"]);
/** A subagent's line in the sidebar is short: its description is cut to this many characters. */
const SUBAGENT_DESCRIPTION_MAX = 80;

const shortDescription = (raw: unknown): string => {
  const text = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
  if (text === "") return "Subagent";
  return text.length > SUBAGENT_DESCRIPTION_MAX ? `${text.slice(0, SUBAGENT_DESCRIPTION_MAX - 1)}…` : text;
};
const inputField = (input: unknown, field: string): unknown =>
  typeof input === "object" && input !== null ? (input as Record<string, unknown>)[field] : undefined;
const subagentDescription = (input: unknown): string => shortDescription(inputField(input, "description"));

/**
 * A subagent's line as the hub keeps it. `background`: it runs on its own (launched in the
 * background, moved there or resumed), so its launch tool-result does not end it and it outlives
 * the turn; only the agent's own end signal does.
 */
interface TrackedRun {
  readonly run: SubagentRun;
  readonly background: boolean;
  /** The agent's task id, once a signal named it (a resume names the task, not the call). */
  readonly taskId: string | undefined;
}
/**
 * Replay reads history this many rows per query and yields between pages. The SQLite client is
 * synchronous: a 500-turn thread (69k rows) read in one query held the server's one thread for
 * about 85 ms, pausing every other chat's persistence and pushes (final review M5).
 */
export const REPLAY_PAGE_ROWS = 5_000;
/**
 * Every this many ms, when no thread is running and something was written since the last time,
 * the WAL is checkpointed and truncated to 0 bytes (`wal_checkpoint(TRUNCATE)`), so an idle app
 * does not sit on a large `-wal` file. A clean shutdown does the same.
 */
export const WAL_CHECKPOINT_EVERY_MS = 30_000;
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

const isDeltaEvent = (event: ThreadEvent): boolean =>
  event.body.type === "text-delta" || event.body.type === "reasoning-delta";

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
    /** One sample per replay: the server's busy time over all of its pages (yields excluded). */
    readonly timing: Timing;
    /** One sample per page: the longest the server is held by a replay at once. */
    readonly pages: Timing;
    readonly lastRows: number;
    readonly lastEvents: number;
  };
  /** Idle WAL checkpoints run since start. */
  readonly walCheckpoints: number;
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
      actor?: Actor,
    ) => Effect.Effect<ThreadEvent>;
    /**
     * Appends all bodies in one DB transaction (all or none), then publishes them. `firstActor`:
     * the remote account the first body is by (the message that opens a turn), if any. `within`
     * runs first in the same transaction (a queued message's row leaving as its turn starts); its
     * failure rolls the whole batch back.
     */
    readonly appendAll: (
      threadId: string,
      turnId: string,
      bodies: ReadonlyArray<EventBody>,
      firstActor?: Actor,
      within?: Effect.Effect<void>,
      /** When each happened, if not now. */
      times?: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<ThreadEvent>>;
    /** Runs `f` holding the thread's write lock; `f` appends through the given function. */
    readonly serialize: <A, E>(
      threadId: string,
      f: (append: LockedAppend) => Effect.Effect<A, E>,
    ) => Effect.Effect<A, E>;
    /** Persisted events with `seq > afterSeq`, then live ones; no gaps, no duplicates. */
    readonly subscribe: (threadId: string, afterSeq: number) => Stream.Stream<ThreadEvent>;
    readonly status: (threadId: string) => ThreadStatus;
    /** Every thread that is not idle (a turn runs, or waits for the owner), oldest first. */
    readonly activeThreads: () => ReadonlyArray<{ readonly threadId: string; readonly status: ThreadStatus }>;
    /** Sets the in-memory status; a change is a workspace change. */
    readonly setStatus: (threadId: string, status: ThreadStatus) => Effect.Effect<void>;
    /**
     * The thread's subagents (empty when none): the running turn's, and background ones for as
     * long as they run, across turns. Ended ones are dropped when the thread's status changes.
     */
    readonly subagents: (threadId: string) => ReadonlyArray<SubagentRun>;
    /**
     * Follows an adapter event: a top-level subagent call starts a run, its result ends it unless
     * the subagent runs in the background; a `subagent` signal starts, backgrounds, resumes or
     * ends one. A change is a workspace change; anything else is a no-op.
     */
    readonly noteSubagent: (threadId: string, event: AgentEvent) => Effect.Effect<void>;
    /** The agent's task id of the thread's running subagent `runId`, once a signal named it. */
    readonly subagentTaskId: (threadId: string, runId: string) => string | undefined;
    /** Drops the thread's subagent lines (the thread is gone). */
    readonly forgetSubagents: (threadId: string) => Effect.Effect<void>;
    readonly workspaceChanged: Effect.Effect<void>;
    /** Monotonic generation incremented on every `workspaceChanged` signal. */
    readonly workspaceGeneration: () => number;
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
    const subagentRuns = new Map<string, TrackedRun[]>();
    // Each subscriber keeps at most one pending change: changes coalesce.
    const workspace = yield* PubSub.sliding<void>(1);
    const appendTimes = makeTimingRing();
    const replayTimes = makeTimingRing();
    const replayPageTimes = makeTimingRing();
    let lastReplayRows = 0;
    /** Appends since the last idle WAL checkpoint, and how many checkpoints ran. */
    let writesSinceCheckpoint = 0;
    let walCheckpoints = 0;
    const checkpoint = sql`PRAGMA wal_checkpoint(TRUNCATE)`.pipe(Effect.asVoid);
    const checkpointWhenIdle = Effect.suspend(() => {
      if (writesSinceCheckpoint === 0 || statuses.size > 0) return Effect.void;
      const written = writesSinceCheckpoint;
      return checkpoint.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            writesSinceCheckpoint -= written;
            walCheckpoints += 1;
          }),
        ),
        // Best effort: a busy database is checkpointed next time.
        Effect.catchCause(() => Effect.void),
      );
    });
    yield* checkpointWhenIdle.pipe(
      Effect.delay(WAL_CHECKPOINT_EVERY_MS),
      Effect.forever,
      Effect.forkScoped,
    );
    yield* Effect.addFinalizer(() =>
      sql`PRAGMA optimize`.pipe(
        Effect.catchCause(() => Effect.void),
        Effect.andThen(checkpoint.pipe(Effect.catchCause(() => Effect.void))),
      ),
    );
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
      (turnId, body, actor) =>
        timed(appendTimes, Events.append(threadId, turnId, body, actor)).pipe(
          Effect.provideContext(db),
          Effect.tap((event) =>
            Effect.suspend(() => {
              writesSinceCheckpoint += 1;
              return publishAll(entry, [event]);
            }),
          ),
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

    const append = (threadId: string, turnId: string, body: EventBody, actor?: Actor) =>
      serialize(threadId, (locked) => locked(turnId, body, actor));

    const appendAll = (
      threadId: string,
      turnId: string,
      bodies: ReadonlyArray<EventBody>,
      firstActor?: Actor,
      within: Effect.Effect<void> = Effect.void,
      times?: ReadonlyArray<string>,
    ) =>
      withEntryLock(threadId, (entry) =>
        sql
          .withTransaction(
            within.pipe(
              Effect.andThen(
                Effect.forEach(bodies, (body, i) =>
                  timed(appendTimes, Events.append(threadId, turnId, body, i === 0 ? firstActor : undefined, times?.[i])).pipe(
                    Effect.provideContext(db),
                  ),
                ),
              ),
            ),
          )
          .pipe(
            Effect.orDie,
            // Published only after the commit: a rolled-back batch is never seen live.
            Effect.tap((events) =>
              Effect.suspend(() => {
                writesSinceCheckpoint += events.length;
                return publishAll(entry, events);
              }),
            ),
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
          // History in pages of REPLAY_PAGE_ROWS rows, compacted page by page; the fiber yields
          // between pages, so other chats' writes and pushes run in between. A delta run that may
          // go on in the next page is held back and merged there, so the events are exactly those
          // of one compaction of the whole history. The history still goes out as one chunk (the
          // client folds and renders it once). Only the history is compacted: the live tail below
          // goes out event by event, as it is written.
          const history: ThreadEvent[] = [];
          let rows = 0;
          let busyMs = 0;
          let from = afterSeq;
          let carry: ThreadEvent | null = null;
          for (;;) {
            const start = performance.now();
            const raw = yield* Events.after(threadId, from, REPLAY_PAGE_ROWS).pipe(Effect.provideContext(db));
            const more = raw.length === REPLAY_PAGE_ROWS;
            const out = compactHistory(carry === null ? raw : [carry, ...raw]);
            const tail = out.at(-1);
            carry = more && tail !== undefined && isDeltaEvent(tail) ? (out.pop() ?? null) : null;
            for (const event of out) history.push(event);
            const ms = performance.now() - start;
            replayPageTimes.record(ms);
            busyMs += ms;
            rows += raw.length;
            if (!more) break;
            from = raw.at(-1)?.seq ?? from;
            yield* Effect.yieldNow;
          }
          replayTimes.record(busyMs);
          lastReplayRows = rows;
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

    let workspaceGen = 0;
    const workspaceChanged = Effect.suspend(() => {
      workspaceGen += 1;
      return PubSub.publish(workspace, undefined).pipe(Effect.asVoid);
    });

    const setStatus = (threadId: string, status: ThreadStatus) =>
      Effect.suspend(() => {
        const previous = statuses.get(threadId) ?? IDLE;
        if (previous === status) return Effect.void;
        if (status === IDLE) {
          statuses.delete(threadId);
          prune(threadId);
        } else {
          statuses.set(threadId, status);
        }
        // Mid-turn (running ↔ awaiting approval) the lines stay as they are.
        if (previous !== IDLE && status !== IDLE) return workspaceChanged;
        // A turn began or ended: the ended lines go, and so does a foreground one (it cannot
        // outlive its turn). A background subagent still running stays until it ends.
        const live = (subagentRuns.get(threadId) ?? []).filter((r) => r.background && r.run.state === "running");
        if (live.length === 0) subagentRuns.delete(threadId);
        else subagentRuns.set(threadId, live);
        return workspaceChanged;
      });

    const noteSubagent = (threadId: string, event: AgentEvent) =>
      Effect.suspend(() => {
        const runs = subagentRuns.get(threadId) ?? [];
        const changed = (next: TrackedRun[]) => {
          subagentRuns.set(threadId, next);
          return workspaceChanged;
        };
        if (event.type === "tool-call") {
          // Only the turn's own calls: a subagent's own subagents stay inside its group in the chat.
          if (!SUBAGENT_TOOLS.has(event.name) || event.parentToolCallId !== undefined) return Effect.void;
          if (runs.some((r) => r.run.id === event.toolCallId)) return Effect.void;
          return changed([
            ...runs,
            {
              run: { id: event.toolCallId, description: subagentDescription(event.input), state: "running" },
              background: inputField(event.input, "run_in_background") === true,
              taskId: undefined,
            },
          ]);
        }
        if (event.type === "tool-result") {
          // A background subagent's result is its launch ("Async agent launched"): it goes on. Not
          // when the launch failed (denied, refused by a hook, bad input: an error result), or
          // no task ever started for it: then nothing runs, and nothing else would end the line.
          const found = runs.find((r) => r.run.id === event.toolCallId);
          if (found === undefined || found.run.state !== "running") return Effect.void;
          if (found.background && !event.isError && found.taskId !== undefined) return Effect.void;
          return changed(
            runs.map((r) =>
              r === found ? { ...r, run: { ...r.run, state: event.isError ? "failed" : "done" } } : r,
            ),
          );
        }
        if (event.type === "subagent") {
          const found = runs.find((r) => r.run.id === event.toolCallId || (r.taskId !== undefined && r.taskId === event.taskId));
          if (event.state !== "running") {
            if (found === undefined || found.run.state !== "running") return Effect.void;
            return changed(runs.map((r) => (r === found ? { ...r, run: { ...r.run, state: event.state }, taskId: event.taskId } : r)));
          }
          if (found === undefined) {
            // Started (or resumed with SendMessage) without a call this hub saw.
            return changed([
              ...runs,
              {
                run: { id: event.toolCallId, description: shortDescription(event.description), state: "running" },
                background: event.background,
                taskId: event.taskId,
              },
            ]);
          }
          const background = found.background || event.background;
          if (found.run.state === "running" && found.background === background && found.taskId === event.taskId) {
            return Effect.void;
          }
          // Running again (a resume), moved to the background, or just named by its task.
          return changed(
            runs.map((r) =>
              r === found ? { run: { ...r.run, state: "running" }, background, taskId: event.taskId } : r,
            ),
          );
        }
        return Effect.void;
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
          pages: replayPageTimes.timing(),
          lastRows: lastReplayRows,
          lastEvents: lastReplayEvents,
        },
        walCheckpoints,
      };
    };

    return ThreadHub.of({
      append,
      appendAll,
      serialize,
      subscribe,
      status: (threadId) => statuses.get(threadId) ?? IDLE,
      activeThreads: () => [...statuses].map(([threadId, status]) => ({ threadId, status })),
      setStatus,
      subagents: (threadId) => (subagentRuns.get(threadId) ?? []).map((r) => r.run),
      noteSubagent,
      subagentTaskId: (threadId, runId) => {
        const found = subagentRuns.get(threadId)?.find((r) => r.run.id === runId && r.run.state === "running");
        return found?.taskId;
      },
      forgetSubagents: (threadId) =>
        Effect.suspend(() => (subagentRuns.delete(threadId) ? workspaceChanged : Effect.void)),
      workspaceChanged,
      workspaceGeneration: () => workspaceGen,
      watchWorkspace,
      stats,
    });
  }),
);
