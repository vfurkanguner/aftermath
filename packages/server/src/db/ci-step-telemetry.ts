import type { CiStepStatus, CiStepTelemetry } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Board Workflow v2.1 (`ci_step_telemetry`, 0105): per-step wall-clock, CPU time, and normalized
 * host load records for rolling median comparisons (cascades cleanly on project delete, M8).
 */

export const CI_STEP_TELEMETRY_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS ci_step_telemetry (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    card_id TEXT REFERENCES cards(id) ON DELETE SET NULL,
    run_kind TEXT NOT NULL,
    step_name TEXT NOT NULL,
    wall_ms INTEGER NOT NULL,
    cpu_user_ms INTEGER,
    cpu_sys_ms INTEGER,
    host_load REAL,
    status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'skipped', 'cancelled')),
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ci_step_telemetry_step
    ON ci_step_telemetry (project_id, step_name, status, created_at)`,
  `CREATE INDEX IF NOT EXISTS ci_step_telemetry_card
    ON ci_step_telemetry (card_id, created_at)`,
];

/** Migration `0105_ci_step_telemetry`. Idempotent. */
export const ciStepTelemetryMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of CI_STEP_TELEMETRY_DDL) yield* sql.unsafe(statement);
});

interface Row {
  readonly id: string;
  readonly project_id: string;
  readonly card_id: string | null;
  readonly run_kind: string;
  readonly step_name: string;
  readonly wall_ms: number;
  readonly cpu_user_ms: number | null;
  readonly cpu_sys_ms: number | null;
  readonly host_load: number | null;
  readonly status: CiStepStatus;
  readonly created_at: string;
}

const fromRow = (r: Row): CiStepTelemetry => ({
  id: r.id,
  projectId: r.project_id,
  cardId: r.card_id,
  runKind: r.run_kind,
  stepName: r.step_name,
  wallMs: Number(r.wall_ms),
  cpuUserMs: r.cpu_user_ms === null ? null : Number(r.cpu_user_ms),
  cpuSysMs: r.cpu_sys_ms === null ? null : Number(r.cpu_sys_ms),
  hostLoad: r.host_load === null ? null : Number(r.host_load),
  status: r.status,
  createdAt: r.created_at,
});

export const recordStepTelemetry = (row: CiStepTelemetry) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO ci_step_telemetry
      (id, project_id, card_id, run_kind, step_name, wall_ms, cpu_user_ms, cpu_sys_ms, host_load, status, created_at)
      VALUES (${row.id}, ${row.projectId}, ${row.cardId}, ${row.runKind}, ${row.stepName}, ${row.wallMs}, ${row.cpuUserMs}, ${row.cpuSysMs}, ${row.hostLoad}, ${row.status}, ${row.createdAt})`;
  }).pipe(Effect.orDie);

export const recentPassingSteps = (projectId: string, stepName: string, limit = 10) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`SELECT * FROM ci_step_telemetry
      WHERE project_id = ${projectId} AND step_name = ${stepName} AND status = 'passed'
      ORDER BY created_at DESC, rowid DESC LIMIT ${limit}`;
    return rows.map(fromRow);
  }).pipe(Effect.orDie);

export const listCardStepTelemetry = (cardId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Row>`SELECT * FROM ci_step_telemetry
      WHERE card_id = ${cardId}
      ORDER BY created_at ASC`;
    return rows.map(fromRow);
  }).pipe(Effect.orDie);
