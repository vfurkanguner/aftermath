import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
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
