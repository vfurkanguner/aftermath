import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { undoAccountsMigration } from "./accounts-migration";

/*
 * Phase 5b: usage seeding and reads, straight on the app's SQLite file through `node:sqlite`.
 * Every writer runs with the app closed and the migrations applied (launch once, close, seed).
 * The seeder writes only `messages` rows in the engine's JSON: migration 0005's triggers build
 * the usage projection, exactly as for a live turn.
 */

const DB_FILE = "aftermath.db";
const AGENT = "claude";
const THREAD_MODEL = "default";
const PERMISSION_MODE = "auto";
const NOON_HOUR = 12;
/** The usage projection's migration id in `effect_sql_migrations`. */
const USAGE_MIGRATION_ID = 5;
/** Seeded projects live in folders beside the data dir (one temp root holds both). */
const PROJECTS_DIR = "seeded-projects";

export type SeedTurn = {
  /** The project's name (and folder name); created on first use. */
  project: string;
  /** A key naming the thread within one seed call; the same key is the same thread. */
  thread: string;
  title: string;
  model: string;
  /** ISO 8601 instant of the turn. */
  at: string;
  uncached: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  costUsd: number | null;
  /** Default true. False writes a pre-5b usage body: no cache split, its cost meaning unknown. */
  detail?: boolean;
  /** Writes a `session` event and makes it the thread's agent session. */
  sessionId?: string;
  /**
   * A failed resume attempt of the same turn that also stored usage: written first, as a second
   * usage row with the same turn id (the engine's stale-resume retry).
   */
  retryAttempt?: Pick<SeedTurn, "uncached" | "cacheRead" | "cacheWrite" | "output" | "costUsd">;
};

