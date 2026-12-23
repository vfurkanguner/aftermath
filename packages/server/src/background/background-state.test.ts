import { BACKGROUND_DEFAULTS, NOTHING_RUNNING } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { type ActiveThread, type BackgroundFacts, buildBackgroundState, watchBackgroundState } from "./background-state.js";

const thread = (threadId: string, patch: Partial<ActiveThread> = {}): ActiveThread => ({
  threadId,
  status: "running",
  projectId: "p",
  title: threadId,
  cardId: null,
  scheduled: false,
  ...patch,
});
const facts = (patch: Partial<BackgroundFacts> = {}): BackgroundFacts => ({
  threads: [],
  needsYouCards: [],
  cardRuns: 0,
  taskSlots: 0,
  terminals: 0,
  merging: false,
  jobs: 0,
  prefs: BACKGROUND_DEFAULTS,
  ...patch,
});

describe("buildBackgroundState", () => {
  test("nothing", () => {
    expect(buildBackgroundState(facts())).toEqual({ running: NOTHING_RUNNING, needsYou: 0, items: [], prefs: BACKGROUND_DEFAULTS });
  });
  test("a card's run and its own chat count once; a scheduled chat is a task", () => {
    const s = buildBackgroundState(
      facts({ cardRuns: 1, taskSlots: 1, merging: true, terminals: 2, jobs: 1, threads: [thread("a", { cardId: "c" }), thread("b"), thread("s", { scheduled: true })] }),
    );
    expect(s.running).toEqual({ cards: 1, chats: 1, tasks: 1, terminals: 2, merges: 1, jobs: 1 });
  });
  test("a chat waiting for the owner needs them, once with its card, and the list is capped", () => {
    const card = { title: "Card", projectId: "p", threadId: "a", cardId: "c" };
    const waiting = (id: string, patch: Partial<ActiveThread> = {}) => thread(id, { status: "awaiting-approval", ...patch });
    expect(buildBackgroundState(facts({ needsYouCards: [card], threads: [waiting("a", { cardId: "c" }), waiting("b")] }))).toMatchObject({
      needsYou: 2,
      items: [card, { title: "b", threadId: "b", cardId: null }],
    });
    const many = buildBackgroundState(facts({ threads: Array.from({ length: 7 }, (_, i) => waiting(`t${i}`)) }));
    expect([many.needsYou, many.items.length]).toEqual([7, 5]);
  });
});

test("posts at once, then only what changed, terminals included", async () => {
  let terminals = 0;
  const posted: number[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* watchBackgroundState({
        changes: Stream.never,
        polled: () => String(terminals),
        read: Effect.sync(() => buildBackgroundState(facts({ terminals }))),
        post: (s) => posted.push(s.running.terminals),
        log: () => Effect.void,
        coalesceMs: 1,
        pollMs: 5,
      });
      expect(posted).toEqual([0]);
      terminals = 1;
      yield* Effect.promise(() => expect.poll(() => posted).toEqual([0, 1]));
    }).pipe(Effect.scoped),
  );
});
