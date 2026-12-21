import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * The flaky ledger (0052, owner 2026-12-09): append-only. One row per test that failed, then
 * passed on its retry on the same branch, in a card's test run. Never updated or deleted here.
 */

export interface TestFlake {
  readonly projectId: string;
  readonly cardId: string | null;
  readonly cardTitle: string;
  readonly runId: string | null;
  /** `spec › title`, as the kept report names it. */
  readonly name: string;
  /** The first attempt's failure message. */
  readonly message: string;
  readonly sha: string | null;
  /** ISO time. */
  readonly at: string;
}

/** Appends these rows in one transaction. */
export const add = (rows: ReadonlyArray<TestFlake>) =>
  Effect.gen(function* () {
    if (rows.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.forEach(
        rows,
        (r) =>
          sql`INSERT INTO test_flakes (project_id, card_id, card_title, run_id, name, message, sha, at)
            VALUES (${r.projectId}, ${r.cardId}, ${r.cardTitle}, ${r.runId}, ${r.name}, ${r.message}, ${r.sha}, ${r.at})`,
        { discard: true },
      ),
    );
  }).pipe(Effect.orDie);

interface FlakeRow {
  readonly project_id: string;
  readonly card_id: string | null;
  readonly card_title: string;
  readonly run_id: string | null;
  readonly name: string;
  readonly message: string;
  readonly sha: string | null;
  readonly at: string;
}

const toFlake = (r: FlakeRow): TestFlake => ({
  projectId: r.project_id,
  cardId: r.card_id,
  cardTitle: r.card_title,
  runId: r.run_id,
  name: r.name,
  message: r.message,
  sha: r.sha,
  at: r.at,
});

/** The project's rows for these tests since `sinceIso`, oldest first. */
export const since = (projectId: string, sinceIso: string, names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (names.length === 0) return [] as ReadonlyArray<TestFlake>;
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<FlakeRow>`SELECT project_id, card_id, card_title, run_id, name, message, sha, at
      FROM test_flakes WHERE project_id = ${projectId} AND at >= ${sinceIso} AND name IN ${sql.in(names)}
      ORDER BY at, id`;
    return rows.map(toFlake);
  }).pipe(Effect.orDie);

/** The time (ISO) of the project's oldest row since `sinceIso`; null: none. */
export const oldestSince = (projectId: string, sinceIso: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly at: string | null }>`SELECT MIN(at) AS at
      FROM test_flakes WHERE project_id = ${projectId} AND at >= ${sinceIso}`;
    return rows[0]?.at ?? null;
  }).pipe(Effect.orDie);

/** How many distinct tests of the project were flaky since `sinceIso` (the Test column's badge). */
export const distinctSince = (projectId: string, sinceIso: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly n: number }>`SELECT COUNT(DISTINCT name) AS n
      FROM test_flakes WHERE project_id = ${projectId} AND at >= ${sinceIso}`;
    return Number(rows[0]?.n ?? 0);
  }).pipe(Effect.orDie);
