import { join } from "node:path";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Layer } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import type { SqlError } from "effect/sql/SqlError";
import { migrations } from "./migrations.js";

export const DB_FILE = "aftermath.db";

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
  }),
);

export const dbLayer = (
  dataDir: string,
): Layer.Layer<SqlClient.SqlClient, SqlError | Migrator.MigrationError> => {
  const connected = Layer.provideMerge(
    connectionPragmas,
    SqliteClient.layer({ filename: join(dataDir, DB_FILE) }),
  );
  return Layer.provideMerge(
    SqliteMigrator.layer({ loader: Migrator.fromRecord(migrations) }),
    connected,
  );
};
