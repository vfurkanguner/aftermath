import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "./client.js";
import * as Events from "./events.js";
import { skillUsesMigration } from "./migrations.js";
import * as Projects from "./projects.js";
import { usesSince } from "./skill-uses.js";

/** P8c: migration 0086's `skill_uses`, its trigger on `messages` and its back-fill. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const boot = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "skill-uses-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      const now = new Date().toISOString();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO threads (id, project_id, title, agent, model, permission_mode, created_at, updated_at)
        VALUES ('T1', ${project.id}, 't', 'claude', 'm', 'auto', ${now}, ${now})`;
      return yield* body;
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};
const call = (name: string, input: unknown, id: string) =>
  Events.append("T1", "turn-1", { type: "tool-call", toolCallId: id, name, input: input as never, parentToolCallId: null } as never);

test("a Skill tool call counts as a use of its skill; other tools do not", async () => {
  const uses = await boot(
    Effect.gen(function* () {
      yield* call("Skill", { skill: "code-review" }, "a");
      yield* call("Skill", { skill: "code-review" }, "b");
      yield* call("Skill", { command: "design:tokens" }, "c");
      yield* call("Bash", { command: "ls" }, "d");
      yield* call("Skill", { other: 1 }, "e");
      return yield* usesSince(Date.now() - 60_000);
    }),
  );
  expect(Object.fromEntries(uses)).toEqual({ "code-review": 2, "design:tokens": 1 });
});

test("uses older than the window are left out", async () => {
  const uses = await boot(
    Effect.gen(function* () {
      yield* call("Skill", { skill: "old" }, "a");
      return yield* usesSince(Date.now() + 60_000);
    }),
  );
  expect(uses.size).toBe(0);
});

test("the migration back-fills the uses already in chats, once", async () => {
  const uses = await boot(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // As before 0086: no table and no trigger, while chats already hold Skill calls.
      yield* sql`DROP TRIGGER messages_skill_use_ai`;
      yield* sql`DROP TABLE skill_uses`;
      yield* call("Skill", { skill: "release-notes" }, "a");
      yield* skillUsesMigration;
      // Running it again changes nothing.
      yield* skillUsesMigration;
      yield* call("Skill", { skill: "release-notes" }, "b");
      return yield* usesSince(Date.now() - 60_000);
    }),
  );
  expect(Object.fromEntries(uses)).toEqual({ "release-notes": 2 });
});
