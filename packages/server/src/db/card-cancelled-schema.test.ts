import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB_FILE } from "@aftermath/contracts";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Layer, Option } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as Cards from "./cards.js";
import { dbLayer } from "./client.js";
import { migrations } from "./migrations.js";
import * as Projects from "./projects.js";

/** 2026-12-07: migration 0045 (`card_cancelled`) and a cancelled card kept out of the merge queue. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "card-cancelled-schema-"));
  dirs.push(dir);
  return dir;
};

const boot = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const bootBefore0045 = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0045"));
  const layer = Layer.provideMerge(
    SqliteMigrator.layer({ loader: Migrator.fromRecord(earlier) }),
    SqliteClient.layer({ filename: join(dataDir, DB_FILE) }),
  );
  return Effect.runPromise(body.pipe(Effect.provide(layer), Effect.scoped, Effect.orDie));
};

const seedCard = (dataDir: string, column: "merge" | "done" | "backlog", id = "card-1") =>
  Effect.gen(function* () {
    const project = yield* Projects.insertOrGet({ name: "p", path: join(dataDir, "proj") });
    // Raw SQL: `Cards.insert` reads back columns later migrations add (0051's).
    const sql = yield* SqlClient.SqlClient;
    const now = new Date().toISOString();
    yield* sql`INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode, account_id, created_at, updated_at)
      VALUES (${id}, ${project.id}, ${column}, 'a0', 't', '', 'claude', 'm', 'auto', 'claude-default', ${now}, ${now})`;
    return id;
  });

const read = (id: string) => Cards.get(id).pipe(Effect.map(Option.getOrThrow));

test("0045_card_cancelled is in the list, numbered without gaps", () => {
  const keys = Object.keys(migrations);
  expect(keys[44]).toBe("0045_card_cancelled");
  keys.forEach((key, i) => expect(key.slice(0, 4)).toBe(String(i + 1).padStart(4, "0")));
});

test("before 0045 a card cannot be cancelled; after it, existing cards are kept and can be", async () => {
  const dir = freshDir();
  await bootBefore0045(
    dir,
    Effect.gen(function* () {
      const id = yield* seedCard(dir, "backlog");
      yield* Cards.setAttention(id, "harness-error", "h");
      const refused = yield* Effect.exit(Cards.setAttention(id, "cancelled", "c"));
      expect(refused._tag).toBe("Failure");
    }),
  );
  await boot(
    dir,
    Effect.gen(function* () {
      expect(yield* read("card-1")).toMatchObject({ attention: "harness-error", lastError: "h" });
      yield* Cards.setAttention("card-1", "cancelled", "c");
      expect(yield* read("card-1")).toMatchObject({ attention: "cancelled", lastError: "c" });
      // Run again: nothing changes.
      yield* migrations["0045_card_cancelled"];
      expect(yield* read("card-1")).toMatchObject({ attention: "cancelled", lastError: "c" });
    }),
  );
});

test("a cancelled card in Merge is never queued for merge; once the mark goes it is", async () => {
  const dir = freshDir();
  await boot(
    dir,
    Effect.gen(function* () {
      const id = yield* seedCard(dir, "merge");
      yield* Cards.setAttention(id, "cancelled", "c");
      expect(yield* Cards.enqueueMerge(id, "owner")).toBe(false);
      expect(yield* Cards.enqueueMerge(id, "pipeline")).toBe(false);
      expect((yield* read(id)).mergeState).toBeNull();
      // The owner's move clears `cancelled` (the engine); then Merge joins the queue as before.
      yield* Cards.setAttention(id, null, null);
      expect(yield* Cards.enqueueMerge(id, "owner")).toBe(true);
      expect((yield* read(id)).mergeState).toBe("queued");
    }),
  );
});
