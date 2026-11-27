import type { AgentEvent, ThreadEvent } from "@aftermath/contracts";
import { Effect, Schedule, Sink, Stream } from "effect";

/** How long adapter deltas are gathered before they are persisted and published. */
export const DELTA_COALESCE_MS = 32;
/** A merged delta never grows past this many characters (UTF-16 units). */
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
      last.text.length + event.text.length <= maxChars
    ) {
      out[out.length - 1] = { type: last.type, partId: last.partId, text: last.text + event.text };
    } else {
      out.push(event);
    }
  }
  return out;
};

interface Group {
  readonly events: AgentEvent[];
  /** A non-delta event closed the group: it is written now, never held back. */
  closed: boolean;
}

/**
 * One window: deltas gather for up to `windowMs` from the window's first event (the timer
 * fires with no further input, so a stream that stalls still shows its text). Any non-delta
 * event closes the window at once, so it is persisted before anything the adapter does next
 * (an approval request, for one) and keeps its order relative to every other write.
 */
const window = Sink.fold(
  (): Group => ({ events: [], closed: false }),
  (group: Group) => !group.closed && group.events.length < GROUP_MAX,
  (group: Group, event: AgentEvent) => {
    group.events.push(event);
    if (!isDelta(event)) group.closed = true;
    return Effect.succeed(group);
  },
);

/**
 * Coalesces adapter deltas in windows of `windowMs`: one stored row and one published event
 * per window and part instead of one per adapter chunk. A stream end flushes the open window.
 */
export const coalesceAgentEvents =
  (windowMs: number = DELTA_COALESCE_MS, maxChars: number = DELTA_COALESCE_MAX_CHARS) =>
  <E, R>(self: Stream.Stream<AgentEvent, E, R>): Stream.Stream<AgentEvent, E, R> =>
    self.pipe(
      Stream.aggregateWithin(window, Schedule.spaced(windowMs)),
      Stream.map((group) => mergeAdjacent(group.events, maxChars)),
      Stream.flattenIterable,
    );

/**
 * Replay compaction: merges each run of adjacent persisted deltas with one turn, one part and
 * one kind into a single event. The merged event carries the run's LAST `seq` and `at`, so a
 * client's `lastSeq` stays exact and resuming after it neither skips nor repeats text.
 * Stored rows are never changed; only the replayed copy is merged.
 */
export const compactHistory = (events: ReadonlyArray<ThreadEvent>): ThreadEvent[] => {
  const out: ThreadEvent[] = [];
  let run: ThreadEvent[] = [];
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
      out.push({ ...last, body: { type: body.type, partId: body.partId, text } });
    }
    run = [];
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
        (head.body as Delta).partId !== body.partId)
    ) {
      flush();
    }
    run.push(event);
  }
  flush();
  return out;
};
