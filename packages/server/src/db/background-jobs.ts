import { type BackgroundJob, type BackgroundJobState } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * AFT-571: background jobs (`background_jobs`, 0083): what an agent left running in the background
 * (a shell, a subagent) or asked the server to run (`board_run_job`), per thread. A row outlives
 * the server: one still `running` at boot was cut by the app's quit. `told`: the next turn of its
 * thread was told it was cut (once).
 */

export const BACKGROUND_JOBS_DDL: ReadonlyArray<string> = [
  `CREATE TABLE IF NOT EXISTS background_jobs (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    tool_call_id TEXT,
    command TEXT NOT NULL,
    cwd TEXT,
    output_file TEXT,
    pid INTEGER,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    state TEXT NOT NULL,
    reason TEXT,
    exit_code INTEGER,
    told INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS background_jobs_thread ON background_jobs (thread_id, started_at)`,
  `CREATE INDEX IF NOT EXISTS background_jobs_state ON background_jobs (state)`,
];

/** Migration `0083_background_jobs`. Idempotent. */
export const backgroundJobsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of BACKGROUND_JOBS_DDL) yield* sql.unsafe(statement);
});

/** Migration `0096_background_job_titles`: what a job is called and what it is for. Idempotent. */
export const backgroundJobTitlesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('background_jobs')`;
  if (!columns.some((c) => c.name === "title")) yield* sql`ALTER TABLE background_jobs ADD COLUMN title TEXT`;
  if (!columns.some((c) => c.name === "note")) yield* sql`ALTER TABLE background_jobs ADD COLUMN note TEXT`;
});

/** Migration `0109_background_job_port`: the port a job serves on, when it is a server. Idempotent. */
export const backgroundJobPortMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('background_jobs')`;
  if (!columns.some((c) => c.name === "port")) yield* sql`ALTER TABLE background_jobs ADD COLUMN port INTEGER`;
});

export interface JobRow {
  readonly id: string;
  readonly thread_id: string;
  readonly kind: BackgroundJob["kind"];
  readonly tool_call_id: string | null;
  readonly command: string;
  readonly title: string | null;
  readonly note: string | null;
  readonly port: number | null;
  readonly cwd: string | null;
  readonly output_file: string | null;
  readonly pid: number | null;
  readonly started_at: string;
  readonly ended_at: string | null;
  readonly state: BackgroundJobState;
  readonly reason: string | null;
  readonly exit_code: number | null;
  readonly told: number;
}

export const toJob = (r: JobRow): BackgroundJob => ({
  id: r.id,
  kind: r.kind,
  command: r.command,
  ...(r.title === null ? {} : { title: r.title }),
  ...(r.note === null ? {} : { note: r.note }),
  ...(r.port === null ? {} : { port: r.port }),
  startedAt: r.started_at,
  state: r.state,
  ...(r.reason === null ? {} : { reason: r.reason }),
  ...(r.kind === "board" && r.state !== "running" ? { exitCode: r.exit_code } : {}),
});

export const insert = (j: {
  readonly id: string;
  readonly threadId: string;
  readonly kind: BackgroundJob["kind"];
  readonly toolCallId: string | null;
  readonly command: string;
  readonly title?: string | undefined;
  readonly note?: string | undefined;
  readonly cwd?: string | null;
  readonly outputFile?: string | null;
  readonly pid?: number | null;
  readonly startedAt: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO background_jobs (id, thread_id, kind, tool_call_id, command, title, note, cwd, output_file, pid, started_at, state)
      VALUES (${j.id}, ${j.threadId}, ${j.kind}, ${j.toolCallId}, ${j.command}, ${j.title ?? null}, ${j.note ?? null}, ${j.cwd ?? null}, ${j.outputFile ?? null}, ${j.pid ?? null}, ${j.startedAt}, 'running')`;
  });

export const get = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<JobRow>`SELECT * FROM background_jobs WHERE id = ${id}`;
    return rows[0];
  });

export const byToolCall = (threadId: string, toolCallId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<JobRow>`SELECT * FROM background_jobs WHERE thread_id = ${threadId} AND tool_call_id = ${toolCallId}
      ORDER BY started_at DESC LIMIT 1`;
    return rows[0];
  });

export const running = (threadId?: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return threadId === undefined
      ? yield* sql<JobRow>`SELECT * FROM background_jobs WHERE state = 'running' ORDER BY started_at`
      : yield* sql<JobRow>`SELECT * FROM background_jobs WHERE thread_id = ${threadId} AND state = 'running' ORDER BY started_at`;
  });

/** Jobs of the thread its next turn was not told about yet: cut ones, and board jobs that ended. */
export const untold = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<JobRow>`SELECT * FROM background_jobs WHERE thread_id = ${threadId} AND told = 0
      AND (state = 'cut' OR (kind = 'board' AND state != 'running')) ORDER BY started_at`;
  });

export const markTold = (ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (ids.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    const encoded = JSON.stringify(ids);
    yield* sql`UPDATE background_jobs SET told = 1 WHERE id IN (SELECT value FROM json_each(${encoded}))`;
  });

export const setCommand = (id: string, command: string, title?: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE background_jobs SET command = ${command}, title = COALESCE(${title ?? null}, title) WHERE id = ${id}`;
  });

export const setPort = (id: string, port: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE background_jobs SET port = ${port} WHERE id = ${id}`;
  });

export const setOutputFile = (id: string, outputFile: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE background_jobs SET output_file = ${outputFile} WHERE id = ${id}`;
  });

/** Ends a running job; false when it was no longer running (someone else ended it first). */
export const end = (
  id: string,
  e: { readonly state: Exclude<BackgroundJobState, "running">; readonly at: string; readonly reason?: string | null; readonly exitCode?: number | null; readonly outputFile?: string | null },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string }>`UPDATE background_jobs
      SET state = ${e.state}, ended_at = ${e.at}, reason = ${e.reason ?? null}, exit_code = ${e.exitCode ?? null},
        output_file = COALESCE(${e.outputFile ?? null}, output_file)
      WHERE id = ${id} AND state = 'running' RETURNING id`;
    return rows.length > 0;
  });

export const remove = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM background_jobs WHERE id = ${id}`;
  });

export const removeThread = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM background_jobs WHERE thread_id = ${threadId}`;
  });
