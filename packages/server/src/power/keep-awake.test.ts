import type { KeepAwakeMode, SERVER_TO_SHELL } from "@aftermath/contracts";
import { Effect, Fiber, PubSub, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { keepAwakeLoop, wantsAwake } from "./keep-awake.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("the decision: always, while working, never", () => {
  expect(wantsAwake("always", false)).toBe(true);
  expect(wantsAwake("while-working", true)).toBe(true);
  expect(wantsAwake("while-working", false)).toBe(false);
  expect(wantsAwake("off", true)).toBe(false);
});

test("awake while working, asleep a grace after, at once when turned off, and released at the end", async () => {
  let mode: KeepAwakeMode = "while-working";
  let working = false;
  const posts: boolean[] = [];
  const published: boolean[] = [];
  const program = Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<void>();
    const nudge = () => Effect.runSync(PubSub.publish(changes, undefined));
    const fiber = yield* keepAwakeLoop({
      mode: () => mode,
      working: () => working,
      changes: Stream.fromPubSub(changes),
      post: (m: SERVER_TO_SHELL) => {
        if (m.type === "keep-awake") posts.push(m.on);
      },
      publish: (on) => Effect.sync(() => void published.push(on)),
      graceMs: 80,
      pollMs: 60_000,
    }).pipe(Effect.forkDetach);
    const step = (f: () => void, wait = 20) => Effect.promise(async () => {
      f();
      nudge();
      await sleep(wait);
    });
    yield* step(() => {}); // idle: nothing
    yield* step(() => (working = true)); // a turn starts: awake
    yield* step(() => (working = false), 30); // it ends: still awake within the grace
    const duringGrace = [...posts];
    yield* Effect.promise(() => sleep(100)); // past the grace: asleep
    const afterGrace = [...posts];
    yield* step(() => (mode = "always")); // always: awake at once
    yield* step(() => (mode = "off")); // off: asleep at once, no grace
    const afterOff = [...posts];
    yield* step(() => (mode = "always"));
    yield* Fiber.interrupt(fiber); // the server ends: released
    return { duringGrace, afterGrace, afterOff };
  });
  const r = await Effect.runPromise(program);
  expect(r.duringGrace).toEqual([true]);
  expect(r.afterGrace).toEqual([true, false]);
  expect(r.afterOff).toEqual([true, false, true, false]);
  expect(posts).toEqual([true, false, true, false, true, false]);
  expect(published).toEqual(posts);
});
