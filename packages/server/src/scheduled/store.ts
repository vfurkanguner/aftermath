import { randomUUID } from "node:crypto";
import {
  type AgentId,
  type EventProblem,
  type EventSource,
  type LoopMode,
  type PermissionMode,
  type ScheduleAction,
  type ScheduleCardColumn,
  type ScheduledRun,
  type ScheduledRunStatus,
  type ScheduledWaitingFor,
  type ScheduleTarget,
  type ScheduleTrigger,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { planDue } from "./due.js";

/*
 * Scheduled tasks §3–§4: the tasks and their runs (`scheduled_tasks`, `scheduled_task_runs`, 0039).
 * Times are epoch ms. `claimDue` is the only place a slot becomes a run: one transaction per tick
 * that writes every due slot's row (`INSERT OR IGNORE` on `UNIQUE(task_id, scheduled_for)`) and
 * advances the task, so a slot is claimed exactly once.
 */

export interface TaskRow {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly prompt: string;
  readonly trigger: ScheduleTrigger;
  readonly cron: string | null;
  readonly scheduleText: string | null;
  readonly runAt: number | null;
  readonly timezone: string;
  readonly target: ScheduleTarget;
  readonly cardColumn: ScheduleCardColumn;
  /** 2026-12-08: a harness action instead of a prompt (null: an agent task). */
  readonly action: ScheduleAction | null;
  readonly agent: AgentId;
  readonly model: string;
  readonly accountId: string | null;
  readonly permissionMode: PermissionMode;
  readonly maxTurns: number | null;
  readonly dailyCap: number;
  readonly enabled: boolean;
  readonly nextRunAt: number | null;
  readonly lastRunAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** AFT-586: a chat's `/loop`: its chat (null: an ordinary task), how it is paced, when it ends. */
  readonly loopThreadId: string | null;
  readonly loopMode: LoopMode | null;
  readonly loopExpiresAt: number | null;
  /** The agent's last reason for the next run's time; `loopEndedReason`: why the loop ended. */
  readonly loopReason: string | null;
  readonly loopEndedReason: string | null;
  /** What starts it (`event` trigger); why that cannot be heard now. */
  readonly event: EventSource | null;
  readonly eventProblem: EventProblem | null;
  /** What it starts: a bot's next turn. Such a task is the bot's, not one of the automations. */
  readonly botId: string | null;
}

/** `noChange` as stored (0/1). */
export type RunRow = Omit<ScheduledRun, "noChange" | "from"> & { readonly fromWho: string | null; readonly fromTitle: string | null; readonly retries: number; readonly createdAt: number; readonly noChange: number };

const TASK_COLUMNS = `id, project_id AS projectId, title, prompt, CASE WHEN event IS NULL THEN trigger_kind ELSE 'event' END AS "trigger", event, event_problem AS eventProblem, cron, schedule_text AS scheduleText,
  run_at AS runAt, timezone, target, card_column AS cardColumn, action, agent, model, account_id AS accountId,
  permission_mode AS permissionMode, max_turns AS maxTurns, daily_cap AS dailyCap, enabled, next_run_at AS nextRunAt,
  last_run_at AS lastRunAt, created_at AS createdAt, updated_at AS updatedAt, loop_thread_id AS loopThreadId,
  loop_mode AS loopMode, loop_expires_at AS loopExpiresAt, loop_reason AS loopReason, loop_ended_reason AS loopEndedReason, bot_id AS botId`;

const RUN_COLUMNS = `id, task_id AS taskId, scheduled_for AS scheduledFor, "trigger", status, waiting_for AS waitingFor,
  thread_id AS threadId, card_id AS cardId, tokens, error, retries, created_at AS createdAt, started_at AS startedAt,
  ended_at AS endedAt, no_change AS noChange,
  (SELECT who FROM automation_arrivals a WHERE a.run_id = scheduled_task_runs.id) AS fromWho,
  (SELECT title FROM automation_arrivals a WHERE a.run_id = scheduled_task_runs.id) AS fromTitle`;

type StoredTask = Omit<TaskRow, "enabled" | "event"> & { readonly enabled: number; readonly event: string | null };
const toTask = (r: StoredTask): TaskRow => ({ ...r, enabled: r.enabled === 1, event: r.event === null ? null : (JSON.parse(r.event) as EventSource) });

/** The statuses of a run still going. */
const ACTIVE = `('claimed','waiting','running')`;

export const listTasks = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<StoredTask>(
      `SELECT ${TASK_COLUMNS} FROM scheduled_tasks WHERE project_id = ? AND bot_id IS NULL ORDER BY created_at, id`,
      [projectId],
    );
    return rows.map(toTask);
  }).pipe(Effect.orDie);

