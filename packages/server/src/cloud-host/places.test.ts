import { Effect, Fiber } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { makePlaces } from "./places.js";

const setup = (limit: number | undefined) => {
  const state = { limit, resting: new Set<string>(), stopped: new Set<string>(), told: [] as string[], started: [] as string[] };
  const places = makePlaces({ limit: () => state.limit, resting: (t) => state.resting.has(t), everyMs: 5 });
  const start = (id: string) =>
    Effect.runFork(
      places
        .enter({ turnId: id, threadId: `t-${id}`, told: (n) => Effect.sync(() => void state.told.push(`${id}:${n}`)), waited: () => undefined, stopped: () => state.stopped.has(id) })
        .pipe(Effect.tap((ok) => Effect.sync(() => void (ok && state.started.push(id))))),
    );
  const settle = () => new Promise((r) => setTimeout(r, 40));
  return { state, places, start, settle };
};

describe("agents at once on a cloud host", () => {
  test("one too many waits, is told once, and starts in the order it came", async () => {
    const t = setup(2);
    for (const id of ["a", "b", "c", "d"]) t.start(id);
    await t.settle();
    expect(t.state.started).toEqual(["a", "b"]);
    expect(t.state.told).toEqual(["c:2", "d:2"]);
    t.places.leave("a");
    await t.settle();
    expect(t.state.started).toEqual(["a", "b", "c"]);
    // A turn that starts its agent again keeps its place.
    t.start("c");
    await t.settle();
    expect(t.state.started).toEqual(["a", "b", "c", "c"]);
  });

  test("one that waits for a person uses no place", async () => {
    const t = setup(1);
    t.start("a");
    t.start("b");
    await t.settle();
    t.state.resting.add("t-a");
    await t.settle();
    expect(t.state.started).toEqual(["a", "b"]);
  });

  test("stopped while it waits it never starts, and holds nobody back; without a limit all start", async () => {
    const t = setup(1);
    t.start("a");
    const b = t.start("b");
    t.start("c");
    await t.settle();
    t.state.stopped.add("b");
    expect(await Effect.runPromise(Fiber.join(b))).toBe(false);
    t.places.leave("a");
    await t.settle();
    expect(t.state.started).toEqual(["a", "c"]);
    t.start("d");
    t.state.limit = undefined;
    await t.settle();
    expect(t.state.started).toEqual(["a", "c", "d"]);
  });
});