export type Seeded = {
  /** Thread key to thread id. */
  threads: Record<string, string>;
  /** Project name to project id. */
  projects: Record<string, string>;
};

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** Calendar arithmetic on `YYYY-MM-DD`. */
export const addDaysTo = (day: string, n: number): string => {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`;
};

/** `tz`'s wall clock minus UTC at `instant`, in ms. */
const zoneOffsetMs = (tz: string, instant: number): number => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(instant);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return wall - Math.floor(instant / 1000) * 1000;
};

/** The ISO instant of local `hh:mm:ss` on `day` in `tz` (an hour DST skips moves forward by it). */
export const localTimeIso = (tz: string, day: string, h: number, min = 0, s = 0): string => {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d, h, min, s);
  let t = wall - zoneOffsetMs(tz, wall);
  // Re-read the offset at the candidate: it differs when a DST change lies between.
  const second = zoneOffsetMs(tz, t);
  if (second !== wall - t) t = wall - second;
  return new Date(t).toISOString();
};

/** The ISO instant of 12:00 local on `day` in `tz` (noon is never a DST edge). */
export const localNoonIso = (tz: string, day: string): string => localTimeIso(tz, day, NOON_HOUR);

/** The local day (`YYYY-MM-DD`) of `iso` in `tz`. */
export const localDayOf = (tz: string, instant: number): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(
    instant,
  );

/** The usage event body, exactly as the engine stores it. */
const usageBody = (t: SeedTurn): Record<string, unknown> => {
  const inputTokens = t.uncached + t.cacheRead + t.cacheWrite;
  if (t.detail === false) {
    // Before 5b the body had no cache split; its cost was the SDK's running total, so the
    // projection must ignore it (it is kept here on purpose, to prove that).
    return { type: "usage", inputTokens, outputTokens: t.output, costUsd: t.costUsd };
  }
  return {
    type: "usage",
    inputTokens,
    outputTokens: t.output,
    costUsd: t.costUsd,
    cacheReadTokens: t.cacheRead,
    cacheCreationTokens: t.cacheWrite,
    model: t.model,
    models: [
      {
        model: t.model,
        inputTokens,
        outputTokens: t.output,
        cacheReadTokens: t.cacheRead,
        cacheCreationTokens: t.cacheWrite,
        costUsd: t.costUsd,
      },
    ],
  };
};

/**
 * Inserts the projects, threads and, for every turn, its `user-message`, `turn-started`,
 * (`session`,) `usage` and `turn-completed` rows, in one transaction. Turns of a thread are
 * written in time order. The app must be closed.
 */
export function seedUsageTurns(dataDir: string, rows: readonly SeedTurn[]): Seeded {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  const projects: Record<string, string> = {};
  const threads: Record<string, string> = {};
  try {
    db.exec("PRAGMA foreign_keys = ON");
    const findProject = db.prepare("SELECT id FROM projects WHERE name = ?");
    const insertProject = db.prepare("INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)");
    const insertThread = db.prepare(
      `INSERT INTO threads (id, project_id, title, agent, model, permission_mode, agent_session_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const touchThread = db.prepare(
      "UPDATE threads SET updated_at = ?, agent_session_id = COALESCE(?, agent_session_id) WHERE id = ?",
    );
    const nextSeq = db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM messages WHERE thread_id = ?");
    const insertMessage = db.prepare(
      "INSERT INTO messages (thread_id, seq, turn_id, type, body, at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const sorted = [...rows].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    db.exec("BEGIN");
    try {
      for (const t of sorted) {
        let projectId = projects[t.project];
        if (projectId === undefined) {
          const found = findProject.get(t.project) as { id: string } | undefined;
          if (found !== undefined) {
            projectId = found.id;
          } else {
            projectId = randomUUID();
            const path = join(dirname(dataDir), PROJECTS_DIR, t.project);
            mkdirSync(path, { recursive: true });
            insertProject.run(projectId, t.project, path, t.at);
          }
          projects[t.project] = projectId;
        }
        let threadId = threads[t.thread];
        if (threadId === undefined) {
          threadId = randomUUID();
          insertThread.run(threadId, projectId, t.title, AGENT, THREAD_MODEL, PERMISSION_MODE, t.sessionId ?? null, t.at, t.at);
          threads[t.thread] = threadId;
        }
        let seq = Number((nextSeq.get(threadId) as { n: number }).n);
        const turnId = randomUUID();
        const put = (body: { type: string } & Record<string, unknown>) => {
          insertMessage.run(threadId, ++seq, turnId, body.type, JSON.stringify(body), t.at);
        };
        put({ type: "user-message", text: t.title });
        put({ type: "turn-started", agent: AGENT, model: THREAD_MODEL, permissionMode: PERMISSION_MODE });
        if (t.sessionId !== undefined) put({ type: "session", sessionId: t.sessionId });
        if (t.retryAttempt !== undefined) put(usageBody({ ...t, ...t.retryAttempt }) as { type: string });
        put(usageBody(t) as { type: string });
        put({ type: "turn-completed" });
        touchThread.run(t.at, t.sessionId ?? null, threadId);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return { threads, projects };
  } finally {
    db.close();
  }
}

/** The hand-computed seed of the brief: rows at local noon, day offsets from `endDay`. */
export const SMALL_SEED = (tz: string, endDay: string): SeedTurn[] => {
  const at = (offset: number) => localNoonIso(tz, addDaysTo(endDay, offset));
  const A1 = { project: "alpha", thread: "A1", title: "Refactor parser", model: "claude-opus-4-7" };
  const A2 = { project: "alpha", thread: "A2", title: "Write docs", model: "claude-sonnet-4-6" };
  const B1 = { project: "beta", thread: "B1", title: "Fix tests", model: "claude-sonnet-4-6" };
  return [
    { ...A1, at: at(0), uncached: 300, cacheRead: 600, cacheWrite: 100, output: 200, costUsd: 0.5 },
    { ...A1, at: at(-1), uncached: 500, cacheRead: 1500, cacheWrite: 0, output: 400, costUsd: 1.25 },
    { ...A2, at: at(-3), uncached: 500, cacheRead: 0, cacheWrite: 0, output: 100, costUsd: 0.1 },
    { ...B1, at: at(-6), uncached: 500, cacheRead: 3000, cacheWrite: 500, output: 800, costUsd: 2.0 },
    { ...B1, at: at(-10), uncached: 1000, cacheRead: 2000, cacheWrite: 0, output: 300, costUsd: null },
    { ...B1, at: at(-40), uncached: 9000, cacheRead: 0, cacheWrite: 0, output: 999, costUsd: 9.99 },
  ];
};

export type UsageTurnRow = {
  threadId: string;
  seq: number;
  turnId: string;
  model: string;
  sessionId: string | null;
  atMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  costUsd: number | null;
  durationMs: number | null;
};

/** Every `usage_turns` row, oldest first. Read-only (WAL lets the app keep running). */
export function usageRows(dataDir: string): UsageTurnRow[] {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    return db
      .prepare(
        `SELECT thread_id AS threadId, seq, turn_id AS turnId, model, session_id AS sessionId, at_ms AS atMs,
          input_tokens AS inputTokens, output_tokens AS outputTokens, cache_read_tokens AS cacheReadTokens,
          cache_creation_tokens AS cacheCreationTokens, cost_usd AS costUsd, duration_ms AS durationMs
        FROM usage_turns ORDER BY at_ms, thread_id, seq`,
      )
      .all() as UsageTurnRow[];
  } finally {
    db.close();
  }
}

export type RateLimitRow = {
  agent: string;
  window: string;
  status: string;
  usedPct: number | null;
  resetsAt: string | null;
  observedAt: string;
};

export function rateLimitRows(dataDir: string): RateLimitRow[] {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    return db
      .prepare(`SELECT agent, "window" AS window, status, used_pct AS usedPct, resets_at AS resetsAt, observed_at AS observedAt FROM rate_limits ORDER BY "window"`)
      .all() as RateLimitRow[];
  } finally {
    db.close();
  }
}

/** Waits this long for the running app's write lock (WAL: the app keeps the file open). */
const BUSY_TIMEOUT_MS = 5_000;

/** Runs `statements` in one transaction on the app's database; the app may be running. */
export function writeDb(dataDir: string, statements: ReadonlyArray<PlanStatement>): void {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const s of statements) db.prepare(s.sql).run(...s.params);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

/** `thread_usage`'s turn counts of one thread; null without a row. */
export function threadUsageCounts(dataDir: string, threadId: string): { turns: number; unknownCostTurns: number } | null {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const row = db
      .prepare("SELECT turns, unknown_cost_turns AS unknownCostTurns FROM thread_usage WHERE thread_id = ?")
      .get(threadId) as { turns: number; unknownCostTurns: number } | undefined;
    return row ?? null;
  } finally {
    db.close();
  }
}