/** What starts a bot, oldest first. */
export const tasksOfBot = (botId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<StoredTask>(`SELECT ${TASK_COLUMNS} FROM scheduled_tasks WHERE bot_id = ? ORDER BY created_at, id`, [botId]);
    return rows.map(toTask);
  }).pipe(Effect.orDie);

export const getTask = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<StoredTask>(`SELECT ${TASK_COLUMNS} FROM scheduled_tasks WHERE id = ?`, [id]);
    const row = rows[0];
    return row === undefined ? null : toTask(row);
  }).pipe(Effect.orDie);

type LoopFields = "loopThreadId" | "loopMode" | "loopExpiresAt" | "loopReason" | "loopEndedReason";
/** The loop fields are written on insert only (absent: not a loop); an update keeps them. */
export type TaskWrite = Omit<TaskRow, "id" | "createdAt" | "updatedAt" | "lastRunAt" | "event" | "eventProblem" | "botId" | LoopFields> &
  Partial<Pick<TaskRow, "event" | "botId" | "loopThreadId" | "loopMode" | "loopExpiresAt">> & { readonly id?: string | undefined };

/** Inserts or updates (by id) a task; returns its id. */
export const saveTask = (t: TaskWrite, nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = t.id ?? randomUUID();
    const enabled = t.enabled ? 1 : 0;
    // The table knows no `event` trigger (its CHECK is older): `event` being there says it.
    const trigger = t.trigger === "event" ? "manual" : t.trigger;
    const event = t.event == null ? null : JSON.stringify(t.event);
    if (t.id === undefined) {
      yield* sql`INSERT INTO scheduled_tasks (id, project_id, title, prompt, trigger_kind, cron, schedule_text, run_at, timezone,
          target, card_column, action, agent, model, account_id, permission_mode, max_turns, daily_cap, enabled, next_run_at, created_at, updated_at,
          loop_thread_id, loop_mode, loop_expires_at, event, bot_id)
        VALUES (${id}, ${t.projectId}, ${t.title}, ${t.prompt}, ${trigger}, ${t.cron}, ${t.scheduleText}, ${t.runAt}, ${t.timezone},
          ${t.target}, ${t.cardColumn}, ${t.action}, ${t.agent}, ${t.model}, ${t.accountId}, ${t.permissionMode}, ${t.maxTurns}, ${t.dailyCap},
          ${enabled}, ${t.nextRunAt}, ${nowMs}, ${nowMs}, ${t.loopThreadId ?? null}, ${t.loopMode ?? null}, ${t.loopExpiresAt ?? null}, ${event}, ${t.botId ?? null})`;
    } else {
      yield* sql`UPDATE scheduled_tasks SET title = ${t.title}, prompt = ${t.prompt}, trigger_kind = ${trigger}, cron = ${t.cron},
          schedule_text = ${t.scheduleText}, run_at = ${t.runAt}, timezone = ${t.timezone}, target = ${t.target},
          card_column = ${t.cardColumn}, agent = ${t.agent}, model = ${t.model}, account_id = ${t.accountId},
          permission_mode = ${t.permissionMode}, max_turns = ${t.maxTurns}, daily_cap = ${t.dailyCap}, enabled = ${enabled},
          next_run_at = ${t.nextRunAt}, updated_at = ${nowMs}, event = ${event}
        WHERE id = ${id}`;
    }
    return id;
  }).pipe(Effect.orDie);

