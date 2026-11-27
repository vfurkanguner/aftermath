import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { USAGE_DDL } from "./usage-schema.js";

/*
 * Append-only: later phases add new migrations (attachments, cards, card_runs, layouts)
 * and never edit 0001.
 */
const init = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    agent TEXT NOT NULL,
    model TEXT NOT NULL,
    permission_mode TEXT NOT NULL,
    agent_session_id TEXT,
    always_allowed_tools TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX threads_project ON threads(project_id, updated_at)`;
  yield* sql`CREATE TABLE messages (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    turn_id TEXT NOT NULL,
    type TEXT NOT NULL,
    body TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (thread_id, seq)
  )`;
});

const attachments = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE attachments (
    id TEXT PRIMARY KEY,
    thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
    turn_id TEXT,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    kind TEXT NOT NULL,
    size INTEGER NOT NULL,
    file_name TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX attachments_thread ON attachments(thread_id)`;
});

const layouts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // No foreign keys: the body names threads and projects, and a restore prunes stale ones.
  yield* sql`CREATE TABLE layouts (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    body TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
});

const messageIndexes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Boot recovery (`openTurns`): the outer `turn-started` scan, the terminal-event lookup and
  // both approval queries all start from `type`, then `thread_id`, then `turn_id`.
  // One-time cost on the first boot after upgrade: the build blocks server-ready and holds the
  // write lock, roughly 3 s per million existing `messages` rows. Free on a fresh database.
  yield* sql`CREATE INDEX messages_type_thread_turn ON messages(type, thread_id, turn_id)`;
});

const usage = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The usage projection: tables, covering indexes and the two triggers. Usage rows already
  // stored are only queued here (index-only: 78 ms at 2 M messages / 100 k usage rows, about
  // 0.04 s per million messages); `UsageService` back-fills them after boot in 128-row chunks
  // (p50 11 ms, p95 21 ms each; 9.4 s in all at 100 k usage rows), so boot never waits for it.
  for (const statement of USAGE_DDL) yield* sql.unsafe(statement);
});

export const migrations = {
  "0001_init": init,
  "0002_attachments": attachments,
  "0003_layouts": layouts,
  "0004_message_indexes": messageIndexes,
  "0005_usage": usage,
};
