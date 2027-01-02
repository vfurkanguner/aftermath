import { randomUUID } from "node:crypto";
import type { Arrival, EventKind, EventProblem, EventSource, StartedBy } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * What came in for the automations that wait for something (`automation_arrivals`, 0109). Each is
 * kept under a key of what it is (an issue's number, a call's id), so nothing starts work twice.
 *
 * `seen`: was there before the automation looked, or is not for it; `waiting`: for the owner's yes;
 * `queued`: starts once the run before it ends; `started`; `declined`.
 */

export type ArrivalState = "seen" | "waiting" | "queued" | "started" | "declined";

export interface NewArrival {
  readonly dedupe: string;
  readonly kind: EventKind;
  readonly who: string;
  readonly title: string;
  readonly body: string;
  readonly place: string;
  readonly number?: number | undefined;
  readonly url?: string | undefined;
  /** Where the answer goes (Slack: the thread). */
  readonly reply?: string | undefined;
  readonly at: number;
}

export interface EventTask {
  readonly id: string;
  readonly projectId: string;
  readonly enabled: boolean;
  readonly event: EventSource;
  readonly seenAt: number | null;
  readonly problem: EventProblem | null;
  /** A bot waits for it: nobody is asked before it starts. */
  readonly botId: string | null;
}

/** Every automation that waits for something, off ones too. */
export const eventTasks = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Omit<EventTask, "enabled" | "event"> & { readonly enabled: number; readonly event: string }>`
      SELECT id, project_id AS "projectId", enabled, event, event_seen_at AS "seenAt", event_problem AS problem, bot_id AS "botId" FROM scheduled_tasks WHERE event IS NOT NULL ORDER BY created_at, id`;
    return rows.map((r): EventTask => ({ ...r, enabled: r.enabled === 1, event: JSON.parse(r.event) as EventSource }));
  }).pipe(Effect.orDie);

export const setSeenAt = (taskId: string, at: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE scheduled_tasks SET event_seen_at = ${at} WHERE id = ${taskId}`;
  }).pipe(Effect.orDie);

export const setProblem = (taskId: string, problem: EventProblem | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE scheduled_tasks SET event_problem = ${problem} WHERE id = ${taskId}`;
  }).pipe(Effect.orDie);

/** Keeps `a` under its key; false when it is there already. */
export const keep = (taskId: string, a: NewArrival, state: ArrivalState, late: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string }>`INSERT INTO automation_arrivals (id, task_id, dedupe, state, kind, who, title, body, place, number, url, reply, at, late)
      VALUES (${randomUUID()}, ${taskId}, ${a.dedupe}, ${state}, ${a.kind}, ${a.who}, ${a.title}, ${state === "seen" ? "" : a.body}, ${a.place}, ${a.number ?? null}, ${a.url ?? null}, ${a.reply ?? null}, ${a.at}, ${late ? 1 : 0})
      ON CONFLICT (task_id, dedupe) DO NOTHING RETURNING id`;
    return rows.length > 0;
  }).pipe(Effect.orDie);

/** The keys the task has, that start with `prefix`. */
export const keysOf = (taskId: string, prefix = "") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly dedupe: string; readonly state: ArrivalState }>`SELECT dedupe, state FROM automation_arrivals WHERE task_id = ${taskId} AND substr(dedupe, 1, ${prefix.length}) = ${prefix}`;
    return rows;
  }).pipe(Effect.orDie);

/** The newest issue or pull request number the task has seen (0: none). */
export const newestNumber = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly n: number | null }>`SELECT MAX(number) AS n FROM automation_arrivals WHERE task_id = ${taskId}`;
    return rows[0]?.n ?? 0;
  }).pipe(Effect.orDie);

const flag = (v: unknown): boolean => v === 1;

export const waiting = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Omit<Arrival, "late"> & { readonly late: number }>`
      SELECT a.id, a.task_id AS "taskId", t.project_id AS "projectId", t.title AS "taskTitle", a.kind, a.who, a.title, a.place, a.url, a.at, a.late
      FROM automation_arrivals a JOIN scheduled_tasks t ON t.id = a.task_id WHERE a.state = 'waiting' AND t.bot_id IS NULL ORDER BY a.at DESC, a.id`;
    return rows.map((r): Arrival => ({ ...r, late: flag(r.late) }));
  }).pipe(Effect.orDie);

export const started = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<Omit<StartedBy, "answered"> & { readonly answered: number }>`
      SELECT thread_id AS "threadId", kind, who, title, body, place, number, url, at, answered
      FROM automation_arrivals WHERE thread_id IS NOT NULL ORDER BY at DESC LIMIT 500`;
    return rows.map((r): StartedBy => ({ ...r, answered: flag(r.answered) }));
  }).pipe(Effect.orDie);

/** The owner's answer; the projects whose lists changed. A no is kept as a run, for the history. */
export const answer = (ids: ReadonlyArray<string>, start: boolean, nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const projects = new Set<string>();
        for (const id of ids) {
          const rows = yield* sql<{ readonly taskId: string; readonly projectId: string }>`SELECT a.task_id AS "taskId", t.project_id AS "projectId"
            FROM automation_arrivals a JOIN scheduled_tasks t ON t.id = a.task_id WHERE a.id = ${id} AND a.state = 'waiting'`;
          const row = rows[0];
          if (row === undefined) continue;
          projects.add(row.projectId);
          if (start) yield* sql`UPDATE automation_arrivals SET state = 'queued', late = 0 WHERE id = ${id}`;
          else yield* endWithout(sql, id, row.taskId, "declined", nowMs);
        }
        return [...projects];
      }),
    );
  }).pipe(Effect.orDie);

