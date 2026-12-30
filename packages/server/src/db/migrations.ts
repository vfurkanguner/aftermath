import { REVIEW_THREAD_TITLE_PREFIX, TITLE_MAX } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { authAccountMigration, authMethodsMigration, authMigration } from "./auth-schema.js";
import { bookmarksMigration } from "./bookmarks-schema.js";
import { notesMigration } from "./notes-schema.js";
import { projectEnvironmentsMigration } from "./environments-schema.js";
import { agentCredentialMigration } from "./agent-credential-schema.js";
import { cardKeysMigration } from "./card-keys.js";
import { cardCommentsMigration } from "./card-comments.js";
import { grantPermissionsMigration } from "./remote-grants.js";
import { testQuarantineMigration } from "./test-quarantine.js";
import { mainTestResultsMigration } from "./main-test-results.js";
import { boardReportsMigration } from "./board-reports.js";
import { cardMetricsMigration } from "./card-metrics.js";
import { cardPrechecksMigration } from "./card-prechecks.js";
import { outcomesMigration } from "./outcomes.js";
import { problemReportStaleMigration, problemReportsMigration } from "./problem-reports.js";
import { artifactsMigration } from "./artifacts-schema.js";
import { artifactSharesMigration } from "./artifact-shares-schema.js";
import { checkAttestationsMigration } from "./check-attestations.js";
import { worktreeSlotsMigration } from "./worktree-slots.js";
import { cardStacksMigration } from "./card-stacks.js";
import { ciStepTelemetryMigration } from "./ci-step-telemetry.js";
import { designCommentsMigration } from "./design-comments-schema.js";
import { automationEventsMigration } from "./automation-events-schema.js";
import { projectReposMigration } from "./project-repos-schema.js";
import { pushLiveMigration } from "./push-live.js";
import { threadPullsMigration } from "./thread-pulls-schema.js";
import { designStickiesMigration } from "./design-stickies-schema.js";
import { backgroundJobPortMigration, backgroundJobsMigration, backgroundJobTitlesMigration } from "./background-jobs.js";
import { accountApiKeysMigration } from "./account-api-keys.js";
import { botCoversMigration, botWorkMigration, botKeysMigration, botPeopleMigration, botsMigration } from "./bots-schema.js";
import { forgeAccountsMigration } from "./forge-accounts.js";
import { guestLinksMigration } from "./guest-links.js";
import { iphoneDevicesMigration, machinesMigration, noiseKeysMigration, remoteMigration } from "./remote.js";
import { pushMigration } from "./push.js";
import { attachmentAccountMigration } from "./attachments.js";
import { SEARCH_DDL } from "./search-schema.js";
import { sessionSearchMigration } from "./session-search-schema.js";
import { planBackfill } from "./thread-tree.js";
import { USAGE_ACCOUNTS_DDL, USAGE_DDL, USAGE_TURNS_DDL } from "./usage-schema.js";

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

/**
 * Agent accounts (phase 9). The seeded default account (config dir `NULL`: the agent's own home
 * and the owner's current login) owns every existing thread, card, usage row and rate limit.
 * Added columns carry no `REFERENCES` (SQLite refuses `ADD COLUMN … REFERENCES` with foreign keys
 * on); the account service checks them, and an account is only ever soft-deleted. `rate_limits`
 * is re-keyed by `(account_id, window)`: SQLite cannot change a primary key in place, so it is
 * rebuilt (nothing references it). `AgentId` has one value (`claude`), so `(agent, window)` rows
 * map one-to-one onto `(account_id, window)` and the copy keeps every row. Every statement is
 * O(1) or one index build: no row is rewritten except the small `rate_limits` copy.
 */
const accounts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE accounts (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    config_dir TEXT UNIQUE,
    managed INTEGER NOT NULL,
    share_setup INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'unknown',
    status_at TEXT,
    credential_warning INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    removed_at TEXT
  )`;
  // Live names are unique per kind; a removed account frees its name.
  yield* sql`CREATE UNIQUE INDEX accounts_kind_name ON accounts(kind, name) WHERE removed_at IS NULL`;
  const now = new Date().toISOString();
  yield* sql`INSERT INTO accounts (id, kind, name, config_dir, managed, share_setup, created_at)
    VALUES ('claude-default', 'claude', 'Claude (default)', NULL, 0, 0, ${now})`;
  // The value is the bare account id (not JSON).
  yield* sql`INSERT INTO settings (key, value) VALUES ('accounts.default.claude', 'claude-default')
    ON CONFLICT(key) DO NOTHING`;
  yield* sql`ALTER TABLE threads ADD COLUMN account_id TEXT NOT NULL DEFAULT 'claude-default'`;
  yield* sql`ALTER TABLE threads ADD COLUMN sandbox TEXT NOT NULL DEFAULT 'on'`;
  yield* sql`ALTER TABLE cards ADD COLUMN account_id TEXT NOT NULL DEFAULT 'claude-default'`;
  // After `threads.account_id`: the re-created usage trigger reads it.
  for (const statement of USAGE_ACCOUNTS_DDL) yield* sql.unsafe(statement);
  // `DEFAULT`: rows written without an account (phase 5b's seeders) land on the default account.
  yield* sql`CREATE TABLE rate_limits_new (
    account_id TEXT NOT NULL DEFAULT 'claude-default',
    agent TEXT NOT NULL,
    "window" TEXT NOT NULL,
    status TEXT NOT NULL,
    used_pct REAL,
    resets_at TEXT,
    observed_at TEXT NOT NULL,
    PRIMARY KEY (account_id, "window")
  )`;
  // `OR REPLACE` in observation order only matters if two agents ever shared a window (never
  // today): the newest observation wins instead of the upgrade failing to boot.
  yield* sql`INSERT OR REPLACE INTO rate_limits_new (account_id, agent, "window", status, used_pct, resets_at, observed_at)
    SELECT 'claude-default', agent, "window", status, used_pct, resets_at, observed_at FROM rate_limits
    ORDER BY observed_at`;
  yield* sql`DROP TABLE rate_limits`;
  yield* sql`ALTER TABLE rate_limits_new RENAME TO rate_limits`;
});

/**
 * Codex as a second agent: the seeded default Codex account, as `claude-default` is Claude's.
 * Config dir `NULL`: the CLI's own home (`~/.codex`) and the owner's own `codex login`, which
 * Aftermath only runs and never reads.
 */
const codexDefaultAccountMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = new Date().toISOString();
  yield* sql`INSERT OR IGNORE INTO accounts (id, kind, name, config_dir, managed, share_setup, created_at)
    VALUES ('codex-default', 'codex', 'Codex (default)', NULL, 0, 0, ${now})`;
  yield* sql`INSERT INTO settings (key, value) VALUES ('accounts.default.codex', 'codex-default')
    ON CONFLICT(key) DO NOTHING`;
});

/**
 * Antigravity as an ACP agent: the seeded default Antigravity account, as `codex-default` is
 * Codex's. Config dir `NULL`: agy's own Google login (in the OS keyring), which Aftermath only
 * runs (`agy login`) and never reads.
 */
const antigravityDefaultAccountMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = new Date().toISOString();
  yield* sql`INSERT OR IGNORE INTO accounts (id, kind, name, config_dir, managed, share_setup, created_at)
    VALUES ('antigravity-default', 'antigravity', 'Antigravity (default)', NULL, 0, 0, ${now})`;
  yield* sql`INSERT INTO settings (key, value) VALUES ('accounts.default.antigravity', 'antigravity-default')
    ON CONFLICT(key) DO NOTHING`;
});

/**
 * Muse as an ACP agent: the seeded default Muse account, as `antigravity-default` is
 * Antigravity's. Config dir `NULL`: the Muse CLI's own Meta login (in the OS keychain),
 * which Aftermath only runs (`muse login`) and never reads.
 */
const museDefaultAccountMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = new Date().toISOString();
  yield* sql`INSERT OR IGNORE INTO accounts (id, kind, name, config_dir, managed, share_setup, created_at)
    VALUES ('muse-default', 'muse', 'Muse (default)', NULL, 0, 0, ${now})`;
  yield* sql`INSERT INTO settings (key, value) VALUES ('accounts.default.muse', 'muse-default')
    ON CONFLICT(key) DO NOTHING`;
});

/** The further agents (OpenCode, Copilot, Cursor, Grok, Kiro, Pi): each CLI's own login, as Muse's. */
const moreAgentsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const now = new Date().toISOString();
  for (const [kind, label] of [
    ["opencode", "OpenCode"],
    ["copilot", "GitHub Copilot"],
    ["cursor", "Cursor"],
    ["grok", "Grok"],
    ["kiro", "Kiro"],
    ["pi", "Pi"],
  ] as const) {
    const id = `${kind}-default`;
    yield* sql`INSERT OR IGNORE INTO accounts (id, kind, name, config_dir, managed, share_setup, created_at)
      VALUES (${id}, ${kind}, ${`${label} (default)`}, NULL, 0, 0, ${now})`;
    yield* sql`INSERT INTO settings (key, value) VALUES (${`accounts.default.${kind}`}, ${id})
      ON CONFLICT(key) DO NOTHING`;
  }
});

/**
 * Spotlight search (phase 10): the FTS5 index over threads, turns and cards, its triggers, the
 * per-project file-path index, and the back-fill. Creates tables and enqueues only (threads and
 * cards are inserted directly, stored turns are queued by an index-only scan); the indexer builds
 * turn entries after server-ready, in chunks, so boot never waits for them.
 */
const search = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of SEARCH_DDL) yield* sql.unsafe(statement);
});

/**
 * Worktree chats (phase 10 T12, ruling 11.6.20): who made each worktree. Every existing row is a
 * card's (`DEFAULT 'card'`), so the orphan list keeps every pre-existing card orphan. SQLite
 * accepts a CHECK on an added column with a constant default.
 */
const worktreeOrigin = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE worktrees ADD COLUMN origin TEXT NOT NULL DEFAULT 'card' CHECK (origin IN ('card','chat'))`;
});

/** 0010's search triggers on `cards`: a rebuild of the table drops them, so they are re-created. */
const CARD_SEARCH_TRIGGERS = SEARCH_DDL.filter((statement) => statement.startsWith("CREATE TRIGGER cards_search_"));

/**
 * The Test (e2e) column (kanban e2e plan, Task 1): `cards` gains `test` in its column CHECK and
 * `tests-failed` / `test-error` in its attention CHECK. SQLite cannot change a CHECK in place, so
 * the table is rebuilt (0008's pattern). Foreign keys are on inside the migrator's transaction,
 * so dropping `cards` cascades into `card_runs` and `card_attachments` and clears
 * `worktrees.card_id`: those are saved to temp tables first and put back after the rename (every
 * row keeps its id, so nothing else changes). The rename keeps the other tables' `REFERENCES
 * cards` pointing at the new table; the search triggers go with the dropped table and are
 * re-created; the search entries themselves are untouched (a drop fires no trigger).
 *
 * This is the pattern a later `cards` rebuild copies, with one more child to save (final review
 * B-M5): 0015's `card_activity` also `REFERENCES cards ON DELETE CASCADE`, so a rebuild after
 * 0015 must save and restore `card_activity` too, or dropping `cards` wipes every card's activity.
 */
