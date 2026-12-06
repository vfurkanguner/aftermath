import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardRuns from "./card-runs.js";
import * as Cards from "./cards.js";
import { dbLayer } from "./client.js";
import * as Projects from "./projects.js";
import * as Threads from "./threads.js";

/** `Cards.followRootAccount`: a root chat's cards (its own and its card chats') take its new account. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const boot = <A>(body: Effect.Effect<A, never, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "card-account-follow-"));
  dirs.push(dir);
  return Effect.runPromise(body.pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie));
};

const OLD = "claude-default";
const NEXT = "acc-next";

test("moves the cards a root chat or its card chats made; no other card", async () => {
  const out = await boot(
    Effect.gen(function* () {
      const p = yield* Projects.insertOrGet({ name: "p", path: "/tmp/p" });
      const thread = (id: string, parentThreadId: string | null = null) =>
        Threads.insert({ id, projectId: p.id, title: id, agent: "claude", model: "m", permissionMode: "auto", accountId: OLD, parentThreadId });
      const card = (id: string, rank: string, createdBy: string | null) =>
        Cards.insert({
          id,
          projectId: p.id,
          column: "todo",
          rank,
          title: id,
          description: "",
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: OLD,
          ...(createdBy === null ? {} : { createdBy: { runId: null, threadId: createdBy, agent: "claude" as const } }),
        });
      yield* thread("root");
      yield* thread("root-card-chat", "root");
      yield* thread("other-root");
      yield* card("by-root", "a0", "root");
      yield* card("by-card-chat", "a1", "root-card-chat");
      yield* card("by-other", "a2", "other-root");
      yield* card("by-owner", "a3", null);
      const moved = (yield* Cards.followRootAccount("root", NEXT)).map((c) => c.id).sort();
      const again = yield* Cards.followRootAccount("root", NEXT);
      const accounts: Record<string, string> = {};
      for (const id of ["by-root", "by-card-chat", "by-other", "by-owner"]) {
        const row = yield* Cards.get(id);
        accounts[id] = row._tag === "Some" ? row.value.accountId : "missing";
      }
      return { moved, again, accounts };
    }),
  );
  expect(out.accounts).toEqual({ "by-root": NEXT, "by-card-chat": NEXT, "by-other": OLD, "by-owner": OLD });
  expect(out.moved).toEqual(["by-card-chat", "by-root"]);
  // Nothing left to move: no card is reported again.
  expect(out.again).toEqual([]);
});

/** A card chat's own picker move (`setChatAccount`) runs the same rule on that chat: only its cards. */
test("on a card chat: moves the cards that card chat made, not its root's", async () => {
  const accounts = await boot(
    Effect.gen(function* () {
      const p = yield* Projects.insertOrGet({ name: "p", path: "/tmp/p" });
      const thread = (id: string, parentThreadId: string | null = null) =>
        Threads.insert({ id, projectId: p.id, title: id, agent: "claude", model: "m", permissionMode: "auto", accountId: OLD, parentThreadId });
      const card = (id: string, rank: string, createdBy: string) =>
        Cards.insert({
          id,
          projectId: p.id,
          column: "todo",
          rank,
          title: id,
          description: "",
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: OLD,
          createdBy: { runId: null, threadId: createdBy, agent: "claude" as const },
        });
      yield* thread("root");
      yield* thread("card-chat", "root");
      yield* card("by-root", "a0", "root");
      yield* card("by-card-chat", "a1", "card-chat");
      yield* Cards.followRootAccount("card-chat", NEXT);
      const out: Record<string, string> = {};
      for (const id of ["by-root", "by-card-chat"]) {
        const row = yield* Cards.get(id);
        out[id] = row._tag === "Some" ? row.value.accountId : "missing";
      }
      return out;
    }),
  );
  expect(accounts).toEqual({ "by-root": OLD, "by-card-chat": NEXT });
});

/**
 * The move set: every chat of a root chat's cards (card thread, each run's own thread, a sub-chat
 * under a card thread) whose account is not its card's, and the card a chat belongs to.
 */