export const setEnabled = (id: string, enabled: boolean, nextRunAt: number | null, nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE scheduled_tasks SET enabled = ${enabled ? 1 : 0}, next_run_at = ${nextRunAt}, updated_at = ${nowMs} WHERE id = ${id}`;
  }).pipe(Effect.orDie);

/** What it waits for is looked at anew: what is there already starts nothing. */
export const listenFrom = (id: string, seenAt: number | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE scheduled_tasks SET event_seen_at = ${seenAt}, event_problem = NULL WHERE id = ${id}`;
  }).pipe(Effect.orDie);

/** Deletes the task and its runs; its chats stay (they lose the link). */
export const deleteTask = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE threads SET scheduled_task_id = NULL WHERE scheduled_task_id = ${id}`;
        // What never started a thread goes too; a thread keeps what started it.
        yield* sql`DELETE FROM automation_arrivals WHERE task_id = ${id} AND thread_id IS NULL`;
        yield* sql`DELETE FROM scheduled_task_runs WHERE task_id = ${id}`;
        yield* sql`DELETE FROM scheduled_tasks WHERE id = ${id}`;
      }),
    );
  }).pipe(Effect.orDie);

export const listRuns = (taskId: string, limit: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.unsafe<RunRow>(
      `SELECT ${RUN_COLUMNS} FROM scheduled_task_runs WHERE task_id = ? ORDER BY scheduled_for DESC, created_at DESC LIMIT ?`,
      [taskId, limit],
    );
  }).pipe(Effect.orDie);

export const getRun = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<RunRow>(`SELECT ${RUN_COLUMNS} FROM scheduled_task_runs WHERE id = ?`, [id]);
    return rows[0] ?? null;
  }).pipe(Effect.orDie);

/** Runs still to start or going (claimed, waiting, running), oldest first. */
export const pendingRuns = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.unsafe<RunRow>(
      `SELECT ${RUN_COLUMNS} FROM scheduled_task_runs WHERE status IN ${ACTIVE} ORDER BY created_at, scheduled_for`,
    );
  }).pipe(Effect.orDie);

/** The task's newest run and its run going now (the list's "last result" and live state). */
export const runSummary = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const last = yield* sql.unsafe<RunRow>(
      `SELECT ${RUN_COLUMNS} FROM scheduled_task_runs WHERE task_id = ? ORDER BY created_at DESC, scheduled_for DESC LIMIT 1`,
      [taskId],
    );
    const active = yield* sql.unsafe<RunRow>(
      `SELECT ${RUN_COLUMNS} FROM scheduled_task_runs WHERE task_id = ? AND status IN ${ACTIVE} ORDER BY created_at LIMIT 1`,
      [taskId],
    );
    const tokens = yield* sql<{ readonly total: number | null }>`SELECT SUM(tokens) AS total FROM scheduled_task_runs WHERE task_id = ${taskId}`;
    return { last: last[0] ?? null, active: active[0] ?? null, totalTokens: tokens[0]?.total ?? 0 };
  }).pipe(Effect.orDie);

/**
 * Whether a run of the task still goes: one claimed, waiting or running; or, for a card target
 * (not an action), the card its newest done run made is not Done yet (and still exists).
 */
const taskActive = (sql: SqlClient.SqlClient, task: Pick<TaskRow, "id" | "target" | "action">) =>
  Effect.gen(function* () {
    const going = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM scheduled_task_runs
      WHERE task_id = ${task.id} AND status IN ('claimed','waiting','running')`;
    if ((going[0]?.n ?? 0) > 0) return true;
    // An action task (the weekly follow-ups batch) never waits for the card it made: next week's
    // batch runs even while last week's card is still open.
    if (task.target !== "card" || task.action !== null) return false;
    const open = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM scheduled_task_runs r
      JOIN cards c ON c.id = r.card_id
      WHERE r.id = (SELECT id FROM scheduled_task_runs WHERE task_id = ${task.id} AND status = 'done' AND card_id IS NOT NULL
                    ORDER BY created_at DESC LIMIT 1)
        AND c.column_id <> 'done'`;
    return (open[0]?.n ?? 0) > 0;
  });

/** Runs of the task claimed in the 24 h before `nowMs` (skipped and missed rows do not count). */
const claimedLastDay = (sql: SqlClient.SqlClient, taskId: string, nowMs: number) =>
  Effect.gen(function* () {
    const rows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM scheduled_task_runs
      WHERE task_id = ${taskId} AND created_at > ${nowMs - 86_400_000}
        AND status IN ('claimed','waiting','running','done','failed')`;
    return rows[0]?.n ?? 0;
  });