const boardTestColumn = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE cards_next (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    column_id TEXT NOT NULL CHECK (column_id IN ('backlog','todo','in_progress','review','test','done')),
    rank TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    content_rev INTEGER NOT NULL DEFAULT 0,
    agent TEXT NOT NULL,
    model TEXT NOT NULL,
    permission_mode TEXT NOT NULL,
    thread_id TEXT UNIQUE REFERENCES threads(id) ON DELETE SET NULL,
    slug TEXT,
    attention TEXT CHECK (attention IN ('interrupted','failed','tests-failed','test-error')),
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    account_id TEXT NOT NULL DEFAULT 'claude-default',
    UNIQUE (project_id, column_id, rank),
    UNIQUE (project_id, slug)
  )`;
  yield* sql`INSERT INTO cards_next (id, project_id, column_id, rank, title, description, content_rev, agent, model,
      permission_mode, thread_id, slug, attention, last_error, created_at, updated_at, account_id)
    SELECT id, project_id, column_id, rank, title, description, content_rev, agent, model,
      permission_mode, thread_id, slug, attention, last_error, created_at, updated_at, account_id FROM cards`;
  yield* sql`CREATE TEMP TABLE m13_card_runs AS SELECT * FROM card_runs`;
  yield* sql`CREATE TEMP TABLE m13_card_attachments AS SELECT * FROM card_attachments`;
  yield* sql`CREATE TEMP TABLE m13_worktree_cards AS SELECT id, card_id FROM worktrees WHERE card_id IS NOT NULL`;
  yield* sql`DROP TABLE cards`;
  yield* sql`ALTER TABLE cards_next RENAME TO cards`;
  yield* sql`INSERT INTO card_runs SELECT * FROM m13_card_runs`;
  yield* sql`INSERT INTO card_attachments SELECT * FROM m13_card_attachments`;
  yield* sql`UPDATE worktrees SET card_id = (SELECT card_id FROM m13_worktree_cards m WHERE m.id = worktrees.id)
    WHERE id IN (SELECT id FROM m13_worktree_cards)`;
  yield* sql`DROP TABLE m13_card_runs`;
  yield* sql`DROP TABLE m13_card_attachments`;
  yield* sql`DROP TABLE m13_worktree_cards`;
  for (const statement of CARD_SEARCH_TRIGGERS) yield* sql.unsafe(statement);
});

/**
 * 0014: a test run's report (the JSON of contracts' `TestReport`) on its own run row. Idempotent:
 * a database a test moved back below 13 keeps the column, and the re-run adds nothing.
 */
const cardRunTestReport = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('card_runs')`;
  if (!columns.some((c) => c.name === "test_report")) yield* sql`ALTER TABLE card_runs ADD COLUMN test_report TEXT`;
});

/**
 * 0015 (agent card tools): a card's provenance (the agent run and thread that made it with the
 * board tools; null for the owner's), a run's depth (owner-started 0, an agent-started run its
 * parent's + 1) and the card's activity (what agents did to it). Idempotent like 0014.
 */
const agentCardTools = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cardColumns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`;
  if (!cardColumns.some((c) => c.name === "created_by_run_id")) {
    yield* sql`ALTER TABLE cards ADD COLUMN created_by_run_id TEXT`;
  }
  if (!cardColumns.some((c) => c.name === "created_by_thread_id")) {
    yield* sql`ALTER TABLE cards ADD COLUMN created_by_thread_id TEXT`;
  }
  if (!cardColumns.some((c) => c.name === "created_by_agent")) {
    yield* sql`ALTER TABLE cards ADD COLUMN created_by_agent TEXT`;
  }
  const runColumns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('card_runs')`;
  if (!runColumns.some((c) => c.name === "depth")) {
    yield* sql`ALTER TABLE card_runs ADD COLUMN depth INTEGER NOT NULL DEFAULT 0 CHECK (depth >= 0)`;
  }
  yield* sql`CREATE TABLE IF NOT EXISTS card_activity (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
    at TEXT NOT NULL,
    text TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS card_activity_by_card ON card_activity (card_id, at)`;
});

/**
 * 0019 (remote access, attribution): who did a remote action, as the JSON of contracts' `Actor`
 * (`{ accountId, name, remote: true }`; null for this Mac's own window and the agents). On the
 * thread events (a message, an approval answer, a stop), on a card's activity lines, and on the
 * terminals a remote account opened (`terminal_opens`, one row per such terminal; terminals
 * themselves live in memory only). Idempotent like 0014: a database a test moved back keeps them.
 */
const actorMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const messageColumns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('messages')`;
  if (!messageColumns.some((c) => c.name === "actor")) yield* sql`ALTER TABLE messages ADD COLUMN actor TEXT`;
  const activityColumns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('card_activity')`;
  if (!activityColumns.some((c) => c.name === "actor")) yield* sql`ALTER TABLE card_activity ADD COLUMN actor TEXT`;
  yield* sql`CREATE TABLE IF NOT EXISTS terminal_opens (
    terminal_id TEXT PRIMARY KEY,
    project_id TEXT,
    opened_at TEXT NOT NULL,
    actor TEXT
  )`;
});

/**
 * 0020 (remote access, attribution): a remote account's actions that have no card line, i.e. a card
 * deleted, an orphan worktree removed, a project's test settings, a thread's title, mode or sandbox,
 * a worktree chat's worktree removed or made again. One row per action, with its project, the card
 * or thread it was about (no foreign keys: a deleted card's row stays), the subject's title then,
 * the line (`{line} by {name} (remote)`) and the actor (JSON).
 */
const remoteActivityMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS remote_activity (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    card_id TEXT,
    thread_id TEXT,
    subject TEXT,
    at TEXT NOT NULL,
    text TEXT NOT NULL,
    actor TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS remote_activity_by_project ON remote_activity (project_id, at)`;
});

/**
 * 0021 (chat queue): messages sent while a turn ran, waiting to be sent by the server. `position`
 * orders a thread's queue, appended at the end (an edited message sent again is a new one, so it
 * goes last); `attachments` is the JSON of the refs it was queued with (the rows stay pending until
 * it is sent, and the boot sweep never expires them); `actor` (JSON, as 0019's) and
 * `actor_is_owner` are who queued it, so its turn runs as theirs. A thread's row in
 * `queue_pauses` stops the queue sending on its own until the owner's Send now.
 */
const messageQueueMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS queued_messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    text TEXT NOT NULL,
    attachments TEXT NOT NULL DEFAULT '[]',
    actor TEXT,
    actor_is_owner INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS queued_messages_by_thread ON queued_messages (thread_id, position)`;
  yield* sql`CREATE TABLE IF NOT EXISTS queue_pauses (
    thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
    reason TEXT NOT NULL,
    at TEXT NOT NULL
  )`;
});

/**
 * Auto-mode approvals: the folders a project's owner chose "Always allow this folder" for. An
 * owner's write (or unsandboxed Bash) inside one goes through as if inside the cwd; `.aftermath/`
 * and other cards' worktrees still ask. Gone with the project.
 */
const projectAllowedPathsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS project_allowed_paths (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, path)
  )`;
});

/**
 * 0023 (sidebar pins): `threads.pinned_at`, when the owner pinned the chat to the top of its
 * project (NULL: not pinned). Idempotent.
 */
const threadPinsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('threads')`;
  if (!columns.some((c) => c.name === "pinned_at")) yield* sql`ALTER TABLE threads ADD COLUMN pinned_at TEXT`;
});

/**
 * 0024 (kanban agent pipeline; numbered 0023 on its branch, after main took 0023 for sidebar pins): review and fix runs, rounds and the new attention flags.
 * - `card_runs.thread_id`: a review run's own fresh thread (the card keeps its implement thread in
 *   `cards.thread_id`); indexed so a review thread resolves to its card's worktree.
 * - `card_runs.review_report`: the JSON of contracts' `ReviewReport` (`board_submit_review`).
 * - `cards.auto_rounds`: automatic returns to In progress since the owner last moved the card.
 * - `cards.attention` gains `review-error` and `rounds-exhausted`: SQLite cannot change a CHECK in
 *   place, so `cards` is rebuilt with 0013's pattern, also saving `card_activity` (final review
 *   B-M5). The `card_runs` columns are added first, so its temp copy and restore line up.
 * Idempotent: every step is guarded, so a database a test moved back keeps what it has and the
 * re-run adds only what is missing.
 */