test("the chats of a root chat's cards still on another account; no other chat", async () => {
  const out = await boot(
    Effect.gen(function* () {
      const p = yield* Projects.insertOrGet({ name: "p", path: "/tmp/p" });
      const thread = (id: string, parentThreadId: string | null = null, accountId = OLD) =>
        Threads.insert({ id, projectId: p.id, title: id, agent: "claude", model: "m", permissionMode: "auto", accountId, parentThreadId });
      const card = (id: string, rank: string, createdBy: string | null) =>
        Cards.insert({
          id,
          projectId: p.id,
          column: "in_progress",
          rank,
          title: id,
          description: "",
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: OLD,
          ...(createdBy === null ? {} : { createdBy: { runId: null, threadId: createdBy, agent: "claude" as const } }),
        });
      const run = (id: string, cardId: string, kind: "review" | "test" | "setup", threadId: string) =>
        Effect.gen(function* () {
          yield* CardRuns.insert({
            id,
            cardId,
            kind,
            state: "completed",
            fromColumn: null,
            fromRank: null,
            titleSnapshot: cardId,
            descriptionSnapshot: "",
            contentRev: 0,
          });
          yield* CardRuns.setState(id, "completed", "completed", { threadId });
        });
      yield* thread("root");
      yield* thread("other-root");
      yield* card("u2", "a0", "root");
      yield* card("u7", "a1", "root");
      yield* card("by-other", "a2", "other-root");
      // U2: its card thread, a review run's thread, a test run's thread and a sub-chat.
      yield* thread("u2-chat", "root");
      yield* Cards.setThread("u2", "u2-chat");
      yield* thread("u2-review");
      yield* run("u2-r1", "u2", "review", "u2-review");
      yield* thread("u2-test");
      yield* run("u2-r2", "u2", "test", "u2-test");
      yield* thread("u2-sub", "u2-chat");
      // U7: its card thread is already on the new account (moved by an earlier run).
      yield* thread("u7-chat", "root", NEXT);
      yield* Cards.setThread("u7", "u7-chat");
      yield* thread("other-chat", "other-root");
      yield* Cards.setThread("by-other", "other-chat");

      const before = yield* Cards.strayChatsOfRoot("root");
      yield* Cards.followRootAccount("root", NEXT);
      const after = (yield* Cards.strayChatsOfRoot("root")).map((c) => `${c.cardId}:${c.threadId}:${c.accountId}`);
      // As the move does: each stray chat to its card's account; then nothing is left.
      for (const c of yield* Cards.strayChatsOfRoot("root")) yield* Threads.setAccount(c.threadId, c.accountId);
      const done = yield* Cards.strayChatsOfRoot("root");
      const ofCard = (yield* Cards.strayChatsOfCard("by-other")).length;
      const cardOf = {} as Record<string, string | null>;
      for (const id of ["u2-chat", "u2-review", "u2-test", "u2-sub", "root", "other-chat"]) {
        const hit = yield* Cards.cardOfChat(id);
        cardOf[id] = hit._tag === "Some" ? `${hit.value.cardId}:${hit.value.accountId}` : null;
      }
      return { before, after, done, ofCard, cardOf };
    }),
  );
  // Before the move: only U7's chat differs from its (old) card account.
  expect(out.before.map((c) => c.threadId)).toEqual(["u7-chat"]);
  expect(out.after).toEqual([
    `u2:u2-chat:${NEXT}`,
    `u2:u2-review:${NEXT}`,
    `u2:u2-sub:${NEXT}`,
    `u2:u2-test:${NEXT}`,
  ]);
  expect(out.done).toEqual([]);
  // Another root chat's card is not in the set (its chat keeps its card's account).
  expect(out.ofCard).toBe(0);
  expect(out.cardOf).toEqual({
    "u2-chat": `u2:${NEXT}`,
    "u2-review": `u2:${NEXT}`,
    "u2-test": `u2:${NEXT}`,
    "u2-sub": `u2:${NEXT}`,
    root: null,
    "other-chat": `by-other:${OLD}`,
  });
});

test("a card chat's own move: the card takes the account, then its other chats are the stray ones", async () => {
  const out = await boot(
    Effect.gen(function* () {
      const p = yield* Projects.insertOrGet({ name: "p", path: "/tmp/p" });
      const thread = (id: string) =>
        Threads.insert({ id, projectId: p.id, title: id, agent: "claude", model: "m", permissionMode: "auto", accountId: OLD, parentThreadId: null });
      yield* Cards.insert({
        id: "c",
        projectId: p.id,
        column: "review",
        rank: "a0",
        title: "c",
        description: "",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: OLD,
      });
      yield* thread("c-chat");
      yield* Cards.setThread("c", "c-chat");
      yield* thread("c-review");
      yield* CardRuns.insert({
        id: "r",
        cardId: "c",
        kind: "review",
        state: "completed",
        fromColumn: null,
        fromRank: null,
        titleSnapshot: "c",
        descriptionSnapshot: "",
        contentRev: 0,
      });
      yield* CardRuns.setState("r", "completed", "completed", { threadId: "c-review" });
      // The picker moved the review chat itself first.
      yield* Threads.setAccount("c-review", NEXT);
      const changed = yield* Cards.setAccount("c", NEXT);
      const again = yield* Cards.setAccount("c", NEXT);
      const stray = (yield* Cards.strayChatsOfCard("c")).map((c) => `${c.threadId}:${c.accountId}`);
      return { changed, again, stray };
    }),
  );
  expect(out.changed).toBe(true);
  expect(out.again).toBe(false);
  expect(out.stray).toEqual([`c-chat:${NEXT}`]);
});
