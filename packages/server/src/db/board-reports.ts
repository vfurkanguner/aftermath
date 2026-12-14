import { randomUUID } from "node:crypto";
import { BOARD_REPORTS_MAX, BoardReport, type BoardReportStuck } from "@aftermath/contracts";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { buildBoardReport, REPORT_FIRST_PERIOD_MS } from "../kanban/board-report.js";
import { pauseMs } from "../kanban/metrics.js";
import { boardMetrics, projectOutcomes } from "./card-metrics.js";

/*
 * Metrics 2 (roadmap C4): the daily board reports (`board_reports`, 0059), one row per report the
 * `board-report` scheduled task made: the `BoardReport` as JSON. Kept for the metrics panel; the
 * newest one's time is where the next report starts. Goes with its project.
 */

export const BOARD_REPORTS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS board_reports (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    run_id TEXT,
    at TEXT NOT NULL,
    report TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS board_reports_project ON board_reports (project_id, at)`,
];

/** Migration `0059_board_reports`. Idempotent. */
export const boardReportsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of BOARD_REPORTS_DDL) yield* sql.unsafe(statement);
});

const encode = Schema.encodeSync(Schema.fromJsonString(BoardReport));
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(BoardReport));

/** The project's reports, newest first (at most `limit`, capped at `BOARD_REPORTS_MAX`). */
export const listReports = (projectId: string, limit: number = BOARD_REPORTS_MAX) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly report: string }>`SELECT report FROM board_reports
      WHERE project_id = ${projectId} ORDER BY at DESC, rowid DESC LIMIT ${Math.max(1, Math.min(limit, BOARD_REPORTS_MAX))}`;
    return rows.flatMap((r) => {
      const decoded = decode(r.report);
      return decoded._tag === "Some" ? [decoded.value] : [];
    });
  }).pipe(Effect.orDie);

/** When the project's newest report was made (epoch ms), or null. */
export const lastReportAt = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly at: string }>`SELECT at FROM board_reports WHERE project_id = ${projectId} ORDER BY at DESC LIMIT 1`;
    const t = rows[0] === undefined ? NaN : Date.parse(rows[0].at);
    return Number.isNaN(t) ? null : t;
  }).pipe(Effect.orDie);

export const insertReport = (report: BoardReport, runId: string | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO board_reports (id, project_id, run_id, at, report)
      VALUES (${report.id}, ${report.projectId}, ${runId}, ${report.at}, ${encode(report)})`;
  }).pipe(Effect.orDie);

/**
 * The period's numbers the cards' metrics do not hold by time: the rate-limit requeues made in it
 * (and how long each waited, up to now) and $ of every turn of the project in it (chats included).
 * The period is half-open, (since, now]: back-to-back reports (the next one's `since` is this
 * one's time) never count a requeue or a turn stamped exactly at a report's time twice.
 */
export const periodNumbers = (projectId: string, sinceMs: number, nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const since = new Date(sinceMs).toISOString();
    const until = new Date(nowMs).toISOString();
    const runs = yield* sql<{ readonly requestedAt: string; readonly startedAt: string | null; readonly endedAt: string | null }>`
      SELECT r.requested_at AS requestedAt, r.started_at AS startedAt, r.ended_at AS endedAt
      FROM card_runs r JOIN cards c ON c.id = r.card_id
      WHERE c.project_id = ${projectId} AND r.rate_limit_streak > 0 AND r.requested_at > ${since} AND r.requested_at <= ${until}`;
    const cost = yield* sql<{ readonly usd: number | null }>`SELECT SUM(cost_usd) AS usd FROM usage_turns
      WHERE project_id = ${projectId} AND at_ms > ${sinceMs} AND at_ms <= ${nowMs}`;
    return {
      rateLimit: { pauses: runs.length, pausedMs: runs.reduce((n, r) => n + pauseMs(r, nowMs), 0) },
      costUsd: cost[0]?.usd ?? 0,
    };
  }).pipe(Effect.orDie);

/**
 * Builds the project's report at `nowMs` (since its previous one, else the day before), stores it
 * and returns it. `stuck`: the board's cards that wait for the owner now (`stuckOf`).
 */
export const makeReport = (p: {
  readonly projectId: string;
  readonly runId: string | null;
  readonly nowMs: number;
  readonly stuck: ReadonlyArray<BoardReportStuck>;
}) =>
  Effect.gen(function* () {
    const last = yield* lastReportAt(p.projectId);
    const sinceMs = last !== null && last < p.nowMs ? last : p.nowMs - REPORT_FIRST_PERIOD_MS;
    const metrics = yield* boardMetrics(p.projectId, null, p.nowMs);
    const period = yield* periodNumbers(p.projectId, sinceMs, p.nowMs);
    const outcomes = yield* projectOutcomes(p.projectId, metrics.cards, sinceMs, p.nowMs);
    const report = buildBoardReport({
      id: randomUUID(),
      projectId: p.projectId,
      sinceMs,
      nowMs: p.nowMs,
      cards: metrics.cards,
      stuck: p.stuck,
      rateLimit: period.rateLimit,
      costUsd: period.costUsd,
      outcomes,
    });
    yield* insertReport(report, p.runId);
    return report;
  });
