import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * The automatic quarantine (0070, owner 2026-12-13): the tests the board quarantined by itself,
 * per project. One row per test (`name`: `spec › title`), with why (`reason`), the runs that showed
 * it (`run_ids`, JSON), where it came from (`source`: `branches`, flaky on 2 branches within 24 h,
 * or `main`, failing on main then passing on its re-run), and its passes on main in a row
 * (`clean_on_main`). A row is deleted when the test leaves quarantine.
 */

export const testQuarantineMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS test_quarantine (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    reason TEXT NOT NULL,
    source TEXT NOT NULL,
    run_ids TEXT NOT NULL,
    since TEXT NOT NULL,
    clean_on_main INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (project_id, name)
  )`;
});

export type QuarantineSource = "branches" | "main";

export interface QuarantineRow {
  readonly projectId: string;
  readonly name: string;
  readonly reason: string;
  readonly source: QuarantineSource;
  readonly runIds: ReadonlyArray<string>;
  /** ISO time it was quarantined. */
  readonly since: string;
  readonly cleanOnMain: number;
}

interface Row {
  readonly project_id: string;
  readonly name: string;
  readonly reason: string;
  readonly source: string;
  readonly run_ids: string;
  readonly since: string;
  readonly clean_on_main: number;
}

const runIdsOf = (raw: string): ReadonlyArray<string> => {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

const toRow = (r: Row): QuarantineRow => ({
  projectId: r.project_id,
  name: r.name,
  reason: r.reason,
  source: r.source === "main" ? "main" : "branches",
  runIds: runIdsOf(r.run_ids),
  since: r.since,
  cleanOnMain: Number(r.clean_on_main),
});

/** The project's quarantined tests, oldest first. */
export const list = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`SELECT project_id, name, reason, source, run_ids, since, clean_on_main
      FROM test_quarantine WHERE project_id = ${projectId} ORDER BY since, name`;
    return rows.map(toRow);
  }).pipe(Effect.orDie);

/** Quarantines a test; false when it already was (the row is left as it was). */
export const add = (r: Omit<QuarantineRow, "cleanOnMain">) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const before = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM test_quarantine
      WHERE project_id = ${r.projectId} AND name = ${r.name}`;
    if (Number(before[0]?.n ?? 0) > 0) return false;
    yield* sql`INSERT INTO test_quarantine (project_id, name, reason, source, run_ids, since, clean_on_main)
      VALUES (${r.projectId}, ${r.name}, ${r.reason}, ${r.source}, ${JSON.stringify(r.runIds)}, ${r.since}, 0)`;
    return true;
  }).pipe(Effect.orDie);

export const setCleanOnMain = (projectId: string, name: string, clean: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE test_quarantine SET clean_on_main = ${clean} WHERE project_id = ${projectId} AND name = ${name}`;
  }).pipe(Effect.orDie);

export const remove = (projectId: string, name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM test_quarantine WHERE project_id = ${projectId} AND name = ${name}`;
  }).pipe(Effect.orDie);