export type PlanStatement = { name: string; sql: string; params: ReadonlyArray<string | number | null> };

/** `EXPLAIN QUERY PLAN` detail lines of each statement. */
export function explainPlans(dataDir: string, statements: readonly PlanStatement[]): Record<string, string[]> {
  const db = new DatabaseSync(join(dataDir, DB_FILE), { readOnly: true });
  try {
    const out: Record<string, string[]> = {};
    for (const s of statements) {
      const rows = db.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).all(...s.params) as { detail: string }[];
      out[s.name] = rows.map((r) => r.detail);
    }
    return out;
  } finally {
    db.close();
  }
}

const MIGRATIONS_SOURCE = join(dirname(fileURLToPath(import.meta.url)), "../../packages/server/src/db/migrations.ts");
const USAGE_SCHEMA_SOURCE = join(dirname(MIGRATIONS_SOURCE), "usage-schema.ts");

/** The source of top-level `const|export const <name>` in `src`, up to the next top-level declaration. */
const declaration = (src: string, name: string): string => {
  const m = new RegExp(`^(?:export )?const ${name}\\b`, "m").exec(src);
  if (m === null) throw new Error(`migration source: no declaration ${name}`);
  const rest = src.slice(m.index + m[0].length);
  const end = /^(?:export )?(?:const|function|type|interface) /m.exec(rest);
  return end === null ? rest : rest.slice(0, end.index);
};

/**
 * The source of a migration's body: declared in `migrations.ts`, or imported into it from a sibling
 * module (`import { bookmarksMigration } from "./bookmarks-schema.js"`, phase 10's 0011).
 */
const migrationBody = (migrations: string, ident: string): string => {
  if (new RegExp(`^(?:export )?const ${ident}\\b`, "m").test(migrations)) return declaration(migrations, ident);
  const from = new RegExp(`^import \\{[^}]*\\b${ident}\\b[^}]*\\} from "\\./([\\w-]+)\\.js";`, "m").exec(migrations);
  if (from === null) throw new Error(`migration source: ${ident} is neither declared in nor imported into migrations.ts`);
  return declaration(readFileSync(join(dirname(MIGRATIONS_SOURCE), `${from[1]}.ts`), "utf8"), ident);
};