export interface Claimed {
  readonly runId: string;
  readonly taskId: string;
  readonly projectId: string;
}

/**
 * One tick's claims: every enabled task due at `nowMs` gets its rows (`planDue`) and its next slot,
 * in one transaction. Returns the runs claimed to start, and the projects whose tasks changed.
 */
export const claimDue = (nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const due = (yield* sql.unsafe<StoredTask>(
          `SELECT ${TASK_COLUMNS} FROM scheduled_tasks WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?`,
          [nowMs],
        )).map(toTask);
        const claimed: Claimed[] = [];
        const projects = new Set<string>();
        for (const task of due) {
          const active = yield* taskActive(sql, task);
          const startedLastDay = yield* claimedLastDay(sql, task.id, nowMs);
          // Harness 2026-12-23: the nightly on main always catches up (`DueTask.alwaysCatchUp`).
          const plan = planDue({ ...task, alwaysCatchUp: task.action === "main-e2e" }, nowMs, { active, startedLastDay });
          if (plan === null) continue;
          projects.add(task.projectId);
          for (const row of plan.rows) {
            const id = randomUUID();
            const ended = row.status === "claimed" ? null : nowMs;
            const inserted = yield* sql<{ readonly id: string }>`INSERT OR IGNORE INTO scheduled_task_runs
                (id, task_id, scheduled_for, "trigger", status, created_at, ended_at)
              VALUES (${id}, ${task.id}, ${row.scheduledFor}, ${row.trigger}, ${row.status}, ${nowMs}, ${ended})
              RETURNING id`;
            if (row.status === "claimed" && inserted.length > 0) claimed.push({ runId: id, taskId: task.id, projectId: task.projectId });
          }
          const enabled = plan.disable ? 0 : 1;
          yield* sql`UPDATE scheduled_tasks SET next_run_at = ${plan.nextRunAt}, enabled = ${enabled} WHERE id = ${task.id}`;
        }
        return { claimed, projects: [...projects] };
      }),
    );
  }).pipe(Effect.orDie);

/**
 * Run now: a `manual` run claimed at `nowMs` (the next free ms on a clash), or `overlap` when a run
 * of the task still goes. The daily cap never refuses the owner's own click.
 */
export const claimManual = (task: Pick<TaskRow, "id" | "target" | "action">, nowMs: number, trigger: "manual" | "schedule" = "manual") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        if (yield* taskActive(sql, task)) return { kind: "overlap" as const };
        const id = randomUUID();
        for (let at = nowMs; at < nowMs + 1000; at++) {
          const inserted = yield* sql<{ readonly id: string }>`INSERT OR IGNORE INTO scheduled_task_runs
              (id, task_id, scheduled_for, "trigger", status, created_at)
            VALUES (${id}, ${task.id}, ${at}, ${trigger}, 'claimed', ${nowMs}) RETURNING id`;
          if (inserted.length > 0) return { kind: "claimed" as const, runId: id };
        }
        return yield* Effect.die(new Error("no free slot for a manual run"));
      }),
    );
  }).pipe(Effect.orDie);

// ── AFT-586: loops ────────────────────────────────────────────────────────────────────────

