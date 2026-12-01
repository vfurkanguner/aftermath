import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { undoMigrationsSinceAuth } from "./later-migrations";

/*
 * Phase 9: undoing migration `0009_accounts` (pre-flight A5, A9, A10), shared by every test that
 * needs a database from before it: phase 4b's 0003 downgrade, phase 5b's usage re-migration and
 * phase 9's `usage-migration-backfill` (a 10k-turn DB at 0008 that must boot through 0009).
 *
 * 0009 creates `accounts` (+ its name index) and the `accounts.default.<kind>` setting; adds
 * `threads.account_id`, `threads.sandbox`, `cards.account_id`, `usage_turns.account_id`,
 * `usage_models.account_id` and two account-leading indexes; rebuilds `rate_limits` keyed by
 * `(account_id, "window")`; and re-creates the stored usage trigger with the account columns.
 * What to undo is read from the database itself (columns, indexes and triggers that mention
 * `account_id`), so the exact index and trigger names never need repeating here. The app must be closed.
 */

const DB_FILE = "aftermath.db";
export const ACCOUNTS_MIGRATION_ID = 9;
const ACCOUNT_COLUMN = "account_id";
const SANDBOX_COLUMN = "sandbox";
/** Tables 0009 adds columns to, with those columns. */
const ADDED_COLUMNS: ReadonlyArray<readonly [table: string, columns: readonly string[]]> = [
  ["threads", [ACCOUNT_COLUMN, SANDBOX_COLUMN]],
  ["cards", [ACCOUNT_COLUMN]],
  ["usage_turns", [ACCOUNT_COLUMN]],
  ["usage_models", [ACCOUNT_COLUMN]],
];
const DEFAULT_ACCOUNT_SETTING = "accounts.default.%";
/** 0005's `rate_limits`, exactly (the shape every migration before 0009 left). */
const RATE_LIMITS_V1 = `CREATE TABLE rate_limits (
    agent TEXT NOT NULL,
    "window" TEXT NOT NULL,
    status TEXT NOT NULL,
    used_pct REAL,
    resets_at TEXT,
    observed_at TEXT NOT NULL,
    PRIMARY KEY (agent, "window")
  )`;
const RATE_LIMITS_V1_TMP = "rate_limits_v1_tmp";
/** The account column in a stored trigger's column lists (`…, account_id)`) and value lists (`…, t.account_id`). */
const ACCOUNT_IN_TRIGGER = /,\s*(?:[a-z]\.)?account_id\b/g;

const columnsOf = (db: DatabaseSync, table: string): string[] =>
  (db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((r) => r.name);

const tableExists = (db: DatabaseSync, table: string): boolean =>
  db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;

export type AccountsUndo = {
  droppedColumns: string[];
  droppedIndexes: string[];
  restoredTriggers: string[];
  rateLimitsRebuilt: boolean;
  rateLimitRows: number;
};

/**
 * Undoes 0009 on an open database (idempotent: a database without it is left as is, apart from the
 * ledger rows from 0009 on). Order: the triggers that read the account columns go first (SQLite
 * refuses to drop a column a trigger or an index uses), then the indexes, the columns and the
 * `accounts` table; `rate_limits` gets 0005's shape back with its rows (one per window, newest
 * observation wins); finally the triggers are re-created without the account column.
 */
export function undoAccountsMigration(db: DatabaseSync): AccountsUndo {
  const out: AccountsUndo = { droppedColumns: [], droppedIndexes: [], restoredTriggers: [], rateLimitsRebuilt: false, rateLimitRows: 0 };
  // A no-op inside a transaction: callers that open one turn foreign keys off before it.
  db.exec("PRAGMA foreign_keys = OFF");
  // Phase 10's later migrations (0010 search, 0011 bookmarks, 0012 worktree origin) go first: a
  // database brought back to 0008 must not keep their objects, or their re-run fails at boot.
  undoPhase10Schema(db);
  const triggers = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%account_id%'")
    .all() as { name: string; sql: string }[];
  for (const t of triggers) db.exec(`DROP TRIGGER "${t.name}"`);
  const indexes = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL AND (sql LIKE '%account_id%' OR tbl_name = 'accounts')",
    )
    .all() as { name: string }[];
  for (const i of indexes) {
    db.exec(`DROP INDEX "${i.name}"`);
    out.droppedIndexes.push(i.name);
  }
  for (const [table, columns] of ADDED_COLUMNS) {
    if (!tableExists(db, table)) continue;
    const have = columnsOf(db, table);
    for (const column of columns) {
      if (!have.includes(column)) continue;
      db.exec(`ALTER TABLE "${table}" DROP COLUMN "${column}"`);
      out.droppedColumns.push(`${table}.${column}`);
    }
  }
  db.exec("DROP TABLE IF EXISTS accounts");
  if (tableExists(db, "rate_limits") && columnsOf(db, "rate_limits").includes(ACCOUNT_COLUMN)) {
    db.exec(`DROP TABLE IF EXISTS ${RATE_LIMITS_V1_TMP}`);
    db.exec(RATE_LIMITS_V1.replace("CREATE TABLE rate_limits", `CREATE TABLE ${RATE_LIMITS_V1_TMP}`));
    db.exec(
      `INSERT OR REPLACE INTO ${RATE_LIMITS_V1_TMP} (agent, "window", status, used_pct, resets_at, observed_at)
       SELECT agent, "window", status, used_pct, resets_at, observed_at FROM rate_limits ORDER BY observed_at`,
    );
    db.exec("DROP TABLE rate_limits");
    db.exec(`ALTER TABLE ${RATE_LIMITS_V1_TMP} RENAME TO rate_limits`);
    out.rateLimitsRebuilt = true;
    out.rateLimitRows = Number((db.prepare("SELECT COUNT(*) AS n FROM rate_limits").get() as { n: number }).n);
  }
  for (const t of triggers) {
    const v1 = t.sql.replace(ACCOUNT_IN_TRIGGER, "");
    if (v1.includes(ACCOUNT_COLUMN)) throw new Error(`undo 0009: trigger ${t.name} still names ${ACCOUNT_COLUMN} after the rewrite`);
    db.exec(v1);
    out.restoredTriggers.push(t.name);
  }
  if (tableExists(db, "settings")) db.prepare("DELETE FROM settings WHERE key LIKE ?").run(DEFAULT_ACCOUNT_SETTING);
  db.prepare("DELETE FROM effect_sql_migrations WHERE migration_id >= ?").run(ACCOUNTS_MIGRATION_ID);
  return out;
}

