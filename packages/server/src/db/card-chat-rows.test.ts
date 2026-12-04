import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BoardColumn } from "@aftermath/contracts";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as Cards from "./cards.js";
import { dbLayer } from "./client.js";
import * as Projects from "./projects.js";

/** `Cards.cardChatRows`: the card chats' cards and the queue's columns, in board order; nothing else. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const boot = <A>(body: Effect.Effect<A, never, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "card-chat-rows-"));
  dirs.push(dir);
  return Effect.runPromise(body.pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie));
};

const card = (projectId: string, id: string, column: BoardColumn, rank: string) =>
  Cards.insert({
    id,
    projectId,
    column,
    rank,
    title: id,
    description: "",
    agent: "claude",
    model: "m",
    permissionMode: "auto",
    accountId: "claude-default",
  });

test("reads the named cards and every In progress and Review card, in board order; no other card", async () => {
  const ids = await boot(
    Effect.gen(function* () {
      const p = yield* Projects.insertOrGet({ name: "p", path: "/tmp/p" });
      const other = yield* Projects.insertOrGet({ name: "o", path: "/tmp/o" });
      yield* card(p.id, "done-chat", "done", "a0");
      yield* card(p.id, "done-plain", "done", "a1");
      yield* card(p.id, "todo-plain", "todo", "a0");
      yield* card(p.id, "review-1", "review", "a0");
      yield* card(p.id, "ip-2", "in_progress", "a1");
      yield* card(p.id, "ip-1", "in_progress", "a0");
      yield* card(other.id, "elsewhere", "in_progress", "a0");
      const named = yield* Cards.cardChatRows(p.id, ["done-chat", "ip-2", "elsewhere"]);
      const none = yield* Cards.cardChatRows(p.id, []);
      return { named: named.map((c) => c.id), none: none.map((c) => c.id) };
    }),
  );
  expect(ids.named).toEqual(["ip-1", "ip-2", "review-1", "done-chat"]);
  expect(ids.none).toEqual(["ip-1", "ip-2", "review-1"]);
});
