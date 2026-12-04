import type { Thread, Workspace } from "@aftermath/contracts";
import { Deferred, Effect, Fiber, PubSub, Queue, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import type { CardChatState } from "./card-states.js";
import { type CardStatesDeps, decorateWithCardStates } from "./card-states-stream.js";

const ALL = "*";
const COALESCE_MS = 40;

const thread = (id: string, cardId: string): Thread =>
  ({ id, card: { id: cardId, title: "T", column: "review", attention: null } }) as unknown as Thread;

/** Projects A and B, each with one card chat (card `a1`, card `b1`). */
const workspace = (projects: ReadonlyArray<string> = ["A", "B"]): Workspace =>
  ({
    projects: projects.map((id) => ({ project: { id }, threads: [thread(`t-${id}`, `${id.toLowerCase()}1`)] })),
  }) as unknown as Workspace;

/** Rows are the project id and a per-project counter the test bumps to change what a read sees. */
type Rows = { readonly projectId: string; readonly n: number };

const harness = (opts: { readonly scope?: ReadonlyArray<string>; readonly read?: CardStatesDeps<Rows>["read"] } = {}) =>
  Effect.gen(function* () {
    const reads: Array<string> = [];
    const logs: Array<string> = [];
    const counters = new Map<string, number>();
    const signals = yield* PubSub.unbounded<string>();
    const source = yield* Queue.unbounded<Workspace>();
    const frames = yield* Queue.unbounded<{ readonly at: number; readonly w: Workspace }>();
    const deps: CardStatesDeps<Rows> = {
      signals: Effect.map(PubSub.subscribe(signals), Stream.fromSubscription),
      all: ALL,
      read:
        opts.read ??
        ((projectId) =>
          Effect.sync(() => {
            reads.push(projectId);
            return { projectId, n: counters.get(projectId) ?? 0 };
          })),
      states: (rows) =>
        new Map<string, CardChatState>([
          [
            `${rows.projectId.toLowerCase()}1`,
            { badge: "running", queuePosition: null, liveKind: null, column: "in_progress", title: `n${rows.n}`, attention: null },
          ],
        ]),
      scope: opts.scope,
      coalesceMs: COALESCE_MS,
      log: (line) => Effect.sync(() => void logs.push(line)),
    };
    const fiber = yield* decorateWithCardStates(Stream.fromQueue(source), deps).pipe(
      Stream.runForEach((w) => Queue.offer(frames, { at: Date.now(), w })),
      Effect.forkChild,
    );
    const bump = (projectId: string) => counters.set(projectId, (counters.get(projectId) ?? 0) + 1);
    const signal = (projectId: string) => PubSub.publish(signals, projectId);
    return { reads, logs, signals, source, frames, fiber, bump, signal };
  });

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.scoped(effect as Effect.Effect<A, E, never>));

test("a board signal for project A re-reads A only; a thread change reads nothing kept", () =>
  run(
    Effect.gen(function* () {
      const h = yield* harness();
      yield* Queue.offer(h.source, workspace());
      yield* Queue.take(h.frames);
      expect(h.reads).toEqual(["A", "B"]);

      // A thread change with the same card chats: the kept rows serve it.
      yield* Queue.offer(h.source, workspace());
      yield* Queue.take(h.frames);
      expect(h.reads).toEqual(["A", "B"]);

      h.bump("A");
      yield* h.signal("A");
      const frame = yield* Queue.take(h.frames);
      expect(h.reads).toEqual(["A", "B", "A"]);
      expect(frame.w.projects[0]?.threads[0]?.card?.title).toBe("n1");

      // Every project: both are read again.
      yield* h.signal(ALL);
      yield* Effect.sleep(COALESCE_MS * 3);
      expect(h.reads).toEqual(["A", "B", "A", "A", "B"]);
      yield* Fiber.interrupt(h.fiber);
    }),
  ));

test("a board change in an ungranted project is not read and sends no frame", () =>
  run(
    Effect.gen(function* () {
      const h = yield* harness({ scope: ["A"] });
      yield* Queue.offer(h.source, workspace());
      const first = yield* Queue.take(h.frames);
      expect(first.w.projects.map((p) => p.project.id)).toEqual(["A"]);
      expect(h.reads).toEqual(["A"]);

      h.bump("B");
      yield* h.signal("B");
      yield* Effect.sleep(COALESCE_MS * 3);
      expect(h.reads).toEqual(["A"]);
      expect(yield* Queue.size(h.frames)).toBe(0);
      yield* Fiber.interrupt(h.fiber);
    }),
  ));

test("interrupting the stream mid-read logs nothing", () =>
  run(
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const h = yield* harness({ read: () => Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never)) });
      yield* Queue.offer(h.source, workspace());
      yield* Deferred.await(reading);
      yield* Fiber.interrupt(h.fiber);
      expect(h.logs).toEqual([]);
    }),
  ));

test("a read that ends in an interruption logs nothing and is not taken for a failed read", () =>
  run(
    Effect.gen(function* () {
      // As when the read's own fiber is interrupted under it (the client went away mid-query).
      const h = yield* harness({ read: () => Effect.interrupt });
      yield* Queue.offer(h.source, workspace());
      const exit = yield* Fiber.await(h.fiber);
      expect(exit._tag).toBe("Failure");
      expect(h.logs).toEqual([]);
      expect(yield* Queue.size(h.frames)).toBe(0);
    }),
  ));

test("a failed read still logs and sends the rows as they were", () =>
  run(
    Effect.gen(function* () {
      const h = yield* harness({ read: () => Effect.die("db down") });
      const w = workspace();
      yield* Queue.offer(h.source, w);
      const frame = yield* Queue.take(h.frames);
      expect(frame.w).toBe(w);
      expect(h.logs).toEqual(["card states not read (database)"]);
      yield* Fiber.interrupt(h.fiber);
    }),
  ));

test("with steady board signals, an update still arrives within the bound", () =>
  run(
    Effect.gen(function* () {
      const h = yield* harness();
      yield* Queue.offer(h.source, workspace());
      yield* Queue.take(h.frames);
      // A signal every 10 ms (well under the 40 ms window) for 600 ms: a debounce would wait it out.
      let sent = 0;
      const steady = yield* Effect.forkChild(
        Effect.forEach(
          Array.from({ length: 60 }),
          () =>
            Effect.sync(() => {
              h.bump("A");
              sent += 1;
            }).pipe(Effect.andThen(h.signal("A")), Effect.andThen(Effect.sleep(10))),
          { discard: true },
        ),
      );
      const started = Date.now();
      const frame = yield* Queue.take(h.frames);
      const waited = frame.at - started;
      expect(waited).toBeLessThan(COALESCE_MS * 5);
      // And the signals were still coming in.
      expect(sent).toBeLessThan(60);
      yield* Fiber.interrupt(steady);
      yield* Fiber.interrupt(h.fiber);
    }),
  ));
