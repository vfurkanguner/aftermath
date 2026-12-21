import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { CREATOR_NOTES_HEADING, CREATOR_REPORT_PREFIX, makeCreatorNotices } from "./creator-notice.js";

/*
 * AFT-602: a card's notice reaches the chat that created it: posted there, and its agent woken
 * (an idle owner chat gets a short turn; a busy chat, or a card's own chat, its next turn's note).
 */

const setup = (o: { creators: Record<string, string | null>; busy?: Set<string>; cardThreads?: Set<string>; wakes?: boolean }) => {
  const posted: string[] = [];
  const woken: string[] = [];
  const notices = makeCreatorNotices({
    creatorOf: (cardId) => Effect.succeed(o.creators[cardId] ?? null),
    post: (threadId, line) => Effect.sync(() => void posted.push(`${threadId}: ${line}`)),
    idle: (threadId) => !(o.busy?.has(threadId) ?? false),
    isCardThread: (threadId) => Effect.succeed(o.cardThreads?.has(threadId) ?? false),
    wakes: () => o.wakes ?? true,
    wake: (threadId, message) => Effect.sync(() => void woken.push(`${threadId}: ${message}`)),
    log: () => Effect.void,
  });
  return { posted, woken, notices };
};

test("an idle creating chat gets the line and a short turn that reports it", async () => {
  const { posted, woken, notices } = setup({ creators: { c1: "owner-chat" } });
  await Effect.runPromise(notices.notice("c1", "Card AFT-1 “Fix it” merged."));
  expect(posted).toEqual(["owner-chat: [Aftermath board] Card AFT-1 “Fix it” merged."]);
  expect(woken).toEqual([`owner-chat: ${CREATOR_REPORT_PREFIX}\n\n[Aftermath board] Card AFT-1 “Fix it” merged.`]);
  expect(notices.takeNote("owner-chat")).toBeNull();
});

test("a busy chat, or a card's own chat, is told on its next turn, once", async () => {
  const busy = new Set(["owner-chat"]);
  const { posted, woken, notices } = setup({ creators: { c1: "owner-chat", c2: "owner-chat", c3: "card-chat" }, busy, cardThreads: new Set(["card-chat"]) });
  await Effect.runPromise(notices.notice("c1", "Card “A” needs the owner: Tests failed."));
  await Effect.runPromise(notices.notice("c2", "Card “B” is held: its merge is held."));
  await Effect.runPromise(notices.notice("c3", "Card “C” merged."));
  expect(posted).toHaveLength(3);
  expect(woken).toEqual([]);
  expect(notices.takeNote("owner-chat")).toBe(
    `${CREATOR_NOTES_HEADING}\n- [Aftermath board] Card “A” needs the owner: Tests failed.\n- [Aftermath board] Card “B” is held: its merge is held.`,
  );
  expect(notices.takeNote("owner-chat")).toBeNull();
  expect(notices.takeNote("card-chat")).toContain("Card “C” merged.");
});

test("AFT-614: with Report finished jobs off, an idle chat gets the line and a note for its next turn, no turn", async () => {
  const { posted, woken, notices } = setup({ creators: { c1: "owner-chat" }, wakes: false });
  await Effect.runPromise(notices.notice("c1", "Card AFT-1 “Fix it” merged."));
  expect(posted).toEqual(["owner-chat: [Aftermath board] Card AFT-1 “Fix it” merged."]);
  expect(woken).toEqual([]);
  expect(notices.takeNote("owner-chat")).toContain("Card AFT-1 “Fix it” merged.");
});

test("a card with no creating chat tells no one", async () => {
  const { posted, woken, notices } = setup({ creators: { c1: null } });
  await Effect.runPromise(notices.notice("c1", "Card “A” merged."));
  await Effect.runPromise(notices.notice("unknown", "Card “B” merged."));
  expect(posted).toEqual([]);
  expect(woken).toEqual([]);
});

test("a failed delivery is logged, never thrown into the board watcher", async () => {
  const logged: string[] = [];
  const notices = makeCreatorNotices({
    creatorOf: () => Effect.fail(new Error("db")),
    post: () => Effect.void,
    idle: () => true,
    isCardThread: () => Effect.succeed(false),
    wakes: () => true,
    wake: () => Effect.void,
    log: (line) => Effect.sync(() => void logged.push(line)),
  });
  await Effect.runPromise(notices.notice("c1", "x"));
  expect(logged).toEqual(["card c1 creator notice not delivered"]);
});
