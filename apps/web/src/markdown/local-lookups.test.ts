import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

/*
 * The lookup batcher: answers are kept; a failed call (offline, refused) is not asked again on
 * every re-render, only after its backoff, which doubles up to a cap.
 */

vi.mock("@/data/connection", () => ({ call: async () => ({ ok: false, error: "Disconnected" }), onConnected: () => () => undefined }));

const { batcher, RETRY_FIRST_MS, RETRY_MAX_MS } = await import("./local-lookups");

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Lets the batch timer fire and the call's promise settle. */
const settle = async () => {
  await vi.advanceTimersByTimeAsync(20);
};

test("a failed call is not repeated on each render, and nothing re-renders for it", async () => {
  const ask = vi.fn(async () => null);
  const answered = vi.fn();
  const b = batcher<boolean>(ask, answered);
  b.want("g", ["a"]);
  await settle();
  expect(ask).toHaveBeenCalledTimes(1);
  expect(answered).not.toHaveBeenCalled();
  // Renders during the backoff ask nothing.
  for (let i = 0; i < 50; i += 1) b.want("g", ["a"]);
  await settle();
  expect(ask).toHaveBeenCalledTimes(1);
  // After it, once; the next wait is doubled.
  await vi.advanceTimersByTimeAsync(RETRY_FIRST_MS);
  b.want("g", ["a"]);
  await settle();
  expect(ask).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(RETRY_FIRST_MS);
  b.want("g", ["a"]);
  await settle();
  expect(ask).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(RETRY_FIRST_MS);
  b.want("g", ["a"]);
  await settle();
  expect(ask).toHaveBeenCalledTimes(3);
});

test("the backoff is capped, cleared by a reconnection, and an answer is kept", async () => {
  let up = false;
  const ask = vi.fn(async (_g: string, keys: string[]) => (up ? new Map(keys.map((k) => [k, true])) : null));
  const answered = vi.fn();
  const b = batcher<boolean>(ask, answered);
  for (let i = 0; i < 10; i += 1) {
    b.want("g", ["a"]);
    await settle();
    await vi.advanceTimersByTimeAsync(RETRY_MAX_MS);
  }
  expect(ask).toHaveBeenCalledTimes(10);
  b.want("g", ["a"]);
  await settle();
  const calls = ask.mock.calls.length;
  up = true;
  b.clearFailures();
  b.want("g", ["a"]);
  await settle();
  expect(ask).toHaveBeenCalledTimes(calls + 1);
  expect(b.get("g", "a")).toBe(true);
  expect(answered).toHaveBeenCalledTimes(1);
  b.want("g", ["a"]);
  await settle();
  expect(ask).toHaveBeenCalledTimes(calls + 1);
});
