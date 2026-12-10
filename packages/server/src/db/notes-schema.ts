import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Notes (owner request 2026-12-10, the side panel's Notes tab). One row per note: `project_id`
 * NULL is a Global note; a removed project takes its notes with it (the cascade). Times are epoch
 * milliseconds from the Effect clock; `archived_at` NULL is a live note, else when it was deleted
 * to the Archived group. `pinned` is 0/1. The list reads one scope ordered by pin and update time.
 */
export const NOTES_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    archived_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS notes_project_updated ON notes(project_id, updated_at)`,
];

/** Migration `0055_notes`. Idempotent. */
export const notesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of NOTES_DDL) yield* sql.unsafe(statement);
});
