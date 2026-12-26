import type { DesignLiveState } from "@aftermath/contracts";
import { Effect, Fiber, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { type DesignLiveShape, makeDesignLive } from "./live.js";

const OWNER = { accountId: null, name: null, isOwner: true };
const BOB = { accountId: "bob", name: "Bob", isOwner: false };

/** Opens the design in a window; what it is told, as it comes. */
const open = (live: DesignLiveShape, id: string, connection: number, viewer: typeof OWNER | typeof BOB) =>
  Effect.gen(function* () {
    const told: DesignLiveState[] = [];
    const fiber = yield* Effect.forkChild(Stream.runForEach(live.watch(id, connection, viewer), (s) => Effect.sync(() => void told.push(s))));
    yield* Effect.sleep(20);
    return { told, now: () => told.at(-1)!, close: Fiber.interrupt(fiber) };
  });
const rest = Effect.sleep(20);
const run = <A>(body: Effect.Effect<A, unknown>) => Effect.runPromise(body.pipe(Effect.scoped));

test("each sees the others while they have it open, where they point and what they took", () =>
  run(
    Effect.gen(function* () {
      const live = makeDesignLive();
      yield* live.point("d", 1, { page: "p", x: 1, y: 2 }, []);
      expect(live.rooms(), "pointing alone makes nobody present").toBe(0);
      const a = yield* open(live, "d", 1, OWNER);
      const b = yield* open(live, "d", 2, BOB);
      const c = yield* open(live, "other", 3, BOB);
      expect(a.now().peers).toMatchObject([{ isOwner: false, name: "Bob", at: null }]);
      expect(b.now().peers).toMatchObject([{ isOwner: true, name: null }]);
      expect(c.now().peers).toEqual([]);
      yield* live.point("d", 2, { page: "p", x: 5, y: 6 }, ["cart"]);
      yield* rest;
      expect(a.now().peers).toMatchObject([{ at: { page: "p", x: 5, y: 6 }, screens: ["cart"] }]);
      expect(b.now().peers[0]!.at).toBeNull();
      yield* b.close;
      yield* rest;
      expect(a.now().peers).toEqual([]);
      yield* a.close;
      yield* c.close;
      expect(live.rooms()).toBe(0);
    }),
  ));

test("a window's own changes are no news to it; an agent shows where it drew, for a while", () =>
  run(
    Effect.gen(function* () {
      let clock = 0;
      const live = makeDesignLive(() => clock);
      const a = yield* open(live, "d", 1, OWNER);
      const b = yield* open(live, "d", 2, BOB);
      yield* live.own("d", 1, live.changed({ id: "d", by: null, screens: [] }));
      yield* rest;
      expect([a.now().foreign, b.now().foreign, b.now().changes]).toEqual([0, 1, 1]);
      yield* Effect.ignore(live.own("d", 1, Effect.fail("refused")));
      yield* live.changed({ id: "d", by: { agent: "codex", threadId: "t" }, screens: ["cart"] });
      yield* rest;
      expect([a.now().foreign, b.now().foreign]).toEqual([1, 2]);
      expect(a.now().peers.find((p) => p.agent === "codex")).toMatchObject({ key: "agent:t", at: null, screens: ["cart"] });
      clock = 60_000;
      expect(live.peers("d").map((p) => p.agent)).toEqual([null, null]);
      yield* a.close;
      yield* b.close;
    }),
  ));
