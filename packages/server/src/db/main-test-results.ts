import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { BaselineSource, MainTestResult } from "../kanban/main-baseline.js";

/*
 * Main's baseline (0069, harness 2026-12-13, kanban/main-baseline.ts): the latest result of each
 * test on main, one row per project and test, with the sha it ran at and where it came from. A
 * newer result replaces an older one (by time).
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

/** Migration `0069_main_test_results`. Idempotent. */
export const mainTestResultsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of MAIN_TEST_RESULTS_DDL) yield* sql.unsafe(statement);
});

const RECORD_BATCH = 100;

/** Keeps these results, each unless the test has a newer one, in a single batched transaction. */
export const record = (
  projectId: string,
  results: ReadonlyArray<{ readonly name: string; readonly failed: boolean }>,
  run: { readonly sha: string; readonly source: BaselineSource; readonly at: string },
) =>
  Effect.gen(function* () {
    if (results.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (let i = 0; i < results.length; i += RECORD_BATCH) {
          const batch = results.slice(i, i + RECORD_BATCH);
          const placeholders = batch.map(() => "(?, ?, ?, ?, ?, ?)").join(", ");
          const params: Array<string | number> = [];
          for (const r of batch) {
            params.push(projectId, r.name, r.failed ? 1 : 0, run.sha, run.source, run.at);
          }
          yield* sql.unsafe(
            `INSERT INTO main_test_results (project_id, name, failed, sha, source, at)
              VALUES ${placeholders}
              ON CONFLICT (project_id, name) DO UPDATE SET
                failed = excluded.failed, sha = excluded.sha, source = excluded.source, at = excluded.at
              WHERE excluded.at >= main_test_results.at`,
            params,
          );
        }
      }),
    );
  }).pipe(Effect.orDie);

interface Row {
  readonly name: string;
  readonly failed: number;
  readonly sha: string;
  readonly source: string;
  readonly at: string;
}

/** The latest result on main of each of these tests (absent: none recorded). */
export const latest = (projectId: string, names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const out = new Map<string, MainTestResult>();
    if (names.length === 0) return out as ReadonlyMap<string, MainTestResult>;
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`SELECT name, failed, sha, source, at FROM main_test_results
      WHERE project_id = ${projectId} AND name IN ${sql.in([...new Set(names)])}`;
    for (const r of rows) {
      const source: BaselineSource = r.source === "nightly" ? "nightly" : r.source === "merge-check" ? "merge-check" : "main-check";
      out.set(r.name, { name: r.name, failed: r.failed !== 0, sha: r.sha, source, at: r.at });
    }
    return out as ReadonlyMap<string, MainTestResult>;
  }).pipe(Effect.orDie);
