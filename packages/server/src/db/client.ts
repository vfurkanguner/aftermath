import { join } from "node:path";
import { DB_FILE } from "@aftermath/contracts";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Layer } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { ServerStartError } from "../config.js";
import { migrations } from "./migrations.js";

export { DB_FILE };
/**
 * After a checkpoint the WAL file is cut back to at most this many bytes. Without it the `-wal`
 * file keeps its largest size ever (a seeding or upgrade burst) for the life of the database.
 */
export const JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

// WAL stays on (the client default). Foreign keys are switched on at connect, before
// the migrator opens any transaction (the pragma is a no-op inside one). `synchronous = NORMAL`
// under WAL fsyncs at checkpoints, not on every commit: a crash of the app or the process never
// loses a committed append; only a power cut or OS crash can drop the last few commits, and the
// database stays consistent (owner-accepted trade for append latency).
const connectionPragmas = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;
    yield* sql`PRAGMA synchronous = NORMAL`;
    yield* sql.unsafe(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES}`);
  }),
);

/** effect/sql's default migrations table (`Migrator.make`'s `table`). */
const MIGRATIONS_TABLE = "effect_sql_migrations";
/** `fromRecord` takes a migration's id from its key's leading digits (`0008_name` is 8). */
const MIGRATION_KEY = /^(\d+)_/;
const SCHEMA_NEWER = "schema-newer: this data was written by a newer Aftermath";

/** The highest migration id this binary knows. */
export const KNOWN_MIGRATION_ID = Math.max(
  ...Object.keys(migrations).map((key) => Number(MIGRATION_KEY.exec(key)?.[1] ?? 0)),
);

/**
 * Runs before the migrator: a database whose recorded migrations go past what this binary knows
 * was written by a newer build (a downgrade). It is never migrated or opened further. An empty
 * database (no migrations table yet) passes, and the migrator then runs every migration.
 */
const schemaGuard = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${MIGRATIONS_TABLE}`;
    if (tables.length === 0) return;
    const rows = yield* sql<{ readonly top: number | null }>`
      SELECT max(migration_id) AS top FROM ${sql(MIGRATIONS_TABLE)}`;
    const top = rows[0]?.top ?? null;
    if (top !== null && Number(top) > KNOWN_MIGRATION_ID) {
      return yield* Effect.fail(new ServerStartError({ message: SCHEMA_NEWER }));
    }
  }),
);

export const dbLayer = (
  dataDir: string,
): Layer.Layer<SqlClient.SqlClient, SqlError | Migrator.MigrationError | ServerStartError> => {
  const connected = Layer.provideMerge(
    connectionPragmas,
    SqliteClient.layer({ filename: join(dataDir, DB_FILE) }),
  );
  const guarded = Layer.provideMerge(schemaGuard, connected);
  return Layer.provideMerge(
    SqliteMigrator.layer({ loader: Migrator.fromRecord(migrations) }),
    guarded,
  );
};