const kanbanPipeline = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const runColumns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('card_runs')`;
  if (!runColumns.some((c) => c.name === "thread_id")) yield* sql`ALTER TABLE card_runs ADD COLUMN thread_id TEXT`;
  if (!runColumns.some((c) => c.name === "review_report")) {
    yield* sql`ALTER TABLE card_runs ADD COLUMN review_report TEXT`;
  }
  yield* sql`CREATE INDEX IF NOT EXISTS card_runs_by_thread ON card_runs(thread_id) WHERE thread_id IS NOT NULL`;

  const cardsSql = yield* sql<{ readonly sql: string }>`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cards'`;
  const cardColumns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`;
  const current =
    (cardsSql[0]?.sql ?? "").includes("'rounds-exhausted'") && cardColumns.some((c) => c.name === "auto_rounds");
  if (current) return;
  const hasAutoRounds = cardColumns.some((c) => c.name === "auto_rounds");
  yield* sql`CREATE TABLE cards_next (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    column_id TEXT NOT NULL CHECK (column_id IN ('backlog','todo','in_progress','review','test','done')),
    rank TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    content_rev INTEGER NOT NULL DEFAULT 0,
    agent TEXT NOT NULL,
    model TEXT NOT NULL,
    permission_mode TEXT NOT NULL,
    thread_id TEXT UNIQUE REFERENCES threads(id) ON DELETE SET NULL,
    slug TEXT,
    attention TEXT CHECK (attention IN ('interrupted','failed','tests-failed','test-error','review-error','rounds-exhausted')),
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    account_id TEXT NOT NULL DEFAULT 'claude-default',
    created_by_run_id TEXT,
    created_by_thread_id TEXT,
    created_by_agent TEXT,
    auto_rounds INTEGER NOT NULL DEFAULT 0 CHECK (auto_rounds >= 0),
    UNIQUE (project_id, column_id, rank),
    UNIQUE (project_id, slug)
  )`;
  const copied = `id, project_id, column_id, rank, title, description, content_rev, agent, model, permission_mode,
    thread_id, slug, attention, last_error, created_at, updated_at, account_id,
    created_by_run_id, created_by_thread_id, created_by_agent`;
  const withRounds = hasAutoRounds ? `${copied}, auto_rounds` : copied;
  yield* sql.unsafe(`INSERT INTO cards_next (${withRounds}) SELECT ${withRounds} FROM cards`);
  yield* sql`CREATE TEMP TABLE m23_card_runs AS SELECT * FROM card_runs`;
  yield* sql`CREATE TEMP TABLE m23_card_attachments AS SELECT * FROM card_attachments`;
  yield* sql`CREATE TEMP TABLE m23_card_activity AS SELECT * FROM card_activity`;
  yield* sql`CREATE TEMP TABLE m23_worktree_cards AS SELECT id, card_id FROM worktrees WHERE card_id IS NOT NULL`;
  yield* sql`DROP TABLE cards`;
  yield* sql`ALTER TABLE cards_next RENAME TO cards`;
  yield* sql`INSERT INTO card_runs SELECT * FROM m23_card_runs`;
  yield* sql`INSERT INTO card_attachments SELECT * FROM m23_card_attachments`;
  yield* sql`INSERT INTO card_activity SELECT * FROM m23_card_activity`;
  yield* sql`UPDATE worktrees SET card_id = (SELECT card_id FROM m23_worktree_cards m WHERE m.id = worktrees.id)
    WHERE id IN (SELECT id FROM m23_worktree_cards)`;
  yield* sql`DROP TABLE m23_card_runs`;
  yield* sql`DROP TABLE m23_card_attachments`;
  yield* sql`DROP TABLE m23_card_activity`;
  yield* sql`DROP TABLE m23_worktree_cards`;
  for (const statement of CARD_SEARCH_TRIGGERS) yield* sql.unsafe(statement);
});

/**
 * 0025 (card sub-chats): the thread tree.
 * - `threads.parent_thread_id`: the root chat a card's chat (or review chat) hangs under in the
 *   sidebar; `ON DELETE SET NULL`, indexed (`threads_parent`). 0024 already indexed
 *   `card_runs.thread_id` (`card_runs_by_thread`).
 * - `threads.hidden_at`: when the thread left the sidebar (epoch ms; NULL: shown). A hidden thread
 *   stays in the workspace, flagged.
 * Backfill (`planBackfill`): a card thread hangs under the chat that made its card (or under that
 * chat's own parent), and only when that chat still exists; a review thread under its card
 * thread's parent; owner-made card threads, done cards' threads, review threads, orphaned card
 * threads and stray empty `Review: <card title>` threads (a review cancelled while its thread was
 * being made) are hidden. Every row it writes loses its pin: only shown roots are pinned.
 * Idempotent: the columns and index are guarded, and a re-run writes the same tree.
 */
const cardSubchatsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('threads')`;
  if (!columns.some((c) => c.name === "parent_thread_id")) {
    yield* sql`ALTER TABLE threads ADD COLUMN parent_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL`;
  }
  if (!columns.some((c) => c.name === "hidden_at")) yield* sql`ALTER TABLE threads ADD COLUMN hidden_at INTEGER`;
  yield* sql`CREATE INDEX IF NOT EXISTS threads_parent ON threads(parent_thread_id)`;

  const cardThreads = yield* sql<{
    readonly id: string;
    readonly createdByThreadId: string | null;
    readonly column: string;
  }>`SELECT t.id AS id,
      CASE WHEN EXISTS (SELECT 1 FROM threads p WHERE p.id = c.created_by_thread_id)
        THEN c.created_by_thread_id END AS createdByThreadId,
      c.column_id AS "column"
    FROM cards c JOIN threads t ON t.id = c.thread_id
    ORDER BY t.created_at, t.rowid`;
  const reviewThreads = yield* sql<{ readonly id: string; readonly cardThreadId: string | null }>`
    SELECT DISTINCT r.thread_id AS id, c.thread_id AS cardThreadId
    FROM card_runs r JOIN cards c ON c.id = r.card_id
    WHERE r.thread_id IS NOT NULL AND EXISTS (SELECT 1 FROM threads t WHERE t.id = r.thread_id)`;
  const orphans = yield* sql<{ readonly id: string }>`SELECT thread_id AS id FROM worktrees
    WHERE origin = 'card' AND card_id IS NULL AND thread_id IS NOT NULL`;
  // The cheap title test first; the card must also have a cancelled review run that never got a
  // thread (the race's trace), so an owner's own empty "Review: …" chat is left alone.
  const strays = yield* sql<{ readonly id: string }>`SELECT t.id AS id FROM threads t
    WHERE t.title LIKE ${`${REVIEW_THREAD_TITLE_PREFIX}%`}
      AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.thread_id = t.id)
      AND NOT EXISTS (SELECT 1 FROM card_runs r WHERE r.thread_id = t.id)
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id)
      AND EXISTS (SELECT 1 FROM cards c WHERE c.project_id = t.project_id
        AND t.title = substr(${REVIEW_THREAD_TITLE_PREFIX} || c.title, 1, ${TITLE_MAX})
        AND EXISTS (SELECT 1 FROM card_runs r WHERE r.card_id = c.id AND r.kind = 'review'
          AND r.state = 'cancelled' AND r.thread_id IS NULL))`;

  const plan = planBackfill({
    cardThreads,
    reviewThreads,
    orphanCardThreads: orphans.map((o) => o.id),
    strayReviewThreads: strays.map((s) => s.id),
  });
  // A parent is written only when that thread exists; anything else would dangle (and break the
  // foreign key), so such a row is treated as having no parent: hidden.
  const existing = new Set((yield* sql<{ readonly id: string }>`SELECT id FROM threads`).map((t) => t.id));
  const now = Date.now();
  for (const row of plan) {
    const parent = row.parentThreadId !== null && existing.has(row.parentThreadId) ? row.parentThreadId : null;
    const hidden = row.hidden || parent === null;
    yield* sql`UPDATE threads SET parent_thread_id = ${parent},
      hidden_at = CASE WHEN ${hidden ? 1 : 0} = 1 THEN COALESCE(hidden_at, ${now}) END, pinned_at = NULL
      WHERE id = ${row.id}`;
  }
});

/**
 * 0026 (C0 trust §4, saved approval): `card_runs.approval`, the JSON of `CardRuns.SavedApproval`
 * (the worktree fingerprint and changed files a review run approved; NULL: none). Kept in the DB
 * because the approve and the suite that later checks it are different runs, and an app restart
 * may fall between them. Idempotent.
 */
const cardRunApprovalMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('card_runs')`;
  if (!columns.some((c) => c.name === "approval")) yield* sql`ALTER TABLE card_runs ADD COLUMN approval TEXT`;
});

/**
 * 0027 (C1 dispatcher: card dependencies; 0026 is C0-2's): `cards.depends_on`, the JSON array of
 * the ids of the cards (same project, at most 10, no loops) this card waits on. NULL reads as no
 * dependencies, so existing rows need no backfill. Idempotent.
 */
const cardDependenciesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`;
  if (!columns.some((c) => c.name === "depends_on")) yield* sql`ALTER TABLE cards ADD COLUMN depends_on TEXT`;
});

/** 0024's attention CHECK, as `cards`' DDL spells it until 0028. */
const ATTENTIONS_0024 = "'interrupted','failed','tests-failed','test-error','review-error','rounds-exhausted'";

/**
 * 0028 (C0 trust §3, diff gates): `cards.attention` gains `rule-file` and `secret-found`. SQLite
 * cannot change a CHECK in place, so `cards` is rebuilt with 0024's pattern (its children saved
 * in temp tables first, since dropping `cards` cascades). The new table is the stored DDL with
 * only the CHECK widened, so every column added since (0027's `depends_on`) is kept as it is.
 * Then `cards.rule_files_accepted`: the JSON array of the rule files (path and content hash) the
 * owner let through by moving the card on from a `rule-file` stop (NULL: none).
 * Idempotent: a table that already has the new flags is not rebuilt, and the column is added once.
 */
const widenAttentionCheck = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cardsSql = yield* sql<{ readonly sql: string }>`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cards'`;
  const ddl = cardsSql[0]?.sql ?? "";
  if (ddl.includes("'secret-found'")) return;
  const header = /^CREATE TABLE\s+(?:"cards"|cards)\s*\(/;
  if (!ddl.includes(ATTENTIONS_0024) || !header.test(ddl)) {
    return yield* Effect.die(new Error("0028: cards table not as 0024 left it"));
  }
  const next = ddl
    .replace(header, "CREATE TABLE cards_next (")
    .replace(ATTENTIONS_0024, `${ATTENTIONS_0024},'rule-file','secret-found'`);
  yield* sql.unsafe(next);
  const columns = (yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`)
    .map((c) => `"${c.name}"`)
    .join(", ");
  yield* sql.unsafe(`INSERT INTO cards_next (${columns}) SELECT ${columns} FROM cards`);
  yield* sql`CREATE TEMP TABLE m28_card_runs AS SELECT * FROM card_runs`;
  yield* sql`CREATE TEMP TABLE m28_card_attachments AS SELECT * FROM card_attachments`;
  yield* sql`CREATE TEMP TABLE m28_card_activity AS SELECT * FROM card_activity`;
  yield* sql`CREATE TEMP TABLE m28_worktree_cards AS SELECT id, card_id FROM worktrees WHERE card_id IS NOT NULL`;
  yield* sql`DROP TABLE cards`;
  yield* sql`ALTER TABLE cards_next RENAME TO cards`;
  yield* sql`INSERT INTO card_runs SELECT * FROM m28_card_runs WHERE id NOT IN (SELECT id FROM card_runs)`;
  yield* sql`INSERT INTO card_attachments SELECT * FROM m28_card_attachments
    WHERE NOT EXISTS (SELECT 1 FROM card_attachments a
      WHERE a.card_id = m28_card_attachments.card_id AND a.attachment_id = m28_card_attachments.attachment_id)`;
  yield* sql`INSERT INTO card_activity SELECT * FROM m28_card_activity WHERE id NOT IN (SELECT id FROM card_activity)`;
  yield* sql`UPDATE worktrees SET card_id = (SELECT card_id FROM m28_worktree_cards m WHERE m.id = worktrees.id)
    WHERE id IN (SELECT id FROM m28_worktree_cards)`;
  yield* sql`DROP TABLE m28_card_runs`;
  yield* sql`DROP TABLE m28_card_attachments`;
  yield* sql`DROP TABLE m28_card_activity`;
  yield* sql`DROP TABLE m28_worktree_cards`;
  for (const statement of CARD_SEARCH_TRIGGERS) yield* sql.unsafe(statement);
});

const cardAttentionGates = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* widenAttentionCheck;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`;
  if (!columns.some((c) => c.name === "rule_files_accepted")) {
    yield* sql`ALTER TABLE cards ADD COLUMN rule_files_accepted TEXT`;
  }
});

/**
 * 0029 (C1 dispatcher, owner ruling "only me"): `cards.non_owner_author`, the remote account of the
 * last non-owner who wrote the card's prompt (created it, edited its title or description, added an
 * image, or did so through a board tool in their turn). NULL: only the owner (or the owner's
 * agents) wrote it. The dispatcher starts such a card as that non-owner (`remote-non-owner`: forced
 * sandbox, asking), never as this Mac. Sticky: an owner edit leaves it. Idempotent.
 */
const cardNonOwnerAuthorMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`;
  if (!columns.some((c) => c.name === "non_owner_author")) yield* sql`ALTER TABLE cards ADD COLUMN non_owner_author TEXT`;
});

/**
 * 0101: `cards.keep_sandboxed`, 1 when text from someone the owner's rights do not cover reaches
 * the card's agent (`Cards.keepSandboxed`): its runs are sandboxed whatever its thread says.
 * Marked here: cards a remote person's comment waits on or reached, and unstarted cards made by a
 * thread that is sandboxed or gone. Idempotent.
 */
const cardKeepSandboxedMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`;
  if (columns.some((c) => c.name === "keep_sandboxed")) return;
  yield* sql`ALTER TABLE cards ADD COLUMN keep_sandboxed INTEGER NOT NULL DEFAULT 0`;
  yield* sql`UPDATE cards SET keep_sandboxed = 1
    WHERE id IN (SELECT card_id FROM card_comments WHERE author_kind = 'person' AND mentions <> '[]')
      OR (thread_id IS NULL AND created_by_thread_id IS NOT NULL
        AND created_by_thread_id NOT IN (SELECT id FROM threads WHERE sandbox = 'off'))`;
});