/** The `id → identifier` entries of the migrations map, in order. */
const migrationEntries = (): { id: number; body: string }[] => {
  const migrations = readFileSync(MIGRATIONS_SOURCE, "utf8");
  const map = declaration(migrations, "migrations");
  return [...map.matchAll(/"(\d{4})_\w+":\s*(\w+)/g)].map(([, id, ident]) => ({ id: Number(id), body: migrationBody(migrations, ident!) }));
};

const createdNames = (text: string) => {
  const names = (re: RegExp): string[] => [...new Set([...text.matchAll(re)].map((m) => m[1]!))];
  return {
    tables: names(/CREATE TABLE (?:IF NOT EXISTS )?"?(\w+)/g),
    triggers: names(/CREATE TRIGGER (?:IF NOT EXISTS )?"?(\w+)/g),
    indexes: names(/CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?"?(\w+)/g),
  };
};

/**
 * Objects the migrations BEFORE `beforeId` create, read from their source. These early migrations
 * (0001–0004) are plain SQL with literal names, so the text is reliable for them; later ones build
 * DDL from helpers (e.g. `messagesUsageTrigger("v1")`), which is why the drop side below never
 * relies on matching their text.
 */
export function earlierMigrationObjects(beforeId: number): { tables: string[]; triggers: string[]; indexes: string[] } {
  return createdNames(
    migrationEntries()
      .filter((m) => m.id < beforeId)
      .map((m) => m.body)
      .join("\n"),
  );
}

/** Objects the migrations from `fromId` on create, as far as their source text names them (informational). */
export function laterMigrationObjects(fromId: number): { tables: string[]; triggers: string[]; indexes: string[] } {
  const schema = readFileSync(USAGE_SCHEMA_SOURCE, "utf8");
  let text = "";
  for (const m of migrationEntries()) {
    if (m.id < fromId) continue;
    text += m.body;
    for (const [, ddl] of m.body.matchAll(/\b([A-Z][A-Z_]*_DDL)\b/g)) text += declaration(schema, ddl!);
  }
  return createdNames(text);
}

/** Tables SQLite or the migrator own, never dropped. */
const KEPT_TABLES = new Set(["effect_sql_migrations", "sqlite_sequence", "sqlite_stat1", "sqlite_stat4"]);

/**
 * Brings an open database to EXACTLY the schema the migrations before `fromId` leave: 0009 is
 * undone first (it adds columns to `threads`, which survives), then every trigger, index and table
 * in `sqlite_master` that those earlier migrations do not create is dropped, whatever DDL built it,
 * and the ledger rows from `fromId` on are deleted. The migrator runs only ids above the highest
 * recorded one, so the next launch runs all of them again.
 */
export function dropMigrationsFrom(db: DatabaseSync, fromId: number): void {
  const keep = earlierMigrationObjects(fromId);
  db.exec("PRAGMA foreign_keys = OFF");
  undoAccountsMigration(db);
  const objects = (type: string) =>
    (db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all(type) as { name: string }[]).map((r) => r.name);
  for (const trigger of objects("trigger")) if (!keep.triggers.includes(trigger)) db.exec(`DROP TRIGGER "${trigger}"`);
  for (const index of objects("index")) if (!keep.indexes.includes(index)) db.exec(`DROP INDEX IF EXISTS "${index}"`);
  // Newest first: children before their parents.
  for (const table of objects("table").toReversed()) {
    if (!keep.tables.includes(table) && !KEPT_TABLES.has(table)) db.exec(`DROP TABLE "${table}"`);
  }
  db.prepare("DELETE FROM effect_sql_migrations WHERE migration_id >= ?").run(fromId);
  const left = { triggers: objects("trigger"), indexes: objects("index"), tables: objects("table").filter((t) => !KEPT_TABLES.has(t)) };
  for (const kind of ["triggers", "indexes", "tables"] as const) {
    const extra = left[kind].filter((n) => !keep[kind].includes(n));
    if (extra.length > 0) throw new Error(`dropMigrationsFrom(${fromId}): ${kind} left over: ${extra.join(", ")}`);
  }
}

/** Undoes migration 0005 and every later one (see `dropMigrationsFrom`). The app must be closed. */
export function dropUsageMigration(dataDir: string): void {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    dropMigrationsFrom(db, USAGE_MIGRATION_ID);
  } finally {
    db.close();
  }
}
