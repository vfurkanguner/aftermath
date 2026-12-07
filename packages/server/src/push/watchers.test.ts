import { Effect, Fiber, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { makeThreadWatchers, WATCH_SILENCE_MS } from "./watchers.js";

/** A stream that stays open until interrupted, like a live `SubscribeThread`. */
const live = Stream.never;

test("a phone watches a thread while its stream is open and its socket keeps talking", async () => {
  let now = 1_000_000;
  const watchers = makeThreadWatchers(() => now);
  const fiber = Effect.runFork(Stream.runDrain(watchers.track("phone", "t1", live)));
  await Effect.runPromise(Effect.yieldNow);
  expect(watchers.isWatching("phone", "t1")).toBe(true);
  expect(watchers.isWatching("phone", "t2")).toBe(false);
  expect(watchers.isWatching("other", "t1")).toBe(false);

  // Its pings keep it watching.
  now += WATCH_SILENCE_MS - 1;
  watchers.heard("phone");
  now += WATCH_SILENCE_MS - 1;
  expect(watchers.isWatching("phone", "t1")).toBe(true);

  // Locked: the socket stays open but goes silent, and the phone stops counting as watching.
  now += 2;
  expect(watchers.isWatching("phone", "t1")).toBe(false);
  // Back (it pings again): watching again.
  watchers.heard("phone");
  expect(watchers.isWatching("phone", "t1")).toBe(true);

  // The stream ends: not watching, and its clock is forgotten.
  await Effect.runPromise(Fiber.interrupt(fiber));
  expect(watchers.isWatching("phone", "t1")).toBe(false);
  expect(watchers.stats()).toBe(0);
});

test("bytes from a device with no open stream do not make it a watcher", () => {
  const watchers = makeThreadWatchers(() => 0);
  watchers.heard("phone");
  expect(watchers.isWatching("phone", "t1")).toBe(false);
});
