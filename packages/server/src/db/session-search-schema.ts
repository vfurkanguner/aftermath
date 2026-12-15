import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Agent session search (card 2026-12-14): sessions started outside Aftermath (terminal Claude
 * Code, Codex), indexed only while the owner has it on. Their text lives in `search_entries`
 * (so `search_fts` folds and indexes it like every other entry) under two kinds:
 *  - `outside-session`: one per session, `ref_id` = `thread_id` = the session key
 *    (`<source>:<sessionId>`), its title;
 *  - `outside-turn`: one per turn, `ref_id` = `<key>#<n>`, `thread_id` = the key, the body
 *    "User: …" / "Assistant: …" (tool output left out, secrets masked).
 * `outside_session_index` holds what the indexer and the panel need per session: its source, project,
 * account, message count and last write (the incremental refresh re-reads a session only when
 * its transcript was written since). A removed project takes its outside rows with it.
 */
export const OUTSIDE_SESSION_KIND = "outside-session";
export const OUTSIDE_TURN_KIND = "outside-turn";

export const SESSION_SEARCH_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS outside_session_index (
    key TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    session_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    message_count INTEGER NOT NULL DEFAULT 0,
    last_modified INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS outside_session_index_project ON outside_session_index(project_id)`,
  `CREATE TRIGGER IF NOT EXISTS projects_outside_session_index_ad AFTER DELETE ON projects BEGIN
    DELETE FROM search_entries WHERE project_id = OLD.id AND kind IN ('${OUTSIDE_SESSION_KIND}', '${OUTSIDE_TURN_KIND}');
    DELETE FROM outside_session_index WHERE project_id = OLD.id;
  END`,
];

/** Migration `0080_session_search`. Idempotent; indexes nothing (the owner opts in first). */
export const sessionSearchMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of SESSION_SEARCH_DDL) yield* sql.unsafe(statement);
});