/**
 * 0107: a move that carries messages for the thread to go on with (`start`, JSON), that is followed
 * on the machine it went to (`follow`, what it does there in `away`, JSON) and that comes back by
 * itself (`home`). Idempotent.
 */
const threadMoveStartMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('thread_moves')`;
  const has = (name: string) => columns.some((c) => c.name === name);
  if (!has("start")) yield* sql`ALTER TABLE thread_moves ADD COLUMN start TEXT`;
  if (!has("follow")) yield* sql`ALTER TABLE thread_moves ADD COLUMN follow INTEGER NOT NULL DEFAULT 0`;
  if (!has("away")) yield* sql`ALTER TABLE thread_moves ADD COLUMN away TEXT`;
  if (!has("home")) yield* sql`ALTER TABLE thread_moves ADD COLUMN home INTEGER NOT NULL DEFAULT 0`;
});

/**
 * 0030 (C1 unattended §1–§3): on `card_runs`, `failure_class` (why a failed run failed:
 * `kanban/failure-class.ts`; NULL for every other run and for runs failed before 0030),
 * `retry_count` (retries spent in the run's retry chain, carried across it; 0 for a fresh run) and
 * `not_before` (epoch ms before which a queued retry must not start; NULL: start when a slot frees).
 * Idempotent.
 */
const runRetryMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('card_runs')`;
  const has = (name: string) => columns.some((c) => c.name === name);
  if (!has("failure_class")) yield* sql`ALTER TABLE card_runs ADD COLUMN failure_class TEXT`;
  if (!has("retry_count")) yield* sql`ALTER TABLE card_runs ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0`;
  if (!has("not_before")) yield* sql`ALTER TABLE card_runs ADD COLUMN not_before INTEGER`;
});

/**
 * 0062 (risk policy, 2026-12-12): `cards.risk`, the level the project's risk policy gave the card's
 * change at its last review's start (JSON `ChangeRisk`; NULL: never read), and `cards.risk_raised`,
 * the owner's raise (`light`/`normal`/`strict`; NULL: none). Idempotent.
 */
const cardRiskMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`;
  if (!columns.some((c) => c.name === "risk")) yield* sql`ALTER TABLE cards ADD COLUMN risk TEXT`;
  if (!columns.some((c) => c.name === "risk_raised")) yield* sql`ALTER TABLE cards ADD COLUMN risk_raised TEXT`;
});

/**
 * 0065 (card fields, 2026-12-12): `cards.priority` (`urgent`/`high`/`medium`/`low`/`none`; existing
 * cards: Low for a follow-up card, else Medium), `cards.card_type` (`bug`/`feature`/`chore`; NULL:
 * not set, the agent infers it at its next run) and `cards.bug_proof` (a bug card's regression test,
 * JSON `BugProof`; NULL: none recorded). Idempotent.
 */
const cardFieldsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`;
  if (!columns.some((c) => c.name === "priority")) yield* sql`ALTER TABLE cards ADD COLUMN priority TEXT`;
  if (!columns.some((c) => c.name === "card_type")) yield* sql`ALTER TABLE cards ADD COLUMN card_type TEXT`;
  if (!columns.some((c) => c.name === "bug_proof")) yield* sql`ALTER TABLE cards ADD COLUMN bug_proof TEXT`;
  yield* sql`UPDATE cards SET priority = CASE WHEN kind IN ('follow-up', 'follow-up-batch') THEN 'low' ELSE 'medium' END WHERE priority IS NULL`;
});

/**
 * 0071 (ticket import, 2026-12-14): `cards.source` (`jira`/`linear`; NULL: an Aftermath card),
 * `cards.source_key` (the ticket's key, "ATT-123") and `cards.source_url` (its link), with one card
 * per (project, source, key). Idempotent. Undone by e2e/helpers/later-migrations.ts.
 */
const cardSourceMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`;
  if (!columns.some((c) => c.name === "source")) yield* sql`ALTER TABLE cards ADD COLUMN source TEXT`;
  if (!columns.some((c) => c.name === "source_key")) yield* sql`ALTER TABLE cards ADD COLUMN source_key TEXT`;
  if (!columns.some((c) => c.name === "source_url")) yield* sql`ALTER TABLE cards ADD COLUMN source_url TEXT`;
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS cards_source_key ON cards (project_id, source, source_key) WHERE source_key IS NOT NULL`;
});

/**
 * 0076 (Cloud 4b, attribution): on `cards`, the paired account that made the card over a remote
 * link (`created_by_account_id`, and its name as this host stored it then), shown as "by {name}".
 * NULL: this Mac's own window (the host owner), an agent or a scheduled task. Idempotent.
 */
const cardAccountAttributionMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`;
  if (!columns.some((c) => c.name === "created_by_account_id")) yield* sql`ALTER TABLE cards ADD COLUMN created_by_account_id TEXT`;
  if (!columns.some((c) => c.name === "created_by_account_name")) yield* sql`ALTER TABLE cards ADD COLUMN created_by_account_name TEXT`;
});

/**
 * 0031 (C1 unattended §7): `cards.progress`, the note a card's runs keep across runs
 * (`board_set_progress`, at most `CARD_PROGRESS_MAX` characters; the tool checks it). NULL: none.
 * Idempotent.
 */
const cardProgressMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`;
  if (!columns.some((c) => c.name === "progress")) yield* sql`ALTER TABLE cards ADD COLUMN progress TEXT`;
});

/**
 * 0032 (C1 unattended §5): on `card_runs`, who started the run, so a run a restart interrupted is
 * requeued as the same caller (`caller`: `TurnCaller`; `starter_account_id`: the remote account,
 * NULL for this Mac), and `resumed_at` (epoch ms: this run was made by a restart-resume; NULL for
 * every other run), the crash-loop guard. Runs from before 0032 have no caller and are never
 * resumed (whoever started them is unknown). Idempotent.
 */
const runResumeMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('card_runs')`;
  const has = (name: string) => columns.some((c) => c.name === name);
  if (!has("caller")) yield* sql`ALTER TABLE card_runs ADD COLUMN caller TEXT`;
  if (!has("starter_account_id")) yield* sql`ALTER TABLE card_runs ADD COLUMN starter_account_id TEXT`;
  if (!has("resumed_at")) yield* sql`ALTER TABLE card_runs ADD COLUMN resumed_at INTEGER`;
});

/**
 * 0033 (C1 unattended §3): `card_runs.rate_limit_streak`, the consecutive rate-limit requeues the
 * run's chain already made (carried across the chain like `retry_count`; 0 for a fresh run or after
 * any other kind of retry), so a restart that resumes the chain keeps the 12-requeue cap.
 * Idempotent.
 */
const runRateLimitStreakMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('card_runs')`;
  if (!columns.some((c) => c.name === "rate_limit_streak")) {
    yield* sql`ALTER TABLE card_runs ADD COLUMN rate_limit_streak INTEGER NOT NULL DEFAULT 0`;
  }
});

/**
 * 0034 (C1 §5 follow-up): `card_runs.stop_requested_at`, epoch ms the owner pressed Stop on the
 * running run, written before its turn is interrupted. A boot that finds it set ends the run as the
 * owner's stop (`user`), never as `app-restart`, so it is not resumed. Idempotent.
 */
const runStopMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('card_runs')`;
  if (!columns.some((c) => c.name === "stop_requested_at")) {
    yield* sql`ALTER TABLE card_runs ADD COLUMN stop_requested_at INTEGER`;
  }
});

/**
 * 0035 (C2 §4): `git_ref_moves`, every ref the harness moves in a project's checkout (the sync's
 * fast-forward, its undo; C3's merges later), written before the move. `at` is epoch ms; `reason`
 * is `sync` or `undo`. Read newest first per project (`id` order). Gone with the project.
 * Idempotent.
 */
const gitRefMovesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS git_ref_moves (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    ref TEXT NOT NULL,
    old_sha TEXT NOT NULL,
    new_sha TEXT NOT NULL,
    reason TEXT NOT NULL,
    at INTEGER NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS git_ref_moves_by_project ON git_ref_moves (project_id, id)`;
});

/**
 * 0036 (C3 §1): the card's merge-queue fields. `merge_state` (`MERGE_STATES`; NULL: never queued,
 * or left Done since), `merge_reason` (why it waits, failed or is merging), `merge_queued_at`
 * (epoch ms; the queue's order), `merge_queued_by` (`pipeline | owner`: the owner's skips the
 * approval check) and `merged_sha` (the merge commit that reached the target). Idempotent.
 */
const cardMergeMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`;
  const has = (name: string) => columns.some((c) => c.name === name);
  if (!has("merge_state")) yield* sql`ALTER TABLE cards ADD COLUMN merge_state TEXT`;
  if (!has("merge_reason")) yield* sql`ALTER TABLE cards ADD COLUMN merge_reason TEXT`;
  if (!has("merge_queued_at")) yield* sql`ALTER TABLE cards ADD COLUMN merge_queued_at INTEGER`;
  if (!has("merge_queued_by")) yield* sql`ALTER TABLE cards ADD COLUMN merge_queued_by TEXT`;
  if (!has("merged_sha")) yield* sql`ALTER TABLE cards ADD COLUMN merged_sha TEXT`;
});

/**
 * 0037 (agent import): `threads.origin` (`aftermath`, or `terminal` for a chat continued from a
 * Claude Code session started outside Aftermath), `threads.origin_session_id` (that session's
 * original id: the chat may resume a fork of it) and `messages.imported` (1 on the history rows
 * copied in, which no turn of Aftermath's wrote), and the unique index `threads_origin_session` (one
 * chat per outside session). Idempotent.
 */
const outsideSessionsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threadColumns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('threads')`;
  if (!threadColumns.some((c) => c.name === "origin")) {
    yield* sql`ALTER TABLE threads ADD COLUMN origin TEXT NOT NULL DEFAULT 'aftermath'`;
  }
  if (!threadColumns.some((c) => c.name === "origin_session_id")) {
    yield* sql`ALTER TABLE threads ADD COLUMN origin_session_id TEXT`;
  }
  // One chat per outside session: two imports of one session never both land.
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS threads_origin_session ON threads(origin_session_id) WHERE origin_session_id IS NOT NULL`;
  const messageColumns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('messages')`;
  if (!messageColumns.some((c) => c.name === "imported")) {
    yield* sql`ALTER TABLE messages ADD COLUMN imported INTEGER NOT NULL DEFAULT 0`;
  }
});

/**
 * 0038 (git panel §5): the Source Control panel's Undo stack. One row per owner commit or discard
 * made from the panel, per target (`project`, or a card id for a card worktree). `data` is the
 * kind's own JSON (a commit's branch, sha and parent; a discard's blob snapshots). `undone_at`
 * (epoch ms) is set once the entry was undone. Idempotent.
 */
const scmUndoMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS scm_undo (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    target TEXT NOT NULL,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    data TEXT NOT NULL,
    at INTEGER NOT NULL,
    undone_at INTEGER
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS scm_undo_by_target ON scm_undo (project_id, target, id)`;
});

/**
 * 0039 (scheduled tasks, spec 2026-12-06-scheduled-tasks-design.md §4): the owner's saved tasks
 * and their runs. `UNIQUE(task_id, scheduled_for)` makes a slot's claim exactly-once. A run's
 * thread and card are plain ids (either may be deleted later; the history keeps the row). A
 * scheduled chat carries its task and the unattended flag; a card a run made carries its label and
 * run id (a restart between the card and the run's end never makes it twice). Times are epoch ms.
 * Idempotent.
 */
const scheduledTasksMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS scheduled_tasks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    prompt TEXT NOT NULL,
    trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('cron','once','manual')),
    cron TEXT,
    schedule_text TEXT,
    run_at INTEGER,
    timezone TEXT NOT NULL,
    target TEXT NOT NULL CHECK (target IN ('chat','card')),
    card_column TEXT NOT NULL DEFAULT 'todo',
    agent TEXT NOT NULL,
    model TEXT NOT NULL,
    account_id TEXT,
    permission_mode TEXT NOT NULL,
    max_turns INTEGER,
    daily_cap INTEGER NOT NULL DEFAULT 24,
    enabled INTEGER NOT NULL DEFAULT 1,
    next_run_at INTEGER,
    last_run_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS scheduled_tasks_due ON scheduled_tasks (enabled, next_run_at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS scheduled_tasks_project ON scheduled_tasks (project_id)`;
  yield* sql`CREATE TABLE IF NOT EXISTS scheduled_task_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
    scheduled_for INTEGER NOT NULL,
    trigger TEXT NOT NULL CHECK (trigger IN ('schedule','catch-up','manual')),
    status TEXT NOT NULL,
    waiting_for TEXT,
    thread_id TEXT,
    card_id TEXT,
    tokens INTEGER,
    error TEXT,
    retries INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    ended_at INTEGER,
    UNIQUE (task_id, scheduled_for)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS scheduled_task_runs_status ON scheduled_task_runs (status)`;
  const threadColumns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('threads')`;
  if (!threadColumns.some((c) => c.name === "scheduled_task_id")) {
    yield* sql`ALTER TABLE threads ADD COLUMN scheduled_task_id TEXT`;
  }
  if (!threadColumns.some((c) => c.name === "unattended")) {
    yield* sql`ALTER TABLE threads ADD COLUMN unattended INTEGER NOT NULL DEFAULT 0`;
  }
  if (!threadColumns.some((c) => c.name === "max_turns")) {
    yield* sql`ALTER TABLE threads ADD COLUMN max_turns INTEGER`;
  }
  const cardColumns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`;
  if (!cardColumns.some((c) => c.name === "created_by_label")) {
    yield* sql`ALTER TABLE cards ADD COLUMN created_by_label TEXT`;
  }
  if (!cardColumns.some((c) => c.name === "created_by_task_run")) {
    yield* sql`ALTER TABLE cards ADD COLUMN created_by_task_run TEXT`;
  }
});

/**
 * `cards` rebuilt with its attention CHECK widened: `added` appended after `anchor` (the list the
 * table already has). Skipped when the DDL already holds `present`. The new table is the stored DDL
 * with only the CHECK changed; the children are saved in temp tables first (dropping `cards`
 * cascades) and put back.
 */
const rebuildCardsAttention = (p: { readonly tag: string; readonly present: string; readonly anchor: string; readonly added: string }) =>
  rebuildCardsCheck({ tag: p.tag, present: p.present, anchor: p.anchor, replacement: `${p.anchor},${p.added}` });

/**
 * `cards` rebuilt with one CHECK list changed: `anchor` (the list the table already has) becomes
 * `replacement`. Skipped when the DDL already holds `present`. The new table is the stored DDL with
 * only that text changed; the children are saved in temp tables first (dropping `cards` cascades)
 * and put back.
 */
const rebuildCardsCheck = (p: { readonly tag: string; readonly present: string; readonly anchor: string; readonly replacement: string }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const cardsSql = yield* sql<{ readonly sql: string }>`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cards'`;
    const ddl = cardsSql[0]?.sql ?? "";
    if (ddl.includes(p.present)) return;
    const header = /^CREATE TABLE\s+(?:"cards"|cards)\s*\(/;
    if (!ddl.includes(p.anchor) || !header.test(ddl)) {
      return yield* Effect.die(new Error(`${p.tag}: cards table not as expected`));
    }
    const next = ddl.replace(header, "CREATE TABLE cards_next (").replace(p.anchor, p.replacement);
    yield* sql.unsafe(next);
    const columns = (yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`)
      .map((c) => `"${c.name}"`)
      .join(", ");
    yield* sql.unsafe(`INSERT INTO cards_next (${columns}) SELECT ${columns} FROM cards`);
    yield* sql`CREATE TEMP TABLE m28_card_runs AS SELECT * FROM card_runs`;
    yield* sql`CREATE TEMP TABLE m28_card_attachments AS SELECT * FROM card_attachments`;
    yield* sql`CREATE TEMP TABLE m28_card_activity AS SELECT * FROM card_activity`;
    yield* sql`CREATE TEMP TABLE m28_worktree_cards AS SELECT id, card_id FROM worktrees WHERE card_id IS NOT NULL`;
    yield* sql`DROP TABLE cards`;
    yield* sql`ALTER TABLE cards_next RENAME TO cards`;
    yield* sql`INSERT INTO card_runs SELECT * FROM m28_card_runs WHERE id NOT IN (SELECT id FROM card_runs)`;
    yield* sql`INSERT INTO card_attachments SELECT * FROM m28_card_attachments
      WHERE NOT EXISTS (SELECT 1 FROM card_attachments a
        WHERE a.card_id = m28_card_attachments.card_id AND a.attachment_id = m28_card_attachments.attachment_id)`;
    yield* sql`INSERT INTO card_activity SELECT * FROM m28_card_activity WHERE id NOT IN (SELECT id FROM card_activity)`;
    yield* sql`UPDATE worktrees SET card_id = (SELECT card_id FROM m28_worktree_cards m WHERE m.id = worktrees.id)
      WHERE id IN (SELECT id FROM m28_worktree_cards)`;
    yield* sql`DROP TABLE m28_card_runs`;
    yield* sql`DROP TABLE m28_card_attachments`;
    yield* sql`DROP TABLE m28_card_activity`;
    yield* sql`DROP TABLE m28_worktree_cards`;
    for (const statement of CARD_SEARCH_TRIGGERS) yield* sql.unsafe(statement);
  });

/**
 * 0040 (harness-caused failures): `cards.attention` gains `harness-error` (a check failed because
 * of the harness, not the card: no automatic round spent), with `cards.harness_reason` (the key of
 * the card's last harness failure, e.g. `pnpm test: sandbox-denied`; NULL: none since it last
 * passed) and `cards.harness_count` (how many identical ones in a row: at 2 the card stops and a
 * "Harness: …" Todo card is opened), and `cards.sandbox_skips` (JSON `SandboxSkips`: the tests the
 * card's last passing merge check skipped in the sandbox; NULL: none). Idempotent.
 */
const cardHarnessMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* rebuildCardsAttention({
    tag: "0040",
    present: "'harness-error'",
    anchor: `${ATTENTIONS_0024},'rule-file','secret-found'`,
    added: "'harness-error'",
  });
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('cards')`;
  const has = (name: string) => columns.some((c) => c.name === name);
  if (!has("harness_reason")) yield* sql`ALTER TABLE cards ADD COLUMN harness_reason TEXT`;
  if (!has("harness_count")) yield* sql`ALTER TABLE cards ADD COLUMN harness_count INTEGER NOT NULL DEFAULT 0`;
  if (!has("sandbox_skips")) yield* sql`ALTER TABLE cards ADD COLUMN sandbox_skips TEXT`;
});

/**
 * 0041 MCP Apps (spec 2026-12-07-mcp-apps-design §3.3): a tool call's view, its HTML (third-party, served
 * only on `/frame` with the view's CSP), the call's input and its result. Never a connection config.
 */
const mcpAppViewsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS mcp_app_views (
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    tool_call_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    server TEXT NOT NULL,
    tool TEXT NOT NULL,
    resource_uri TEXT NOT NULL,
    html TEXT NOT NULL,
    csp_json TEXT NOT NULL,
    prefers_border INTEGER NOT NULL,
    tool_description TEXT NOT NULL,
    tool_input_json TEXT NOT NULL,
    result_json TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, tool_call_id)
  )`;
});

/**
 * 0044 (review convergence): `card_runs.reviewed_fingerprint`, JSON `{ head, treeSha256 }`, the
 * worktree a review run's verdict was given on (every verdict, not only an approve). A review
 * requested while the content still matches the last `changes` verdict's is not run again. NULL:
 * none recorded (older rows, or no verdict). Idempotent.
 */
const runReviewedFingerprintMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('card_runs')`;
  if (!columns.some((c) => c.name === "reviewed_fingerprint")) {
    yield* sql`ALTER TABLE card_runs ADD COLUMN reviewed_fingerprint TEXT`;
  }
});

/**
 * 0045 (owner-chat stop and cancel): `cards.attention` gains `cancelled` (the owner had the card
 * cancelled from their own chat: it waits in Backlog, never pulled or merged, until the owner moves
 * it again). Idempotent.
 */
const cardCancelledMigration = rebuildCardsAttention({
  tag: "0045",
  present: "'cancelled'",
  anchor: `${ATTENTIONS_0024},'rule-file','secret-found','harness-error'`,
  added: "'cancelled'",
});

/**
 * 0049 (2026-12-07, a card's branch updated from main before a run): `cards.attention` gains
 * `main-conflict` (a Review or Test run found merging main into the card's branch conflicts: the
 * card waits for its owner). Idempotent.
 */
const cardMainConflictMigration = rebuildCardsAttention({
  tag: "0049",
  present: "'main-conflict'",
  anchor: `${ATTENTIONS_0024},'rule-file','secret-found','harness-error','cancelled'`,
  added: "'main-conflict'",
});

/**
 * 0084 (AFT-565): `cards.attention` gains `needs-decision` (the card's agent stopped for the
 * owner's decision: the card waits in In progress with the question). Idempotent.
 *
 * The rebuild's `DROP TABLE cards` runs with foreign keys on, so SQLite's implicit delete fires
 * every `ON DELETE` action of the tables that depend on `cards` (directly or through each other):
 * since the last rebuild (0049) those grew past the four `rebuildCardsCheck` saves (goal_plans,
 * card_transitions, card_prechecks, card_comments, …). Every such table is snapshotted first and
 * put back row for row after it (`cardDependents`, read from the schema, so a later table is
 * covered too). The rebuild also drops the table's own indexes and triggers; the ones later
 * migrations made (0058's card transition triggers, the card keys' index, …) are put back.
 */
const cardNeedsDecisionMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cardsDdl = yield* sql<{ readonly sql: string }>`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cards'`;
  if ((cardsDdl[0]?.sql ?? "").includes("'needs-decision'")) return;
  const kept = yield* sql<{ readonly name: string; readonly sql: string }>`
    SELECT name, sql FROM sqlite_master WHERE tbl_name = 'cards' AND type IN ('index', 'trigger') AND sql IS NOT NULL`;
  const dependents = yield* cardDependents;
  const stash = (i: number) => `m84_dependent_${i}`;
  const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;
  for (const [i, table] of dependents.entries()) {
    yield* sql.unsafe(`CREATE TEMP TABLE ${stash(i)} AS SELECT * FROM ${quoted(table)}`);
  }
  yield* rebuildCardsAttention({
    tag: "0084",
    present: "'needs-decision'",
    anchor: `${ATTENTIONS_0024},'rule-file','secret-found','harness-error','cancelled','main-conflict'`,
    added: "'needs-decision'",
  });
  // Children first out, parents first in: every row back exactly as it was before the drop.
  for (const table of [...dependents].reverse()) yield* sql.unsafe(`DELETE FROM ${quoted(table)}`);
  for (const [i, table] of dependents.entries()) {
    yield* sql.unsafe(`INSERT INTO ${quoted(table)} SELECT * FROM ${stash(i)}`);
    yield* sql.unsafe(`DROP TABLE ${stash(i)}`);
  }
  const present = new Set(
    (yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE tbl_name = 'cards' AND type IN ('index', 'trigger')`).map(
      (r) => r.name,
    ),
  );
  for (const k of kept) if (!present.has(k.name)) yield* sql.unsafe(k.sql);
});

/**
 * The tables a drop of `cards` reaches through foreign keys (any `ON DELETE` action), directly or
 * through each other, `cards` itself left out: parents before their children.
 */
const cardDependents = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = (yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).map((t) => t.name);
  const parentsOf = new Map<string, ReadonlyArray<string>>();
  for (const name of tables) {
    const fks = yield* sql<{ readonly table: string }>`SELECT "table" FROM pragma_foreign_key_list(${name})`;
    parentsOf.set(name, fks.map((f) => f.table));
  }
  // Every table a path of foreign keys leads from to `cards`…
  const reached = new Set<string>(["cards"]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const name of tables) {
      if (!reached.has(name) && (parentsOf.get(name) ?? []).some((p) => reached.has(p))) {
        reached.add(name);
        grew = true;
      }
    }
  }
  reached.delete("cards");
  // …each placed once all of its parents among them are (a self-reference does not wait).
  const ordered: string[] = [];
  while (ordered.length < reached.size) {
    const next = [...reached].find(
      (name) => !ordered.includes(name) && (parentsOf.get(name) ?? []).every((p) => p === name || !reached.has(p) || ordered.includes(p)),
    );
    // A cycle among them (none today): the rest in schema order.
    if (next === undefined) {
      ordered.push(...[...reached].filter((name) => !ordered.includes(name)));
      break;
    }
    ordered.push(next);
  }
  return ordered;
});

/**
 * 0046 (Merge column, owner decision 2026-12-07): `cards.column_id` gains `merge`, between `test`
 * and `done`. The C3 merge queue lives there and Done means "on main". Cards in Done that the queue
 * still holds (`queued`, `merging`, `waiting`) or that it refused there (`failed`, `conflict`) move
 * to Merge, keeping their rank (unique within Done, so within the empty Merge too) and their merge
 * state; merged (and reverted, never queued) ones stay in Done. Idempotent: the rebuild is guarded
 * and the move finds nothing the second time.
 */
const mergeColumnMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* rebuildCardsCheck({
    tag: "0046",
    present: "'test','merge','done'",
    anchor: "'review','test','done'",
    replacement: "'review','test','merge','done'",
  });
  yield* sql`UPDATE cards SET column_id = 'merge'
    WHERE column_id = 'done' AND merge_state IN ('queued','merging','waiting','failed','conflict')`;
});

/**
 * 0048 thread move (spec 2026-12-07-thread-move-design): a thread's move state (`moving` on the
 * source while another machine takes it, `moved` once it went, `arriving` on the target until the
 * source commits), the other machine (JSON `{ name, hostId }`), and a one-time note for the agent's
 * next prompt. `thread_moves`: each move, on either side, with its progress.
 */
const threadMoveMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('threads')`;
  const has = (name: string) => columns.some((c) => c.name === name);
  if (!has("move_state")) yield* sql`ALTER TABLE threads ADD COLUMN move_state TEXT`;
  if (!has("moved_to")) yield* sql`ALTER TABLE threads ADD COLUMN moved_to TEXT`;
  if (!has("agent_note")) yield* sql`ALTER TABLE threads ADD COLUMN agent_note TEXT`;
  yield* sql`CREATE TABLE IF NOT EXISTS thread_moves (
    move_id TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('out','in')),
    mode TEXT NOT NULL CHECK (mode IN ('pull','push')),
    thread_id TEXT,
    source_thread_id TEXT,
    thread_ids TEXT,
    peer_thread_id TEXT,
    title TEXT NOT NULL,
    peer_name TEXT NOT NULL,
    peer_host_id TEXT,
    state TEXT NOT NULL,
    bytes_done INTEGER NOT NULL DEFAULT 0,
    bytes_total INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    manifest TEXT,
    imported TEXT,
    resumed INTEGER NOT NULL DEFAULT 0,
    worktree_removed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (move_id, direction)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS thread_moves_thread ON thread_moves(thread_id)`;
});

/**
 * 0050 thread move follow-ups (2026-12-07): `worktree_id`, the source's worktree as the bundle took
 * it (its removal after "resumed" no longer depends on the thread still existing: a deleted `moved`
 * stub sets `worktrees.thread_id` to NULL); `peer_abort`, a push the source aborted whose target has
 * not yet confirmed the abort (retried until it answers).
 */
const threadMoveFollowUpsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('thread_moves')`;
  const has = (name: string) => columns.some((c) => c.name === name);
  if (!has("worktree_id")) yield* sql`ALTER TABLE thread_moves ADD COLUMN worktree_id TEXT`;
  if (!has("peer_abort")) yield* sql`ALTER TABLE thread_moves ADD COLUMN peer_abort INTEGER NOT NULL DEFAULT 0`;
});

/**
 * 0051 (MCP servers, per project): the servers Aftermath manages for a project. `env_json` and
 * `headers_json` hold `[{ key, secret, value? }]`: a secret's value is never here (the Keychain,
 * through the desktop main). A name is unique within its project. Idempotent.
 */
const projectMcpServersMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS project_mcp_servers (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    transport TEXT NOT NULL,
    command TEXT NOT NULL,
    args_json TEXT NOT NULL,
    url TEXT NOT NULL,
    env_json TEXT NOT NULL,
    headers_json TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (project_id, name)
  )`;
});

/**
 * 0052 flaky-test policy (owner 2026-12-09): the flaky ledger, append-only. One row per test that
 * failed, then passed on its retry on the same branch, in a card's test run: `name` (spec › title),
 * the first attempt's `message`, the branch's `sha` (null: the suite did not say), `at`. A deleted
 * card or run leaves its rows (the evidence outlives the card).
 */
const testFlakesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS test_flakes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    card_id TEXT,
    card_title TEXT NOT NULL,
    run_id TEXT,
    name TEXT NOT NULL,
    message TEXT NOT NULL,
    sha TEXT,
    at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS test_flakes_project_at ON test_flakes (project_id, at)`;
});

/**
 * 0053 follow-up kinds (owner decision 2026-12-08): `cards.kind` (NULL: an ordinary card;
 * `follow-up`: an approve's minor and nit findings, `follow-up-batch`: the weekly card collecting
 * them), `cards.follow_up_keys` (JSON array: the keys of the findings a follow-up card holds, for
 * dedupe; NULL: none), `cards.follow_up_of` (an archived follow-up card: the weekly card that
 * collected it), and `scheduled_tasks.action` (NULL: an agent task; `follow-ups`: the weekly batch).
 * The follow-up cards opened before (title "Follow-ups: …", opened by the harness) become
 * `follow-up`. Idempotent.
 */
const followUpKindsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cardColumns = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('cards')`;
  const hasCard = (name: string) => cardColumns.some((c) => c.name === name);
  if (!hasCard("kind")) yield* sql`ALTER TABLE cards ADD COLUMN kind TEXT`;
  if (!hasCard("follow_up_keys")) yield* sql`ALTER TABLE cards ADD COLUMN follow_up_keys TEXT`;
  if (!hasCard("follow_up_of")) yield* sql`ALTER TABLE cards ADD COLUMN follow_up_of TEXT`;
  const taskColumns = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('scheduled_tasks')`;
  if (!taskColumns.some((c) => c.name === "action")) yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN action TEXT`;
  yield* sql`UPDATE cards SET kind = 'follow-up'
    WHERE kind IS NULL AND title LIKE 'Follow-ups: %'
      AND id IN (SELECT card_id FROM card_activity
                 WHERE text = 'Opened by the harness: minor and nit findings of an approved review')`;
});

/**
 * 0085 custom columns (UI v3 P7b): `cards.column_def_id`, the board column (`BoardColumnDef.id`)
 * the card sits in within its stage (`column_id`); NULL: the stage's first column. Idempotent.
 */
const cardColumnDefMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cardColumns = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('cards')`;
  if (!cardColumns.some((c) => c.name === "column_def_id")) yield* sql`ALTER TABLE cards ADD COLUMN column_def_id TEXT`;
});

/**
 * 0086 chat details (UI v3 P8d): `threads.archived_at`, when the owner archived the chat (NULL:
 * not archived; an archived chat reads as hidden), and `threads.pinned_files`, the chat's pinned
 * file paths as a JSON array (NULL: none). Idempotent.
 */
const chatDetailsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('threads')`;
  if (!columns.some((c) => c.name === "archived_at")) yield* sql`ALTER TABLE threads ADD COLUMN archived_at TEXT`;
  if (!columns.some((c) => c.name === "pinned_files")) yield* sql`ALTER TABLE threads ADD COLUMN pinned_files TEXT`;
});

/**
 * 0088 board archive and icon (UI v3 P8a): `projects.archived_at` (ISO; NULL: not archived) and
 * `projects.icon` (a `BOARD_ICONS` name; NULL: the Aftermath mark). Idempotent.
 */
const projectArchiveIconMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('projects')`;
  if (!columns.some((c) => c.name === "archived_at")) yield* sql`ALTER TABLE projects ADD COLUMN archived_at TEXT`;
  if (!columns.some((c) => c.name === "icon")) yield* sql`ALTER TABLE projects ADD COLUMN icon TEXT`;
});

/**
 * 0089 acceptance tests first (AFT-609): `cards.acceptance` (a card's recorded acceptance tests,
 * JSON `AcceptanceTests`; NULL: none) and `cards.acceptance_gate` (1: the agent stops for the
 * owner's OK on them; 0: off). Idempotent.
 */
const cardAcceptanceMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('cards')`;
  if (!columns.some((c) => c.name === "acceptance")) yield* sql`ALTER TABLE cards ADD COLUMN acceptance TEXT`;
  if (!columns.some((c) => c.name === "acceptance_gate")) {
    yield* sql`ALTER TABLE cards ADD COLUMN acceptance_gate INTEGER NOT NULL DEFAULT 0`;
  }
});

