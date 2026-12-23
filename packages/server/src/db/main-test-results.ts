import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { BaselineSource, MainTestResult } from "../kanban/main-baseline.js";

/*
 * Main's baseline (0069, harness 2026-12-13, kanban/main-baseline.ts): the latest result of each
 * test on main, one row per project and test, with the sha it ran at and where it came from. A
 * newer result replaces an older one (by time).
 *
 * Harness 2026-12-23 (judge against fresh main, never a stale one): the latest row alone could not
 * say how a test fared at the commit a card is built on (a newer run replaced it), nor how it
 * failed. So every result is also kept in `main_test_history` (per sha, with the failure's first
 * line), for `HISTORY_DAYS`, and the latest row keeps that line too (`message`). Both are made here,
 * idempotently, on first use (not a numbered migration: the migrator only runs ids above the
 * highest applied, and a card branch in flight holds the next number).
 */

export const MAIN_TEST_RESULTS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS main_test_results (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    failed INTEGER NOT NULL,
    sha TEXT NOT NULL,
    source TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (project_id, name)
  )`,
];

const HISTORY_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS main_test_history (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    sha TEXT NOT NULL,
    failed INTEGER NOT NULL,
    message TEXT,
    source TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (project_id, name, sha)
  )`,
  `CREATE INDEX IF NOT EXISTS main_test_history_at ON main_test_history (project_id, at)`,
];

/** How long a result stays in the history. */
export const HISTORY_DAYS = 30;
/** A failure's message as kept (its first line, bounded). */
const MESSAGE_MAX = 300;

/** Migration `0069_main_test_results`. Idempotent. */
export const mainTestResultsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of MAIN_TEST_RESULTS_DDL) yield* sql.unsafe(statement);
});

const ready = new WeakSet<object>();

/** The history table and the latest row's `message` column, once per database. */
const ensureSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (ready.has(sql)) return sql;
  for (const statement of MAIN_TEST_RESULTS_DDL) yield* sql.unsafe(statement);
  for (const statement of HISTORY_DDL) yield* sql.unsafe(statement);
  const cols = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('main_test_results')`;
  if (!cols.some((c) => c.name === "message")) yield* sql.unsafe(`ALTER TABLE main_test_results ADD COLUMN message TEXT`);
  ready.add(sql);
  return sql;
});

/** A failure message as stored: its first non-empty line, bounded (null: none). */
export const storedMessage = (message: string | undefined | null): string | null => {
  if (message === undefined || message === null) return null;
  const line = message
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "");
  if (line === undefined) return null;
  return line.length > MESSAGE_MAX ? line.slice(0, MESSAGE_MAX) : line;
};

const RECORD_BATCH = 100;

/** One test's result to keep (`message`: its failure's, when it failed and the run said why). */
export interface ResultToRecord {
  readonly name: string;
  readonly failed: boolean;
  readonly message?: string | undefined;
}

/**
 * Keeps these results, each unless the test has a newer one, in a single batched transaction; each
 * goes into the history too (one row per test and sha: the newest run at that sha wins).
 */
export const record = (
  projectId: string,
  results: ReadonlyArray<ResultToRecord>,
  run: { readonly sha: string; readonly source: BaselineSource; readonly at: string },
) =>
  Effect.gen(function* () {
    if (results.length === 0) return;
    const sql = yield* ensureSchema;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (let i = 0; i < results.length; i += RECORD_BATCH) {
          const batch = results.slice(i, i + RECORD_BATCH);
          const placeholders = batch.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ");
          const params: Array<string | number | null> = [];
          for (const r of batch) {
            params.push(projectId, r.name, r.failed ? 1 : 0, run.sha, run.source, run.at, r.failed ? storedMessage(r.message) : null);
          }
          yield* sql.unsafe(
            `INSERT INTO main_test_results (project_id, name, failed, sha, source, at, message)
              VALUES ${placeholders}
              ON CONFLICT (project_id, name) DO UPDATE SET
                failed = excluded.failed, sha = excluded.sha, source = excluded.source, at = excluded.at,
                message = excluded.message
              WHERE excluded.at >= main_test_results.at`,
            params,
          );
          const history: Array<string | number | null> = [];
          for (const r of batch) {
            history.push(projectId, r.name, run.sha, r.failed ? 1 : 0, r.failed ? storedMessage(r.message) : null, run.source, run.at);
          }
          yield* sql.unsafe(
            `INSERT INTO main_test_history (project_id, name, sha, failed, message, source, at)
              VALUES ${placeholders}
              ON CONFLICT (project_id, name, sha) DO UPDATE SET
                failed = excluded.failed, message = excluded.message, source = excluded.source, at = excluded.at
              WHERE excluded.at >= main_test_history.at`,
            history,
          );
        }
        const floor = new Date(Date.parse(run.at) - HISTORY_DAYS * 86_400_000).toISOString();
        yield* sql`DELETE FROM main_test_history WHERE project_id = ${projectId} AND at < ${floor}`;
      }),
    );
  }).pipe(Effect.orDie);

interface Row {
  readonly name: string;
  readonly failed: number;
  readonly sha: string;
  readonly source: string;
  readonly at: string;
  readonly message: string | null;
}

const toResult = (r: Row): MainTestResult => {
  const source: BaselineSource = r.source === "nightly" ? "nightly" : r.source === "merge-check" ? "merge-check" : "main-check";
  return { name: r.name, failed: r.failed !== 0, sha: r.sha, source, at: r.at, ...(r.message === null ? {} : { message: r.message }) };
};

/** The latest result on main of each of these tests (absent: none recorded). */
export const latest = (projectId: string, names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const out = new Map<string, MainTestResult>();
    if (names.length === 0) return out as ReadonlyMap<string, MainTestResult>;
    const sql = yield* ensureSchema;
    const rows = yield* sql<Row>`SELECT name, failed, sha, source, at, message FROM main_test_results
      WHERE project_id = ${projectId} AND name IN ${sql.in([...new Set(names)])}`;
    for (const r of rows) out.set(r.name, toResult(r));
    return out as ReadonlyMap<string, MainTestResult>;
  }).pipe(Effect.orDie);

/** Each of these tests' result on main at exactly `sha` (the history; absent: no run there). */
export const atSha = (projectId: string, names: ReadonlyArray<string>, sha: string) =>
  Effect.gen(function* () {
    const out = new Map<string, MainTestResult>();
    if (names.length === 0) return out as ReadonlyMap<string, MainTestResult>;
    const sql = yield* ensureSchema;
    const rows = yield* sql<Row>`SELECT name, failed, sha, source, at, message FROM main_test_history
      WHERE project_id = ${projectId} AND sha = ${sha} AND name IN ${sql.in([...new Set(names)])}`;
    for (const r of rows) out.set(r.name, toResult(r));
    return out as ReadonlyMap<string, MainTestResult>;
  }).pipe(Effect.orDie);
