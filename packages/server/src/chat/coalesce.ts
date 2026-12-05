import type { AgentEvent, ThreadEvent } from "@aftermath/contracts";
import { type Cause, Deferred, Effect, Schedule, Sink, Stream } from "effect";

/** How long adapter deltas are gathered before they are persisted and published. */
export const DELTA_COALESCE_MS = 32;
/** A merged delta never grows past this many characters (UTF-16 units), live or replayed. */
export const DELTA_COALESCE_MAX_CHARS = 4096;
/** At most this many adapter events wait in one window. */
const GROUP_MAX = 256;

type Delta = Extract<AgentEvent, { readonly type: "text-delta" | "reasoning-delta" }>;

const isDelta = (event: AgentEvent): event is Delta =>
  event.type === "text-delta" || event.type === "reasoning-delta";

/**
 * Merges each run of adjacent deltas of one kind and one part while the merged text stays
 * within `maxChars`. Every other event keeps its place, so nothing is reordered.
 */
const mergeAdjacent = (group: ReadonlyArray<AgentEvent>, maxChars: number): AgentEvent[] => {
  const out: AgentEvent[] = [];
  for (const event of group) {
    const last = out.at(-1);
    if (
      last !== undefined &&
      isDelta(event) &&
      isDelta(last) &&
      last.type === event.type &&
      last.partId === event.partId &&
      last.parentToolCallId === event.parentToolCallId &&
      last.text.length + event.text.length <= maxChars
    ) {
      // A subagent's delta keeps its parent tool call (the chat groups it under that call).
      out[out.length - 1] = { ...last, text: last.text + event.text };
    } else {
      out.push(event);
    }
  }
  return out;
};

/**
 * What enters a window: an adapter event, the stream's failure turned into an element (so
 * the open window is written before the failure is raised again), or the stop marker.
 */
type Item<E> =
  | { readonly _tag: "event"; readonly event: AgentEvent }
  | { readonly _tag: "fail"; readonly cause: Cause.Cause<E> }
  | { readonly _tag: "stop" };

interface OpenGroup<E> {
  readonly items: Array<Item<E>>;
  /** A non-delta event, a failure or the stop marker closed the window: it goes out now. */
  closed: boolean;
}

/** One window, closed early by anything that is not a delta. */
const deltaWindow = <E>() =>
  Sink.fold(
    (): OpenGroup<E> => ({ items: [], closed: false }),
    (open: OpenGroup<E>) => !open.closed && open.items.length < GROUP_MAX,
    (open: OpenGroup<E>, item: Item<E>) => {
      open.items.push(item);
      if (item._tag !== "event" || !isDelta(item.event)) open.closed = true;
      return Effect.succeed(open);
    },
  );

/** One written unit: the merged events of a window. */
export interface CoalescedGroup {
  readonly events: ReadonlyArray<AgentEvent>;
  /** How many adapter events the window took in (before merging): what `WriteBarrier.wrote` counts. */
  readonly size: number;
  /** The stop marker closed this window: every later event was produced after Stop. */
  readonly stopped: boolean;
}

const toGroup = <E>(open: OpenGroup<E>, maxChars: number) => {
  const events: AgentEvent[] = [];
  let stopped = false;
  let cause: Cause.Cause<E> | undefined;
  for (const item of open.items) {
    if (item._tag === "event") events.push(item.event);
    else if (item._tag === "stop") stopped = true;
    else cause = item.cause;
  }
  const group: CoalescedGroup = { events: mergeAdjacent(events, maxChars), size: events.length, stopped };
  return { group, cause };
};

/**
 * Coalesces adapter deltas into windows of `windowMs`, counted from a window's first event; the
 * timer fires with no further input, so a stream that stalls still shows its text. Anything that
 * is not a delta closes the window at once and keeps its place.
 *
 * - A stream end writes the open window. A stream FAILURE does too: the failure becomes the
 *   window's last element, the group is emitted, and only then is the failure raised again.
 * - `stop`, once it completes, puts a marker into the stream that closes the open window, so
 *   everything produced before Stop goes out in a group with `stopped: true`.
 */