/** The chat's loops (ended ones included), oldest first. */
export const loopsOfThread = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<StoredTask>(
      `SELECT ${TASK_COLUMNS} FROM scheduled_tasks WHERE loop_thread_id = ? ORDER BY created_at, id`,
      [threadId],
    );
    return rows.map(toTask);
  }).pipe(Effect.orDie);

/** Loops still on whose end time passed. */
export const expiredLoops = (nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<StoredTask>(
      `SELECT ${TASK_COLUMNS} FROM scheduled_tasks WHERE loop_thread_id IS NOT NULL AND loop_ended_reason IS NULL
         AND loop_expires_at IS NOT NULL AND loop_expires_at <= ?`,
      [nowMs],
    );
    return rows.map(toTask);
  }).pipe(Effect.orDie);

/** A self-paced loop's next run (null: none yet) and the agent's reason. */
export const setLoopNext = (taskId: string, nextRunAt: number | null, reason: string | null, nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE scheduled_tasks SET next_run_at = ${nextRunAt}, loop_reason = ${reason}, updated_at = ${nowMs} WHERE id = ${taskId}`;
  }).pipe(Effect.orDie);

/** The loop ends (stopped by its agent, expired, its chat gone): off for good, with why. */
export const endLoop = (taskId: string, reason: string, nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE scheduled_tasks SET enabled = 0, next_run_at = NULL, loop_ended_reason = ${reason}, updated_at = ${nowMs}
      WHERE id = ${taskId}`;
  }).pipe(Effect.orDie);

/** Runs of the task that started (done, failed or going). */
export const startedRuns = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM scheduled_task_runs
      WHERE task_id = ${taskId} AND status IN ('claimed','waiting','running','done','failed')`;
    return rows[0]?.n ?? 0;
  }).pipe(Effect.orDie);

export interface RunPatch {
  readonly status?: ScheduledRunStatus;
  readonly waitingFor?: ScheduledWaitingFor | null;
  readonly threadId?: string;
  readonly cardId?: string;
  readonly tokens?: number | null;
  readonly error?: string | null;
  readonly retries?: number;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly noChange?: boolean;
}

/** Writes the given fields of the run (others unchanged). */
export const patchRun = (id: string, p: RunPatch) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    const set = (column: string, value: string | number | null) => {
      sets.push(`${column} = ?`);
      params.push(value);
    };
    if (p.status !== undefined) set("status", p.status);
    if (p.waitingFor !== undefined) set("waiting_for", p.waitingFor);
    if (p.threadId !== undefined) set("thread_id", p.threadId);
    if (p.cardId !== undefined) set("card_id", p.cardId);
    if (p.tokens !== undefined) set("tokens", p.tokens);
    if (p.error !== undefined) set("error", p.error);
    if (p.retries !== undefined) set("retries", p.retries);
    if (p.startedAt !== undefined) set("started_at", p.startedAt);
    if (p.endedAt !== undefined) set("ended_at", p.endedAt);
    if (p.noChange !== undefined) set("no_change", p.noChange ? 1 : 0);
    if (sets.length === 0) return;
    yield* sql.unsafe(`UPDATE scheduled_task_runs SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
  }).pipe(Effect.orDie);

