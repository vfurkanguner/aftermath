import { OWNER_VIEWER, type Viewer } from "@aftermath/contracts";
import { Effect, Fiber, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { type PresenceEntry, Presence, presenceLayer, viewersOf } from "./presence.js";

/** Cloud 4b (presence): who views which chat, card and board, narrowed to one project. */

const ada: Viewer = { accountId: "r-ada", name: "Ada", isOwner: false };
const bob: Viewer = { accountId: "r-bob", name: "Bob", isOwner: false };

const entry = (viewer: Viewer, p: { threads?: string[]; cards?: string[]; boards?: string[] }): PresenceEntry => ({
  viewer,
  threadIds: new Set(p.threads ?? []),
  cardIds: new Set(p.cards ?? []),
  boardProjectIds: new Set(p.boards ?? []),
});

const threadProject = new Map([
  ["t-web", "web"],
  ["t-web-2", "web"],
  ["t-api", "api"],
]);
const cardProject = new Map([
  ["c-web", "web"],
  ["c-api", "api"],
]);

test("only the project's chats, cards and board count: a viewer of another project never appears", () => {
  const entries = [
    entry(ada, { threads: ["t-web"], cards: ["c-web"] }),
    // Bob looks only at project api: his name never reaches a project web watcher.
    entry(bob, { threads: ["t-api"], cards: ["c-api"], boards: ["api"] }),
    entry(OWNER_VIEWER, { boards: ["web"], threads: ["t-web-2"] }),
  ];
  const web = viewersOf("web", entries, threadProject, cardProject);
  expect(web).toEqual({
    projectId: "web",
    people: [OWNER_VIEWER, ada],
    threads: [
      { threadId: "t-web", viewers: [ada] },
      { threadId: "t-web-2", viewers: [OWNER_VIEWER] },
    ],
    cards: [{ cardId: "c-web", viewers: [ada] }],
  });
  expect(JSON.stringify(web)).not.toContain("Bob");
  const api = viewersOf("api", entries, threadProject, cardProject);
  expect(api.people).toEqual([bob]);
  expect(JSON.stringify(api)).not.toContain("Ada");
});

test("an id the host does not know belongs to no project; one person's windows count once", () => {
  const entries = [
    entry(ada, { threads: ["t-web", "t-unknown"], cards: ["c-unknown"] }),
    entry(ada, { threads: ["t-web"] }),
    entry(OWNER_VIEWER, { threads: ["t-web"] }),
    entry(OWNER_VIEWER, { threads: ["t-web"] }),
  ];
  const web = viewersOf("web", entries, threadProject, cardProject);
  expect(web.people).toEqual([OWNER_VIEWER, ada]);
  expect(web.threads).toEqual([{ threadId: "t-web", viewers: [OWNER_VIEWER, ada] }]);
  expect(web.cards).toEqual([]);
});

test("reports hold their viewer; ticks fire once now and on each change; a dropped connection leaves", async () => {
  const out = await Effect.runPromise(
    Effect.gen(function* () {
      const presence = yield* Presence;
      const seen: number[] = [];
      const fiber = yield* presence.ticks.pipe(
        Stream.take(3),
        Stream.runForEach(() => Effect.sync(() => seen.push(presence.snapshot().length))),
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* presence.report(1, { threadIds: ["t-web"], cardIds: ["c-web"] }, ada);
      // The same report again is no change.
      yield* presence.report(1, { threadIds: ["t-web"], cardIds: ["c-web"] }, ada);
      yield* Effect.yieldNow;
      const held = presence.snapshot();
      // A bare thread list (this Mac's own window) is the owner's.
      yield* presence.report(2, ["t-api"]);
      yield* Effect.yieldNow;
      const both = presence.snapshot().map((e) => e.viewer);
      const visible = presence.isVisible("t-api");
      yield* Fiber.join(fiber);
      yield* presence.drop(1);
      return { seen, held, both, visible, after: presence.snapshot().map((e) => e.viewer) };
    }).pipe(Effect.provide(presenceLayer), Effect.scoped),
  );
  expect(out.seen[0]).toBe(0);
  expect(out.seen.length).toBe(3);
  expect(out.held).toHaveLength(1);
  expect(out.held[0]!.viewer).toEqual(ada);
  expect([...out.held[0]!.cardIds]).toEqual(["c-web"]);
  expect(out.both).toEqual([ada, OWNER_VIEWER]);
  expect(out.visible).toBe(true);
  expect(out.after).toEqual([OWNER_VIEWER]);
});