/**
 * 0090 loops (AFT-586): a chat's `/loop` is a scheduled task whose runs go to that chat
 * (`loop_thread_id`), on its cron or self-paced (`loop_mode`), ending itself at `loop_expires_at`.
 * `loop_reason`: the agent's last reason (or why it ended, `loop_ended_reason`). A run's
 * `no_change` is the agent's "nothing changed" mark. Idempotent.
 */
const loopsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const taskColumns = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('scheduled_tasks')`;
  const add = (name: string) => !taskColumns.some((c) => c.name === name);
  if (add("loop_thread_id")) yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN loop_thread_id TEXT`;
  if (add("loop_mode")) yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN loop_mode TEXT`;
  if (add("loop_expires_at")) yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN loop_expires_at INTEGER`;
  if (add("loop_reason")) yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN loop_reason TEXT`;
  if (add("loop_ended_reason")) yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN loop_ended_reason TEXT`;
  yield* sql`CREATE INDEX IF NOT EXISTS scheduled_tasks_loop_thread ON scheduled_tasks (loop_thread_id) WHERE loop_thread_id IS NOT NULL`;
  const runColumns = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('scheduled_task_runs')`;
  if (!runColumns.some((c) => c.name === "no_change")) {
    yield* sql`ALTER TABLE scheduled_task_runs ADD COLUMN no_change INTEGER NOT NULL DEFAULT 0`;
  }
});

/**
 * 0055 goal cards (owner decision 2026-12-11): `cards.kind` may be `goal`, and `cards.parent_id`
 * points a child card at its goal (NULL: no goal). Exactly two levels, checked by the server
 * (`kanban/goals.ts`). No foreign key (a column with one cannot be dropped again): a deleted goal
 * clears its children's link itself (`Cards.remove`), leaving them ordinary cards. Idempotent.
 */
const goalCardsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cardColumns = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('cards')`;
  if (!cardColumns.some((c) => c.name === "parent_id")) yield* sql`ALTER TABLE cards ADD COLUMN parent_id TEXT`;
  yield* sql`CREATE INDEX IF NOT EXISTS cards_parent ON cards (parent_id) WHERE parent_id IS NOT NULL`;
});

/**
 * 0056 goal plans (Goals 3, owner decision 2026-12-11): one row per planned goal (`goal_id`): its
 * plan's state (`planning`, `draft`, `applied`, `failed`), the plan (`plan_json`: cards, reasons,
 * single), the planning chat and turn, the error, and who applied it. Goes with its goal.
 */
const goalPlansMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS goal_plans (
    goal_id TEXT PRIMARY KEY REFERENCES cards(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('planning', 'draft', 'applied', 'failed')),
    replan INTEGER NOT NULL DEFAULT 0,
    plan_json TEXT NOT NULL DEFAULT '{"cards":[],"reasons":"","single":false}',
    thread_id TEXT,
    turn_id TEXT,
    error TEXT,
    applied_by TEXT CHECK (applied_by IS NULL OR applied_by IN ('owner', 'auto')),
    applied_at TEXT,
    applied_card_ids TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS goal_plans_project ON goal_plans (project_id)`;
});

/**
 * 0087 skill uses (UI v3 P8c, Skills' "N uses"): one row per `Skill` tool call an agent made, kept
 * by a trigger on `messages` (a `tool-call` event whose tool is `Skill`; the skill's name is its
 * input's `skill`, or `command` as older CLIs sent it), so Skills counts the last 30 days with one
 * index range instead of scanning every chat. Existing chats are back-filled once. Rows are not tied
 * to their thread: a deleted chat's uses still count. Idempotent.
 */
const SKILL_USE_AT_MS = (at: string) => `CAST((julianday(${at}) - 2440587.5) * 86400000 AS INTEGER)`;
const SKILL_USE_NAME = (body: string) => `COALESCE(json_extract(${body}, '$.input.skill'), json_extract(${body}, '$.input.command'))`;
export const skillUsesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const existed = (yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'skill_uses'`)[0]?.n ?? 0;
  yield* sql`CREATE TABLE IF NOT EXISTS skill_uses (skill TEXT NOT NULL, at_ms INTEGER NOT NULL)`;
  yield* sql`CREATE INDEX IF NOT EXISTS skill_uses_at ON skill_uses (at_ms, skill)`;
  yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS messages_skill_use_ai AFTER INSERT ON messages
    WHEN NEW.type = 'tool-call' AND json_valid(NEW.body) AND json_extract(NEW.body, '$.name') = 'Skill'
      AND typeof(${SKILL_USE_NAME("NEW.body")}) = 'text' AND julianday(NEW.at) IS NOT NULL
    BEGIN
      INSERT INTO skill_uses (skill, at_ms) VALUES (substr(${SKILL_USE_NAME("NEW.body")}, 1, 200), ${SKILL_USE_AT_MS("NEW.at")});
    END`);
  if (Number(existed) === 0) {
    yield* sql.unsafe(`INSERT INTO skill_uses (skill, at_ms)
      SELECT substr(${SKILL_USE_NAME("body")}, 1, 200), ${SKILL_USE_AT_MS("at")} FROM messages
      WHERE type = 'tool-call' AND json_valid(body) AND json_extract(body, '$.name') = 'Skill'
        AND typeof(${SKILL_USE_NAME("body")}) = 'text' AND julianday(at) IS NOT NULL`);
  }
});

/**
 * 0091 performance indexes, materialized thread turn state (`last_seq`, `last_turn_errored`), and
 * `usage_models.turn_id` covering indexes.
 *
 * - Adds missing indexes on hot query/join columns (`card_runs`, `threads`, `card_transitions`,
 *   `cards`, `review_findings`) to eliminate full table scans.
 * - Materializes `threads.last_seq` and `threads.last_turn_errored` via `messages` triggers so
 *   `Threads.listByProject`/`listAll` never scan `messages` or run `group_concat` over every
 *   `text-delta` on every `workspaceChanged` tick.
 * - Adds `usage_models.turn_id` with covering indexes (`usage_models_at`, `usage_models_account_at`)
 *   so `byModel` and `byAccountModel` stay 100% index-only with no heap lookups into `usage_turns`.
 * Idempotent.
 */
const LAST_TURN_ERRORED_EXPR = (ref: string) => `CASE
  WHEN ${ref}.type = 'turn-failed' THEN 1
  WHEN ${ref}.type = 'turn-interrupted' THEN CASE WHEN COALESCE(json_extract(${ref}.body, '$.reason'), 'user') <> 'user' THEN 1 ELSE 0 END
  ELSE CASE WHEN EXISTS (SELECT 1 FROM messages u WHERE u.thread_id = ${ref}.thread_id AND u.turn_id = ${ref}.turn_id
      AND u.type = 'user-message'
      AND (json_extract(u.body, '$.text') <> '' OR COALESCE(json_array_length(u.body, '$.attachments'), 0) > 0)
      AND substr(ltrim(json_extract(u.body, '$.text')), 1, 1) <> '/')
    AND NOT EXISTS (SELECT 1 FROM messages x WHERE x.thread_id = ${ref}.thread_id AND x.turn_id = ${ref}.turn_id
      AND x.type IN ('tool-call', 'approval-request'))
    AND NOT EXISTS (SELECT 1 FROM (
        SELECT group_concat(t, '') AS part FROM (
          SELECT json_extract(d.body, '$.partId') AS pid, json_extract(d.body, '$.text') AS t
          FROM messages d WHERE d.thread_id = ${ref}.thread_id AND d.turn_id = ${ref}.turn_id
            AND d.type = 'text-delta' ORDER BY d.seq)
        GROUP BY pid)
      WHERE trim(part, ' ' || char(9, 10, 13)) NOT IN ('', 'No response requested.'))
  THEN 1 ELSE 0 END
END`;

const perfIndexesAndThreadStateMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // 1. Missing hot-path indexes.
  yield* sql`CREATE INDEX IF NOT EXISTS card_runs_turn_id ON card_runs(turn_id) WHERE turn_id IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS card_runs_card_kind_seq ON card_runs(card_id, kind, seq)`;
  yield* sql`CREATE INDEX IF NOT EXISTS card_runs_ended_at ON card_runs(ended_at) WHERE ended_at IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS threads_agent_session ON threads(agent_session_id) WHERE agent_session_id IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS card_transitions_card_field_value_at ON card_transitions(card_id, field, value, at)`;
  yield* sql`CREATE INDEX IF NOT EXISTS cards_created_by_thread ON cards(created_by_thread_id) WHERE created_by_thread_id IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS cards_created_by_task_run ON cards(created_by_task_run) WHERE created_by_task_run IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS cards_project_source_url ON cards(project_id, source_url) WHERE source_url IS NOT NULL`;
  yield* sql`CREATE INDEX IF NOT EXISTS review_findings_source_card ON review_findings(source_card_id, route)`;

  // 2. Materialized `threads.last_seq` and `threads.last_turn_errored`.
  const threadColumns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('threads')`;
  const hasLastSeq = threadColumns.some((c) => c.name === "last_seq");
  const hasLastTurnErrored = threadColumns.some((c) => c.name === "last_turn_errored");
  if (!hasLastSeq) yield* sql`ALTER TABLE threads ADD COLUMN last_seq INTEGER NOT NULL DEFAULT 0`;
  if (!hasLastTurnErrored) yield* sql`ALTER TABLE threads ADD COLUMN last_turn_errored INTEGER NOT NULL DEFAULT 0`;
  if (!hasLastSeq || !hasLastTurnErrored) {
    yield* sql.unsafe(`UPDATE threads SET
      last_seq = COALESCE((SELECT MAX(m.seq) FROM messages m WHERE m.thread_id = threads.id), 0),
      last_turn_errored = COALESCE((SELECT ${LAST_TURN_ERRORED_EXPR("e")}
        FROM messages e WHERE e.thread_id = threads.id
          AND e.type IN ('turn-completed', 'turn-failed', 'turn-interrupted')
        ORDER BY e.seq DESC LIMIT 1), 0)`);
  }
  yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS messages_thread_last_seq_ai AFTER INSERT ON messages
    BEGIN
      UPDATE threads SET last_seq = NEW.seq WHERE id = NEW.thread_id AND last_seq < NEW.seq;
    END`);
  yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS messages_thread_last_errored_ai AFTER INSERT ON messages
    WHEN NEW.type IN ('turn-completed', 'turn-failed', 'turn-interrupted')
    BEGIN
      UPDATE threads SET last_turn_errored = ${LAST_TURN_ERRORED_EXPR("NEW")}
      WHERE id = NEW.thread_id
        AND NOT EXISTS (
          SELECT 1 FROM messages e
          WHERE e.thread_id = NEW.thread_id AND e.seq > NEW.seq
            AND e.type IN ('turn-completed', 'turn-failed', 'turn-interrupted')
        );
    END`);
  yield* sql.unsafe(`CREATE TRIGGER IF NOT EXISTS messages_thread_state_ad AFTER DELETE ON messages
    BEGIN
      UPDATE threads SET
        last_seq = COALESCE((SELECT MAX(m.seq) FROM messages m WHERE m.thread_id = OLD.thread_id), 0),
        last_turn_errored = COALESCE((SELECT ${LAST_TURN_ERRORED_EXPR("e")}
          FROM messages e WHERE e.thread_id = OLD.thread_id
            AND e.type IN ('turn-completed', 'turn-failed', 'turn-interrupted')
          ORDER BY e.seq DESC LIMIT 1), 0)
      WHERE id = OLD.thread_id;
    END`);

  // 3. Covering `usage_models.turn_id` to eliminate heap lookups into `usage_turns`.
  const usageModelColumns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('usage_models')`;
  if (!usageModelColumns.some((c) => c.name === "turn_id")) {
    yield* sql`ALTER TABLE usage_models ADD COLUMN turn_id TEXT`;
    yield* sql`UPDATE usage_models SET turn_id = (
      SELECT t.turn_id FROM usage_turns t WHERE t.thread_id = usage_models.thread_id AND t.seq = usage_models.seq
    ) WHERE turn_id IS NULL`;
  }
  yield* sql`CREATE TRIGGER IF NOT EXISTS usage_models_turn_id_ai AFTER INSERT ON usage_models
    WHEN NEW.turn_id IS NULL
    BEGIN
      UPDATE usage_models SET turn_id = (
        SELECT t.turn_id FROM usage_turns t WHERE t.thread_id = NEW.thread_id AND t.seq = NEW.seq
      ) WHERE thread_id = NEW.thread_id AND seq = NEW.seq AND model = NEW.model;
    END`;
  yield* sql`DROP INDEX IF EXISTS usage_models_at`;
  yield* sql`CREATE INDEX usage_models_at ON usage_models(at_ms, agent, model, turn_id, input_tokens, output_tokens, cache_read_tokens, cost_usd)`;
  yield* sql`DROP INDEX IF EXISTS usage_models_account_at`;
  yield* sql`CREATE INDEX usage_models_account_at ON usage_models(account_id, at_ms, agent, model, turn_id, input_tokens, output_tokens, cache_read_tokens, cost_usd)`;
});

/** 0093 (AFT-642): `threads.effort`, the effort the next turn runs with (NULL: the model's default). */
const threadEffortMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cols = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('threads')`;
  if (!cols.some((c) => c.name === "effort")) yield* sql`ALTER TABLE threads ADD COLUMN effort TEXT`;
});