export const setLastRunAt = (taskId: string, at: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE scheduled_tasks SET last_run_at = ${at} WHERE id = ${taskId}`;
  }).pipe(Effect.orDie);

/** The tokens a chat used (its usage totals; 0 without any). */
export const threadTokens = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly i: number | null; readonly o: number | null }>`SELECT input_tokens AS i, output_tokens AS o
      FROM thread_usage WHERE thread_id = ${threadId}`;
    const row = rows[0];
    return row === undefined ? 0 : (row.i ?? 0) + (row.o ?? 0);
  }).pipe(Effect.orDie);

/** 2026-12-10: the settings key of main's last green sha (the nightly `main-e2e` task's). */
export const mainGreenKey = (projectId: string): string => `scheduled.mainE2eGreen.${projectId}`;

/** Main's last green sha for the project's nightly, or null when none was recorded. */
export const mainGreen = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly value: string }>`SELECT value FROM settings WHERE key = ${mainGreenKey(projectId)}`;
    const value = rows[0]?.value ?? "";
    return value === "" ? null : value;
  }).pipe(Effect.orDie);

export const setMainGreen = (projectId: string, sha: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO settings (key, value) VALUES (${mainGreenKey(projectId)}, ${sha})
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
  }).pipe(Effect.orDie);

/** 2026-12-13 (main batch): every enabled `action` task, across projects (oldest first). */
export const enabledActionTasks = (action: ScheduleAction) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<StoredTask>(
      `SELECT ${TASK_COLUMNS} FROM scheduled_tasks WHERE action = ? AND enabled = 1 ORDER BY created_at, id`,
      [action],
    );
    return rows.map(toTask);
  }).pipe(Effect.orDie);

/**
 * Harness 2026-12-23: when main's whole suite last gave a result (green, red with failures, or
 * skipped because main had not moved since a green one), as epoch ms; null: never. A run that
 * failed before its tests ran or whose suite did not finish is no result.
 */
export const lastMainVerifiedAt = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly at: number | null }>`SELECT MAX(r.ended_at) AS at FROM scheduled_task_runs r
      JOIN scheduled_tasks t ON t.id = r.task_id
      WHERE t.project_id = ${projectId} AND t.action = 'main-e2e' AND r.ended_at IS NOT NULL
        AND (r.status IN ('done', 'skipped-unchanged') OR (r.status = 'failed' AND r.error LIKE 'Main is red%'))`;
    return rows[0]?.at ?? null;
  }).pipe(Effect.orDie);

/** Main counts as unverified past this long without a whole-suite result (a nightly plus slack). */
export const MAIN_VERIFIED_MAX_AGE_MS = 26 * 3_600_000;

/** Why main is unverified at `nowMs` (null: a whole-suite result is recent enough). Pure. */
export const mainUnverifiedReason = (lastAt: number | null, nowMs: number): string | null => {
  if (lastAt === null) return "main has no whole-suite result yet";
  const age = nowMs - lastAt;
  if (age <= MAIN_VERIFIED_MAX_AGE_MS) return null;
  const hours = Math.floor(age / 3_600_000);
  return hours >= 48 ? `no whole-suite result on main for ${Math.floor(hours / 24)} days` : `no whole-suite result on main for ${hours} h`;
};

/** Review 2026-12-14: whether the project has an enabled task of `action`. */
export const hasEnabledActionTask = (projectId: string, action: ScheduleAction) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM scheduled_tasks
      WHERE project_id = ${projectId} AND action = ${action} AND enabled = 1`;
    return (rows[0]?.n ?? 0) > 0;
  }).pipe(Effect.orDie);

/**
 * 2026-12-13 (main batch): the settings key of main's last whole-suite run (`<sha> <startedAtMs>`,
 * plus ` error` when that run could not finish: review 2026-12-14).
 */
export const mainBatchKey = (projectId: string): string => `scheduled.mainBatch.${projectId}`;

export interface MainBatchRow {
  readonly sha: string;
  readonly atMs: number;
  /** The last attempt could not finish: `sha` is still the batch's start (it is retried after the interval). */
  readonly errored: boolean;
}

/** Main's last whole-suite run (its sha and start), or null when none was recorded. */
export const mainBatch = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly value: string }>`SELECT value FROM settings WHERE key = ${mainBatchKey(projectId)}`;
    const [sha, at, mark] = (rows[0]?.value ?? "").split(" ");
    const atMs = Number(at);
    return sha === undefined || sha === "" || !Number.isFinite(atMs) ? null : ({ sha, atMs, errored: mark === "error" } satisfies MainBatchRow);
  }).pipe(Effect.orDie);

