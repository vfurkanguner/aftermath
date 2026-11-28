import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { USAGE_DDL, USAGE_TURNS_DDL } from "./usage-schema.js";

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

const kanban = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // The unique (project_id, column_id, rank) index also serves the board's ordered read.
  yield* sql`CREATE TABLE cards (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    column_id TEXT NOT NULL CHECK (column_id IN ('backlog','todo','in_progress','review','done')),
    rank TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    content_rev INTEGER NOT NULL DEFAULT 0,
    agent TEXT NOT NULL,
    model TEXT NOT NULL,
    permission_mode TEXT NOT NULL,
    thread_id TEXT UNIQUE REFERENCES threads(id) ON DELETE SET NULL,
    slug TEXT,
    attention TEXT CHECK (attention IN ('interrupted','failed')),
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (project_id, column_id, rank),
    UNIQUE (project_id, slug)
  )`;
  yield* sql`CREATE TABLE card_runs (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    from_column TEXT, from_rank TEXT,
    title_snapshot TEXT NOT NULL,
    description_snapshot TEXT NOT NULL,
    content_rev INTEGER NOT NULL,
    turn_id TEXT,
    error TEXT,
    requested_at TEXT NOT NULL, starts_at TEXT, started_at TEXT, ended_at TEXT,
    UNIQUE (card_id, seq)
  )`;
  yield* sql`CREATE INDEX card_runs_live ON card_runs(state) WHERE state IN ('pending','queued','running')`;
  yield* sql`CREATE TABLE card_attachments (
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    sent_run_id TEXT,
    PRIMARY KEY (card_id, attachment_id)
  )`;
  // One attachment is at most one card's image. The pending-attachment sweep and the cascade
  // from a deleted attachment also look links up by attachment id.
  yield* sql`CREATE UNIQUE INDEX card_attachments_attachment ON card_attachments(attachment_id)`;
  yield* sql`CREATE TABLE worktrees (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    card_id TEXT UNIQUE REFERENCES cards(id) ON DELETE SET NULL,
    thread_id TEXT UNIQUE REFERENCES threads(id) ON DELETE SET NULL,
    path TEXT NOT NULL UNIQUE,
    branch TEXT NOT NULL,
    base_ref TEXT,
    base_sha TEXT NOT NULL,
    base_dirty INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active','removed')),
    created_at TEXT NOT NULL,
    removed_at TEXT
  )`;
  yield* sql`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
});

const usageTurns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // `turns` counts distinct turns (see `USAGE_TURNS_DDL`); rebuilds `thread_usage` once.
  for (const statement of USAGE_TURNS_DDL) yield* sql.unsafe(statement);
});

/**
 * Worktree rows gain the states of a create or a removal in flight, so a quit mid-way leaves a
 * record the next boot reconciles: `creating` (written before `git worktree add`), `removing`
 * (before `git worktree remove`), `removal-failed` (the removal stopped part-way: never treated
 * as active again) and `stale` (a create that never finished). SQLite cannot change a CHECK in
 * place, so the table is rebuilt; nothing references it.
 */
const worktreeStates = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE worktrees_next (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    card_id TEXT UNIQUE REFERENCES cards(id) ON DELETE SET NULL,
    thread_id TEXT UNIQUE REFERENCES threads(id) ON DELETE SET NULL,
    path TEXT NOT NULL UNIQUE,
    branch TEXT NOT NULL,
    base_ref TEXT,
    base_sha TEXT NOT NULL,
    base_dirty INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('creating','active','removing','removed','removal-failed','stale')),
    created_at TEXT NOT NULL,
    removed_at TEXT
  )`;
  yield* sql`INSERT INTO worktrees_next SELECT id, project_id, card_id, thread_id, path, branch, base_ref, base_sha,
    base_dirty, state, created_at, removed_at FROM worktrees`;
  yield* sql`DROP TABLE worktrees`;
  yield* sql`ALTER TABLE worktrees_next RENAME TO worktrees`;
  // The orphan list and the boot reconcile read by project and by state.
  yield* sql`CREATE INDEX worktrees_project ON worktrees(project_id)`;
  yield* sql`CREATE INDEX worktrees_unsettled ON worktrees(state) WHERE state IN ('creating','removing')`;
});

export const migrations = {
  "0001_init": init,
  "0002_attachments": attachments,
  "0003_layouts": layouts,
  "0004_message_indexes": messageIndexes,
  "0005_usage": usage,
  "0006_kanban": kanban,
  "0007_usage_turns": usageTurns,
  "0008_worktree_states": worktreeStates,
};
