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

/** 64 MB SQLite page cache (negative = kibibytes). */
export const CACHE_SIZE_KIB = -64_000;
/** 256 MB memory-mapped I/O window for SQLite page reads. */
export const MMAP_SIZE_BYTES = 268_435_456;
/** Prepared statement cache capacity (avoids thrashing across 80+ distinct queries). */
export const PREPARE_CACHE_SIZE = 1_000;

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
    yield* sql.unsafe(`PRAGMA cache_size = ${CACHE_SIZE_KIB}`);
    yield* sql.unsafe(`PRAGMA mmap_size = ${MMAP_SIZE_BYTES}`);
    yield* sql`PRAGMA temp_store = MEMORY`;
  }),
);

/** Run `PRAGMA optimize = 0x10002` ONLY after `schemaGuard` passes and all migrations finish. */
const postMigrationOptimize = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA optimize = 0x10002`.pipe(Effect.catchCause(() => Effect.void));
  }),
);

/** effect/sql's default migrations table (`Migrator.make`'s `table`). */
const MIGRATIONS_TABLE = "effect_sql_migrations";
/** `fromRecord` takes a migration's id from its key's leading digits (`0008_name` is 8). */
const MIGRATION_KEY = /^(\d+)_/;
const SCHEMA_NEWER = "schema-newer: this data was written by a newer Aftermath";

/** Every migration id this binary knows. */
const KNOWN_MIGRATION_IDS: ReadonlySet<number> = new Set(
  Object.keys(migrations).map((key) => Number(MIGRATION_KEY.exec(key)?.[1] ?? 0)),
);
/** The highest migration id this binary knows. */
export const KNOWN_MIGRATION_ID = Math.max(...KNOWN_MIGRATION_IDS);

/**
 * Runs before the migrator: a database that records any migration id this binary does not know
 * (review P10-M8: not only one past the newest, any id outside the known set) was written by a
 * newer or different build, so a downgrade. It is never migrated or opened further. An empty
 * database (no migrations table yet) passes, and the migrator then runs every migration.
 */
const schemaGuard = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${MIGRATIONS_TABLE}`;
    if (tables.length === 0) return;
    const rows = yield* sql<{ readonly id: number }>`
      SELECT migration_id AS id FROM ${sql(MIGRATIONS_TABLE)}`;
    if (rows.some((row) => !KNOWN_MIGRATION_IDS.has(Number(row.id)))) {
      return yield* Effect.fail(new ServerStartError({ message: SCHEMA_NEWER }));
    }
  }),
);

export const dbLayer = (
  dataDir: string,
): Layer.Layer<SqlClient.SqlClient, SqlError | Migrator.MigrationError | ServerStartError> => {
  const connected = Layer.provideMerge(
    connectionPragmas,
    SqliteClient.layer({ filename: join(dataDir, DB_FILE), prepareCacheSize: PREPARE_CACHE_SIZE }),
  );
  const guarded = Layer.provideMerge(schemaGuard, connected);
  const migrated = Layer.provideMerge(
    SqliteMigrator.layer({ loader: Migrator.fromRecord(migrations) }),
    guarded,
  );
  return Layer.provideMerge(postMigrationOptimize, migrated);
};