export const setMainBatch = (projectId: string, sha: string, atMs: number, errored = false) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const value = `${sha} ${atMs}${errored ? " error" : ""}`;
    yield* sql`INSERT INTO settings (key, value) VALUES (${mainBatchKey(projectId)}, ${value})
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
  }).pipe(Effect.orDie);

/**
 * Review 2026-12-14: the settings key of main's last red whole-suite run (JSON `{ sha, specs }`):
 * the next red batch bisects only the specs that were not failing then, over the merges after it.
 */
export const mainRedKey = (projectId: string): string => `scheduled.mainRed.${projectId}`;

/** Main's last red whole-suite run (its sha and failing specs), or null. */
export const mainRed = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly value: string }>`SELECT value FROM settings WHERE key = ${mainRedKey(projectId)}`;
    try {
      const doc: unknown = JSON.parse(rows[0]?.value ?? "null");
      if (typeof doc !== "object" || doc === null) return null;
      const { sha, specs } = doc as { sha?: unknown; specs?: unknown };
      if (typeof sha !== "string" || sha === "" || !Array.isArray(specs)) return null;
      return { sha, specs: specs.filter((s): s is string => typeof s === "string") };
    } catch {
      return null;
    }
  }).pipe(Effect.orDie);

export const setMainRed = (projectId: string, sha: string, specs: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO settings (key, value) VALUES (${mainRedKey(projectId)}, ${JSON.stringify({ sha, specs })})
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
  }).pipe(Effect.orDie);

/** Whether the project has a task of `action` already. */
export const hasActionTask = (projectId: string, action: ScheduleAction) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM scheduled_tasks
      WHERE project_id = ${projectId} AND action = ${action}`;
    return (rows[0]?.n ?? 0) > 0;
  }).pipe(Effect.orDie);

/** 2026-12-08: the settings key that says the project's weekly follow-ups task was seeded once. */
export const followUpsTaskSeededKey = (projectId: string): string => `scheduled.followUpsSeeded.${projectId}`;

/** Metrics 2: the settings key that says the project's daily report task was seeded once. */
export const boardReportTaskSeededKey = (projectId: string): string => `scheduled.boardReportSeeded.${projectId}`;

/** The "seeded once" key of a seeded action's task (the follow-ups key predates the others). */
export const seededKeyOf = (action: ScheduleAction, projectId: string): string =>
  action === "follow-ups" ? followUpsTaskSeededKey(projectId) : action === "board-report" ? boardReportTaskSeededKey(projectId) : `scheduled.${action}Seeded.${projectId}`;

/**
 * 2026-12-08: the project's task of `action`, seeded once: none is made when one exists, or when one
 * was seeded before (the owner deleted it: it stays deleted). Returns the new task's id, or null.
 */
export const seedActionTask = (t: TaskWrite & { readonly action: ScheduleAction }, nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const key = seededKeyOf(t.action, t.projectId);
    const seeded = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM settings WHERE key = ${key}`;
    if ((seeded[0]?.n ?? 0) > 0) return null;
    const existing = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM scheduled_tasks
      WHERE project_id = ${t.projectId} AND action = ${t.action}`;
    yield* sql`INSERT INTO settings (key, value) VALUES (${key}, ${String(nowMs)}) ON CONFLICT(key) DO NOTHING`;
    if ((existing[0]?.n ?? 0) > 0) return null;
    return yield* saveTask(t, nowMs);
  }).pipe(Effect.orDie);

/** Metrics 2: the project's task of `action` (the oldest, should there be more), or null. */
export const actionTask = (projectId: string, action: ScheduleAction) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<StoredTask>(
      `SELECT ${TASK_COLUMNS} FROM scheduled_tasks WHERE project_id = ? AND action = ? ORDER BY created_at, id LIMIT 1`,
      [projectId, action],
    );
    const row = rows[0];
    return row === undefined ? null : toTask(row);
  }).pipe(Effect.orDie);

/** Whether the project's task of `action` was seeded before (it may have been deleted since). */
export const wasSeeded = (projectId: string, action: ScheduleAction) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM settings WHERE key = ${seededKeyOf(action, projectId)}`;
    return (rows[0]?.n ?? 0) > 0;
  }).pipe(Effect.orDie);