/**
 * 0094 (AFT-651): `threads.handoff_pending`, the agent switch whose context handoff the next turn
 * still has to deliver (JSON `{fromAgent, fromModel}`); NULL once delivered or with none. Idempotent.
 */
const threadHandoffMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cols = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('threads')`;
  if (!cols.some((c) => c.name === "handoff_pending")) yield* sql`ALTER TABLE threads ADD COLUMN handoff_pending TEXT`;
});

/** 0095: `threads.triage`, the owner's Later or Done mark in the sidebar (JSON `ThreadTriage`); NULL when not marked. Idempotent. */
const threadTriageMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cols = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('threads')`;
  if (!cols.some((c) => c.name === "triage")) yield* sql`ALTER TABLE threads ADD COLUMN triage TEXT`;
});

/** 0106: `threads.position`, where the owner put the thread by hand in its part of the list (NULL: nowhere). Idempotent. */
const threadPositionMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cols = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('threads')`;
  if (!cols.some((c) => c.name === "position")) yield* sql`ALTER TABLE threads ADD COLUMN position INTEGER`;
});

/**
 * 0097: who besides the owner reads a thread. `threads.shared_at`: when it was shared with everyone on
 * the project; NULL (how a thread starts, and every plain thread made before): only the owner and
 * `created_by`, the remote account that started it (NULL: the owner). The board's own chats are shared
 * with the board. `created_by` of earlier threads comes from their `remote_activity` line. Idempotent.
 */
const threadSharedMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cols = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('threads')`;
  if (!cols.some((c) => c.name === "created_by")) {
    yield* sql`ALTER TABLE threads ADD COLUMN created_by TEXT`;
    yield* sql`UPDATE threads SET created_by = (
      SELECT json_extract(ra.actor, '$.accountId') FROM remote_activity ra
      JOIN remote_accounts acc ON acc.id = json_extract(ra.actor, '$.accountId') AND acc.kind != 'owner'
      WHERE ra.thread_id = threads.id AND ra.text LIKE '%Created (permission mode %' ORDER BY ra.at LIMIT 1)`;
  }
  if (!cols.some((c) => c.name === "shared_at")) {
    yield* sql`ALTER TABLE threads ADD COLUMN shared_at TEXT`;
    yield* sql`UPDATE threads SET shared_at = created_at WHERE parent_thread_id IS NOT NULL
      OR EXISTS (SELECT 1 FROM cards WHERE cards.thread_id = threads.id)
      OR EXISTS (SELECT 1 FROM card_runs WHERE card_runs.thread_id = threads.id)
      OR EXISTS (SELECT 1 FROM worktrees WHERE worktrees.thread_id = threads.id AND worktrees.origin = 'card')`;
  }
});

/**
 * 0092 (project-free daily chats): adds `projects.kind` (`'project' | 'general'`) and a partial
 * unique index guaranteeing at most one built-in `'general'` workspace row. Idempotent.
 */
const generalProjectMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cols = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('projects')`;
  if (!cols.some((c) => c.name === "kind")) {
    yield* sql`ALTER TABLE projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'project' CHECK (kind IN ('project', 'general'))`;
  }
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS projects_one_general ON projects(kind) WHERE kind = 'general'`;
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
  "0009_accounts": accounts,
  "0010_search": search,
  "0011_bookmarks": bookmarksMigration,
  "0012_worktree_origin": worktreeOrigin,
  "0013_board_test_column": boardTestColumn,
  "0014_card_run_test_report": cardRunTestReport,
  "0015_agent_card_tools": agentCardTools,
  "0016_auth": authMigration,
  "0017_remote": remoteMigration,
  "0018_attachment_account": attachmentAccountMigration,
  "0019_actor": actorMigration,
  "0020_remote_activity": remoteActivityMigration,
  "0021_message_queue": messageQueueMigration,
  "0022_project_allowed_paths": projectAllowedPathsMigration,
  "0023_thread_pins": threadPinsMigration,
  "0024_kanban_pipeline": kanbanPipeline,
  "0025_card_subchats": cardSubchatsMigration,
  "0026_card_run_approval": cardRunApprovalMigration,
  "0027_card_dependencies": cardDependenciesMigration,
  "0028_card_attention_gates": cardAttentionGates,
  "0029_card_non_owner_author": cardNonOwnerAuthorMigration,
  "0030_run_retry": runRetryMigration,
  "0031_card_progress": cardProgressMigration,
  "0032_run_resume": runResumeMigration,
  "0033_run_rate_limit_streak": runRateLimitStreakMigration,
  "0034_run_stop": runStopMigration,
  "0035_git_ref_moves": gitRefMovesMigration,
  "0036_card_merge": cardMergeMigration,
  "0037_outside_sessions": outsideSessionsMigration,
  "0038_scm_undo": scmUndoMigration,
  "0039_scheduled_tasks": scheduledTasksMigration,
  "0040_card_harness": cardHarnessMigration,
  "0041_mcp_app_views": mcpAppViewsMigration,
  "0042_iphone_devices": iphoneDevicesMigration,
  "0043_noise_keys": noiseKeysMigration,
  "0044_run_reviewed_fingerprint": runReviewedFingerprintMigration,
  "0045_card_cancelled": cardCancelledMigration,
  "0046_merge_column": mergeColumnMigration,
  "0047_push": pushMigration,
  "0048_thread_move": threadMoveMigration,
  "0049_card_main_conflict": cardMainConflictMigration,
  "0050_thread_move_follow_ups": threadMoveFollowUpsMigration,
  "0051_project_mcp_servers": projectMcpServersMigration,
  "0052_test_flakes": testFlakesMigration,
  "0053_follow_up_kinds": followUpKindsMigration,
  "0054_auth_methods": authMethodsMigration,
  "0055_goal_cards": goalCardsMigration,
  "0056_goal_plans": goalPlansMigration,
  "0057_notes": notesMigration,
  "0058_card_metrics": cardMetricsMigration,
  "0059_board_reports": boardReportsMigration,
  "0060_card_prechecks": cardPrechecksMigration,
  "0061_auth_account": authAccountMigration,
  "0062_card_risk": cardRiskMigration,
  "0063_outcomes": outcomesMigration,
  "0064_problem_reports": problemReportsMigration,
  "0065_card_fields": cardFieldsMigration,
  "0066_machines": machinesMigration,
  "0067_project_environments": projectEnvironmentsMigration,
  "0068_card_comments": cardCommentsMigration,
  "0069_main_test_results": mainTestResultsMigration,
  "0070_test_quarantine": testQuarantineMigration,
  "0071_card_source": cardSourceMigration,
  "0072_problem_report_stale": problemReportStaleMigration,
  "0073_grant_permissions": grantPermissionsMigration,
  "0074_codex_default": codexDefaultAccountMigration,
  "0075_account_api_keys": accountApiKeysMigration,
  "0076_card_account_attribution": cardAccountAttributionMigration,
  "0077_guest_links": guestLinksMigration,
  "0078_antigravity_default": antigravityDefaultAccountMigration,
  "0079_agent_credential": agentCredentialMigration,
  "0080_session_search": sessionSearchMigration,
  "0081_card_keys": cardKeysMigration,
  "0082_muse_default": museDefaultAccountMigration,
  "0083_background_jobs": backgroundJobsMigration,
  "0084_card_needs_decision": cardNeedsDecisionMigration,
  "0085_card_column_def": cardColumnDefMigration,
  "0086_chat_details": chatDetailsMigration,
  "0087_skill_uses": skillUsesMigration,
  "0088_project_archive_icon": projectArchiveIconMigration,
  "0089_card_acceptance": cardAcceptanceMigration,
  "0090_loops": loopsMigration,
  "0091_perf_indexes_and_thread_state": perfIndexesAndThreadStateMigration,
  "0092_general_project": generalProjectMigration,
  "0093_thread_effort": threadEffortMigration,
  "0094_thread_handoff": threadHandoffMigration,
  "0095_thread_triage": threadTriageMigration,
  "0096_background_job_titles": backgroundJobTitlesMigration,
  "0097_thread_shared": threadSharedMigration,
  "0098_artifacts": artifactsMigration,
  "0099_design_comments": designCommentsMigration,
  "0100_artifact_shares": artifactSharesMigration,
  "0101_card_keep_sandboxed": cardKeepSandboxedMigration,
  "0102_check_attestations": checkAttestationsMigration,
  "0103_worktree_slots": worktreeSlotsMigration,
  "0104_card_stacks": cardStacksMigration,
  "0105_ci_step_telemetry": ciStepTelemetryMigration,
  "0106_thread_position": threadPositionMigration,
  "0107_thread_move_start": threadMoveStartMigration,
  "0108_design_stickies": designStickiesMigration,
  "0109_background_job_port": backgroundJobPortMigration,
  "0110_automation_events": automationEventsMigration,
  "0111_project_repos": projectReposMigration,
  "0112_thread_pulls": threadPullsMigration,
  "0113_push_live": pushLiveMigration,
  "0114_more_agents": moreAgentsMigration,
  "0115_forge_accounts": forgeAccountsMigration,
  "0116_bots": botsMigration,
  "0117_bot_people": botPeopleMigration,
  "0118_bot_keys": botKeysMigration,
  "0119_bot_covers": botCoversMigration,
  "0120_bot_work": botWorkMigration,
};
