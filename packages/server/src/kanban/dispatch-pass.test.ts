import { Duration, Effect, Fiber, Latch, Option, Semaphore } from "effect";
import { expect, test } from "vite-plus/test";
import { runDispatchPass } from "./dispatch-pass.js";

/** C2 §3 follow-up: the pre-start git sync runs with the dispatch lock released. */

type Pick = { readonly card: string; readonly project: string };

/** Whether the lock can be taken right now (within 50 ms). */
const lockFree = (lock: Semaphore.Semaphore) =>
  Semaphore.withPermit(lock, Effect.void).pipe(
    Effect.timeoutOption(Duration.millis(50)),
    Effect.map(Option.isSome),
  );

test("the pre-start hook runs with the dispatch lock free; pick and start hold it", async () => {
  const seen: string[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const lock = yield* Semaphore.make(1);
      yield* runDispatchPass<Pick, never>({
        lock,
        pick: lockFree(lock).pipe(
          Effect.tap((free) => Effect.sync(() => seen.push(`pick free=${free}`))),
          Effect.as([
            { card: "a", project: "p" },
            { card: "b", project: "p" },
            { card: "c", project: "q" },
          ]),
        ),
        projectOf: (p) => p.project,
        beforeStart: (projectId) =>
          lockFree(lock).pipe(Effect.flatMap((free) => Effect.sync(() => seen.push(`hook ${projectId} free=${free}`)))),
        start: (picks) =>
          lockFree(lock).pipe(
            Effect.flatMap((free) => Effect.sync(() => seen.push(`start ${picks.map((p) => p.card).join("")} free=${free}`))),
          ),
        onHookFailure: Effect.void,
      });
    }),
  );
  // Each picked project's hook once, outside the lock, between the pick and the starts.
  expect(seen).toEqual(["pick free=false", "hook p free=true", "hook q free=true", "start abc free=false"]);
});

test("a slow hook does not hold another pass's pick (the lock is free while it waits)", async () => {
  const order: string[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const lock = yield* Semaphore.make(1);
      const gate = yield* Latch.make(false);
      const pass = (name: string, hook: Effect.Effect<void>) =>
        runDispatchPass<Pick, never>({
          lock,
          pick: Effect.sync(() => {
            order.push(`${name} pick`);
            return [{ card: name, project: "p" }];
          }),
          projectOf: (p) => p.project,
          beforeStart: () => hook,
          start: () => Effect.sync(() => void order.push(`${name} start`)),
          onHookFailure: Effect.void,
        });
      const slow = yield* pass("slow", gate.await).pipe(Effect.forkChild);
      yield* Effect.sleep(Duration.millis(10));
      // The second pass picks and starts while the first one's hook still waits.
      yield* pass("fast", Effect.void);
      yield* gate.open;
      yield* Fiber.join(slow);
    }),
  );
  expect(order).toEqual(["slow pick", "fast pick", "fast start", "slow start"]);
});

test("nothing picked: no hook, no start; a failing hook is logged and the start still happens", async () => {
  const seen: string[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const lock = yield* Semaphore.make(1);
      const base = {
        lock,
        projectOf: (p: Pick) => p.project,
        start: () => Effect.sync(() => void seen.push("start")),
        onHookFailure: Effect.sync(() => void seen.push("hook failed")),
      };
      yield* runDispatchPass<Pick, never>({ ...base, pick: Effect.succeed([]), beforeStart: () => Effect.sync(() => void seen.push("hook")) });
      yield* runDispatchPass<Pick, never>({ ...base, pick: Effect.succeed([{ card: "a", project: "p" }]), beforeStart: () => Effect.die("boom") });
    }),
  );
  expect(seen).toEqual(["hook failed", "start"]);
});