export type Phase10Undo = { droppedTriggers: string[]; droppedTables: string[]; droppedOrigin: boolean };

/** Search, file-path and bookmark objects (0010, 0011), by name. */
const PHASE10_TABLES = "(name LIKE 'search\\_%' ESCAPE '\\' OR name LIKE 'file\\_path%' ESCAPE '\\' OR name LIKE 'file\\_index%' ESCAPE '\\' OR name = 'bookmarks')";

/**
 * Undoes phase 10's migrations on an open database (idempotent; ledger rows are the caller's):
 * triggers whose SQL names a search, file-path or bookmark table, then the FTS5 virtual tables
 * (which take their shadow tables with them), then the plain tables, then `worktrees.origin`
 * (0012; its column CHECK is its own, so SQLite allows the drop).
 */
export function undoPhase10Schema(db: DatabaseSync): Phase10Undo {
  const out: Phase10Undo = { droppedTriggers: [], droppedTables: [], droppedOrigin: false };
  // 0016 and later run again after any downgrade below them: their objects go too.
  undoMigrationsSinceAuth(db);
  // Review B5 (downgradeTo0011's rule): chat worktree rows have no meaning before 0012; dropping
  // `origin` under them would silently turn them into card rows. Refuse before touching anything.
  if (tableExists(db, "worktrees") && columnsOf(db, "worktrees").includes("origin")) {
    const chats = Number((db.prepare("SELECT COUNT(*) AS n FROM worktrees WHERE origin = 'chat'").get() as { n: number }).n);
    if (chats > 0) throw new Error(`undoPhase10Schema: ${chats} chat worktree rows exist (no meaning before 0012)`);
  }
  const triggers = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND (sql LIKE '%search\\_%' ESCAPE '\\' OR sql LIKE '%file\\_path%' ESCAPE '\\' OR sql LIKE '%file\\_index%' ESCAPE '\\' OR sql LIKE '%bookmarks%')",
    )
    .all() as { name: string }[];
  for (const t of triggers) {
    db.exec(`DROP TRIGGER IF EXISTS "${t.name}"`);
    out.droppedTriggers.push(t.name);
  }
  const virtual = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%' AND ${PHASE10_TABLES}`).all() as { name: string }[];
  for (const v of virtual) {
    db.exec(`DROP TABLE IF EXISTS "${v.name}"`);
    out.droppedTables.push(v.name);
  }
  const plain = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND ${PHASE10_TABLES}`).all() as { name: string }[];
  for (const p of plain) {
    db.exec(`DROP TABLE IF EXISTS "${p.name}"`);
    out.droppedTables.push(p.name);
  }
  if (tableExists(db, "worktrees") && columnsOf(db, "worktrees").includes("origin")) {
    db.exec('ALTER TABLE worktrees DROP COLUMN "origin"');
    out.droppedOrigin = true;
  }
  const left = db.prepare(`SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger') AND ${PHASE10_TABLES}`).all() as { name: string }[];
  if (left.length > 0) throw new Error(`undoPhase10Schema left ${left.length} objects`);
  return out;
}

/** The database as it was at schema 0008 (phase 8): the next boot runs 0009 on it. The app must be closed. */
export function downgradeTo0008(dataDir: string): AccountsUndo {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    // Outside the transaction: SQLite ignores this pragma inside one.
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = undoAccountsMigration(db);
      db.exec("COMMIT");
      return out;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}
