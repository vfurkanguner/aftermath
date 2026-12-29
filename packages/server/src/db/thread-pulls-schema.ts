import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * The pull requests opened from a thread, one in each repository it changed. `body`: `StoredPulls`
 * as JSON (`thread-pulls.ts`). `open`: GitHub is still asked how they stand.
 */
export const THREAD_PULLS_DDL = `CREATE TABLE IF NOT EXISTS thread_pulls (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    open INTEGER NOT NULL,
    body TEXT NOT NULL
  )`;

/** Migration `0111_thread_pulls`. Idempotent. */
export const threadPullsMigration = Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(THREAD_PULLS_DDL));