export const coalesceAgentGroups =
  <E2 = never, R2 = never>(
    windowMs: number = DELTA_COALESCE_MS,
    maxChars: number = DELTA_COALESCE_MAX_CHARS,
    stop?: Effect.Effect<void, E2, R2>,
  ) =>
  <E, R>(self: Stream.Stream<AgentEvent, E, R>): Stream.Stream<CoalescedGroup, E | E2, R | R2> => {
    const items: Stream.Stream<Item<E>, never, R> = self.pipe(
      Stream.map((event): Item<E> => ({ _tag: "event", event })),
      Stream.catchCause((cause) => Stream.make({ _tag: "fail", cause } as Item<E>)),
    );
    const withStop: Stream.Stream<Item<E>, E2, R | R2> =
      stop === undefined
        ? items
        : Stream.merge(items, Stream.fromEffect(Effect.as(stop, { _tag: "stop" } as Item<E>)), {
            haltStrategy: "left",
          });
    return withStop.pipe(
      Stream.aggregateWithin(deltaWindow<E>(), Schedule.spaced(windowMs)),
      Stream.flatMap((open) => {
        const { group, cause } = toGroup(open, maxChars);
        const out = Stream.make(group);
        return cause === undefined ? out : Stream.concat(out, Stream.failCause(cause));
      }),
    );
  };

/**
 * Whether the engine still stores an adapter event: nothing after the turn's terminal, and after
 * Stop's group only the usage the interrupt's own result reports (C1 §8: those tokens were spent,
 * so the turn's cost is recorded, while its text after Stop is not).
 */
export const storesAfter = (event: AgentEvent, ended: { readonly stopped: boolean; readonly terminal: boolean }): boolean =>
  !ended.terminal && (!ended.stopped || event.type === "usage");

/** `coalesceAgentGroups` flattened back to events: one stored row per window and part. */
export const coalesceAgentEvents =
  (windowMs: number = DELTA_COALESCE_MS, maxChars: number = DELTA_COALESCE_MAX_CHARS) =>
  <E, R>(self: Stream.Stream<AgentEvent, E, R>): Stream.Stream<AgentEvent, E, R> =>
    self.pipe(
      coalesceAgentGroups(windowMs, maxChars),
      Stream.map((group) => group.events),
      Stream.flattenIterable,
    );

/**
 * Orders a second writer (the approval gate) after the coalescer: `drained` waits until every
 * adapter event that entered the coalescer so far has been written. The order comes from these
 * counts, not from fiber scheduling.
 */
export interface WriteBarrier {
  /** Counts one adapter event entering the coalescer; synchronous, called as it is emitted. */
  readonly enter: () => void;
  /** Counts `n` entered events as written (or deliberately dropped). */
  readonly wrote: (n: number) => Effect.Effect<void>;
  /** Completes once everything entered before this call has been written. */
  readonly drained: Effect.Effect<void>;
}

export const makeWriteBarrier = (): WriteBarrier => {
  let entered = 0;
  let written = 0;
  let waiters: Array<{ readonly at: number; readonly done: Deferred.Deferred<void> }> = [];
  return {
    enter: () => {
      entered += 1;
    },
    wrote: (n) =>
      Effect.suspend(() => {
        written += n;
        const ready = waiters.filter((w) => w.at <= written);
        if (ready.length === 0) return Effect.void;
        waiters = waiters.filter((w) => w.at > written);
        return Effect.forEach(ready, (w) => Deferred.succeed(w.done, undefined), { discard: true });
      }),
    drained: Effect.suspend(() => {
      if (written >= entered) return Effect.void;
      const done = Deferred.makeUnsafe<void>();
      waiters.push({ at: entered, done });
      return Deferred.await(done);
    }),
  };
};

