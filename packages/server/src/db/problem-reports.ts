import { type ProblemKind, type ProblemReport } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Problems card agents reported (`problem_reports`, 0064, 2026-12-12): one row per
 * `board_report_problem` call. The card's title is kept with it, so Metrics still names a card
 * that was deleted since (no foreign key: the report outlives its card, as Metrics' rows do).
 */

export const PROBLEM_REPORTS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS problem_reports (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    card_title TEXT NOT NULL,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS problem_reports_project ON problem_reports (project_id, created_at)`,
];

/** Migration `0064_problem_reports`. Idempotent. */
export const problemReportsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of PROBLEM_REPORTS_DDL) yield* sql.unsafe(statement);
});

/**
 * Migration `0072_problem_report_stale`: `problem_reports.stale` (1: sent by an app built before
 * the last Done harness card of its kind; kept for Metrics, never counted toward reopening it).
 * Idempotent.
 */
export const problemReportStaleMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('problem_reports')`;
  if (!columns.some((c) => c.name === "stale")) yield* sql`ALTER TABLE problem_reports ADD COLUMN stale INTEGER NOT NULL DEFAULT 0`;
});

interface Row {
  readonly id: string;
  readonly card_id: string;
  readonly card_title: string;
  readonly kind: string;
  readonly message: string;
  readonly created_at: string;
}

const toReport = (r: Row): ProblemReport => ({
  id: r.id,
  cardId: r.card_id,
  cardTitle: r.card_title,
  kind: r.kind as ProblemKind,
  message: r.message,
  at: r.created_at,
});

export const insert = (p: {
  readonly id: string;
  readonly projectId: string;
  readonly cardId: string;
  readonly cardTitle: string;
  readonly kind: ProblemKind;
  readonly message: string;
  readonly at: string;
  /** Sent by an app built before the last fix of its kind (`builtBeforeLastFix`). */
  readonly stale?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO problem_reports (id, project_id, card_id, card_title, kind, message, created_at, stale)
      VALUES (${p.id}, ${p.projectId}, ${p.cardId}, ${p.cardTitle}, ${p.kind}, ${p.message}, ${p.at}, ${p.stale === true ? 1 : 0})`;
  }).pipe(Effect.orDie);

/** The project's reports since `since` (ISO; null: all), newest first, at most `limit`. */
export const list = (projectId: string, since: string | null, limit: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows =
      since === null
        ? yield* sql<Row>`SELECT * FROM problem_reports WHERE project_id = ${projectId}
            ORDER BY created_at DESC, id DESC LIMIT ${limit}`
        : yield* sql<Row>`SELECT * FROM problem_reports WHERE project_id = ${projectId} AND created_at > ${since}
            ORDER BY created_at DESC, id DESC LIMIT ${limit}`;
    return rows.map(toReport);
  }).pipe(Effect.orDie);

/** The project's reports of `kind` since `since` (ISO), oldest first; none from a stale build. */
export const listKindSince = (projectId: string, kind: ProblemKind, since: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`SELECT * FROM problem_reports
      WHERE project_id = ${projectId} AND kind = ${kind} AND created_at > ${since} AND stale = 0
      ORDER BY created_at ASC, id ASC`;
    return rows.map(toReport);
  }).pipe(Effect.orDie);
