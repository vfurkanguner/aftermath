import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB_FILE } from "@aftermath/contracts";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Layer, Option } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "./client.js";
import { migrations } from "./migrations.js";
import * as Projects from "./projects.js";
import * as Threads from "./threads.js";

/** Agent import: migration 0037 (`outside_sessions`). */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "outside-sessions-schema-"));
  dirs.push(dir);
  return dir;
};

const boot = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const bootBefore0037 = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0037"));
  const layer = Layer.provideMerge(
    SqliteMigrator.layer({ loader: Migrator.fromRecord(earlier) }),
    SqliteClient.layer({ filename: join(dataDir, DB_FILE) }),
  );
  return Effect.runPromise(body.pipe(Effect.provide(layer), Effect.scoped, Effect.orDie));
};

test("0037_outside_sessions is the last migration, numbered without gaps", () => {
  const keys = Object.keys(migrations);
  expect(keys.at(-1)).toBe("0037_outside_sessions");
  keys.forEach((key, i) => expect(key.slice(0, 4)).toBe(String(i + 1).padStart(4, "0")));
});

test("existing threads and messages read as Aftermath's own; the migration runs again without change", async () => {
  const dir = freshDir();
  await bootBefore0037(
    dir,
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO threads (id, project_id, title, agent, model, permission_mode, created_at, updated_at)
        VALUES ('t1', ${project.id}, 't', 'claude', 'default', 'auto', '2026-01-01', '2026-01-01')`;
      yield* sql`INSERT INTO messages (thread_id, seq, turn_id, type, body, at)
        VALUES ('t1', 1, 'turn', 'notice', '{"type":"notice","text":"x"}', '2026-01-01')`;
    }),
  );
  await boot(
    dir,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [t] = yield* sql<{ readonly origin: string; readonly o: string | null }>`SELECT origin, origin_session_id AS o FROM threads`;
      expect(t).toEqual({ origin: "aftermath", o: null });
      const [m] = yield* sql<{ readonly imported: number }>`SELECT imported FROM messages`;
      expect(m?.imported).toBe(0);
      const row = yield* Threads.get("t1");
      expect(Option.getOrThrow(row).origin).toBeUndefined();
      expect(yield* Threads.linkedSessionIds()).toEqual(new Set());
    }),
  );
  // A second boot re-checks every column and adds nothing.
  await boot(dir, Effect.void);
});