/**
 * Orders an approval after its own `tool-call`. The engine's write loop is the one writer of
 * adapter events; it reports each `tool-call` it stored (`wrote`). An ask waits (`stored`) until
 * the call it names is stored, so its `approval-request` can never precede the call, however the
 * adapter buffers: the Claude SDK queues the call message and calls `canUseTool` in the same
 * tick, before the engine has pulled the call. `close` (the stream ended, Stop, or a terminal)
 * releases every waiter: nothing later will be written, and the ask then goes on as before.
 */
export interface ToolCallLedger {
  /** The write loop stored this `tool-call`. */
  readonly wrote: (toolCallId: string) => Effect.Effect<void>;
  /** Completes once `toolCallId` is stored, or the ledger is closed. */
  readonly stored: (toolCallId: string) => Effect.Effect<void>;
  /** Nothing more will be stored: every waiter goes on. Idempotent. */
  readonly close: Effect.Effect<void>;
}

export const makeToolCallLedger = (): ToolCallLedger => {
  const written = new Set<string>();
  const waiters = new Map<string, Array<Deferred.Deferred<void>>>();
  let closed = false;
  const release = (list: ReadonlyArray<Deferred.Deferred<void>> | undefined) =>
    list === undefined ? Effect.void : Effect.forEach(list, (d) => Deferred.succeed(d, undefined), { discard: true });
  return {
    wrote: (toolCallId) =>
      Effect.suspend(() => {
        written.add(toolCallId);
        const list = waiters.get(toolCallId);
        waiters.delete(toolCallId);
        return release(list);
      }),
    stored: (toolCallId) =>
      Effect.suspend(() => {
        if (closed || written.has(toolCallId)) return Effect.void;
        const done = Deferred.makeUnsafe<void>();
        const list = waiters.get(toolCallId);
        if (list === undefined) waiters.set(toolCallId, [done]);
        else list.push(done);
        return Deferred.await(done);
      }),
    close: Effect.suspend(() => {
      if (closed) return Effect.void;
      closed = true;
      const all = [...waiters.values()].flat();
      waiters.clear();
      written.clear();
      return release(all);
    }),
  };
};

/**
 * Replay compaction: merges each run of adjacent persisted deltas with one turn, one part and
 * one kind into events of at most `maxChars` (a single longer row stays whole). Each merged
 * event carries the LAST `seq` and `at` of the rows it holds, so a client's `lastSeq` stays
 * exact and resuming after it neither skips nor repeats text. Stored rows are never changed.
 */
export const compactHistory = (
  events: ReadonlyArray<ThreadEvent>,
  maxChars: number = DELTA_COALESCE_MAX_CHARS,
): ThreadEvent[] => {
  const out: ThreadEvent[] = [];
  let run: ThreadEvent[] = [];
  let runChars = 0;
  const flush = () => {
    const first = run[0];
    const last = run.at(-1);
    if (first === undefined || last === undefined) return;
    if (run.length === 1) {
      out.push(first);
    } else {
      const body = first.body as Delta;
      let text = "";
      for (const event of run) text += (event.body as Delta).text;
      // `last` supplies the thread, turn, seq and at; only the body is merged.
      out.push({ ...last, body: { ...body, text } });
    }
    run = [];
    runChars = 0;
  };
  for (const event of events) {
    const body = event.body;
    if (body.type !== "text-delta" && body.type !== "reasoning-delta") {
      flush();
      out.push(event);
      continue;
    }
    const head = run[0];
    if (
      head !== undefined &&
      (head.turnId !== event.turnId ||
        head.body.type !== body.type ||
        (head.body as Delta).partId !== body.partId ||
        (head.body as Delta).parentToolCallId !== body.parentToolCallId ||
        runChars + body.text.length > maxChars)
    ) {
      flush();
    }
    run.push(event);
    runChars += body.text.length;
  }
  flush();
  return out;
};