/** A run's row at the first free ms from `nowMs` (its slot is unique for its task). */
const runRow = (sql: SqlClient.SqlClient, taskId: string, status: string, nowMs: number, ended: number | null) =>
  Effect.gen(function* () {
    const id = randomUUID();
    for (let at = nowMs; at < nowMs + 10_000; at++) {
      // `trigger` is `manual` in the table (its CHECK is older): the arrival says what it was.
      const made = yield* sql<{ readonly id: string }>`INSERT OR IGNORE INTO scheduled_task_runs (id, task_id, scheduled_for, "trigger", status, created_at, ended_at)
        VALUES (${id}, ${taskId}, ${at}, 'manual', ${status}, ${nowMs}, ${ended}) RETURNING id`;
      if (made.length > 0) return id;
    }
    return yield* Effect.die(new Error("no free slot for an event's run"));
  });

const endWithout = (sql: SqlClient.SqlClient, arrivalId: string, taskId: string, status: "declined" | "skipped-cap", nowMs: number) =>
  runRow(sql, taskId, status, nowMs, nowMs).pipe(Effect.flatMap((runId) => sql`UPDATE automation_arrivals SET state = 'declined', run_id = ${runId} WHERE id = ${arrivalId}`));

/**
 * Claims the oldest thing queued for every automation with no run going: one transaction, so each
 * starts exactly one run. Past the day's cap it is skipped. The projects whose tasks changed.
 */
export const claimQueued = (nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ readonly id: string; readonly taskId: string; readonly projectId: string; readonly cap: number }>`
          SELECT a.id, a.task_id AS "taskId", t.project_id AS "projectId", t.daily_cap AS cap
          FROM automation_arrivals a JOIN scheduled_tasks t ON t.id = a.task_id
          WHERE a.state = 'queued' AND NOT EXISTS (SELECT 1 FROM scheduled_task_runs r WHERE r.task_id = t.id AND r.status IN ('claimed', 'waiting', 'running'))
          ORDER BY a.at, a.rowid`;
        const claimed = new Set<string>();
        const projects = new Set<string>();
        for (const row of rows) {
          if (claimed.has(row.taskId)) continue;
          projects.add(row.projectId);
          const today = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM scheduled_task_runs
            WHERE task_id = ${row.taskId} AND created_at > ${nowMs - 86_400_000} AND status IN ('done', 'failed')`;
          if ((today[0]?.n ?? 0) >= row.cap) {
            yield* endWithout(sql, row.id, row.taskId, "skipped-cap", nowMs);
            continue;
          }
          claimed.add(row.taskId);
          const runId = yield* runRow(sql, row.taskId, "claimed", nowMs, null);
          yield* sql`UPDATE automation_arrivals SET state = 'started', run_id = ${runId} WHERE id = ${row.id}`;
        }
        return [...projects];
      }),
    );
  }).pipe(Effect.orDie);

/** Everything else queued for a run's task joins it, oldest first, up to `max`: a bot reads what came at once together. */
export const joinRun = (runId: string, taskId: string, max: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE automation_arrivals SET state = 'started', run_id = ${runId} WHERE id IN (
      SELECT id FROM automation_arrivals WHERE task_id = ${taskId} AND state = 'queued' ORDER BY at, rowid LIMIT ${max})`;
    return yield* sql<RunArrival>`SELECT id, task_id AS "taskId", dedupe, kind, who, title, body, place, number, url, reply, at FROM automation_arrivals WHERE run_id = ${runId} ORDER BY at, rowid`;
  }).pipe(Effect.orDie);

export interface RunArrival extends NewArrival {
  readonly id: string;
  readonly taskId: string | null;
}
/** What started a run; null: a schedule or the owner did. */
export const ofRun = (runId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<RunArrival>`SELECT id, task_id AS "taskId", dedupe, kind, who, title, body, place, number, url, reply, at FROM automation_arrivals WHERE run_id = ${runId}`;
    return rows[0] ?? null;
  }).pipe(Effect.orDie);

/** The Slack message a bot was started by, under its key: where its answer goes. */
export const slackOfBot = (botId: string, dedupe: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string; readonly reply: string | null; readonly event: string; readonly answered: number }>`
      SELECT a.id, a.reply, t.event, a.answered FROM automation_arrivals a JOIN scheduled_tasks t ON t.id = a.task_id
      WHERE t.bot_id = ${botId} AND a.dedupe = ${dedupe} AND a.kind = 'slack' AND t.event IS NOT NULL`;
    const row = rows[0];
    return row === undefined ? null : { ...row, answered: row.answered === 1, event: JSON.parse(row.event) as EventSource };
  }).pipe(Effect.orDie);

export const setThread = (runId: string, threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE automation_arrivals SET thread_id = ${threadId} WHERE run_id = ${runId}`;
  }).pipe(Effect.orDie);

export const setAnswered = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE automation_arrivals SET answered = 1 WHERE id = ${id}`;
  }).pipe(Effect.orDie);

export const turnOff = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE scheduled_tasks SET enabled = 0 WHERE id = ${taskId}`;
    yield* hold(taskId);
  }).pipe(Effect.orDie);

/** Turned off: what was still to start waits for the owner. */
export const hold = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE automation_arrivals SET state = 'waiting' WHERE task_id = ${taskId} AND state = 'queued'`;
  }).pipe(Effect.orDie);
