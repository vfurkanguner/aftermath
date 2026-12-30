import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { AgentId, NonNegativeInt, PermissionMode, PositiveInt } from "./domain.js";
import { EVENT_PROBLEMS, EventSource } from "./automations.js";
import { DbError, NotFound } from "./errors.js";

/*
 * Scheduled tasks (spec 2026-12-06-scheduled-tasks-design.md): a saved prompt run on a schedule,
 * once at a set time, or by hand. Each run opens a chat (unattended until the owner writes in it)
 * or creates a card. Only the owner authors them (every RPC here is owner-remote); no agent tool
 * reads or writes one.
 */

export const SCHEDULE_TRIGGERS = ["cron", "once", "manual", "event"] as const;
export type ScheduleTrigger = (typeof SCHEDULE_TRIGGERS)[number];

export const SCHEDULE_TARGETS = ["chat", "card"] as const;
export type ScheduleTarget = (typeof SCHEDULE_TARGETS)[number];

/** The columns a card-target run may create its card in. */
export const SCHEDULE_CARD_COLUMNS = ["todo", "backlog"] as const;
export type ScheduleCardColumn = (typeof SCHEDULE_CARD_COLUMNS)[number];

/**
 * 2026-12-08: a task whose run is a harness action, not an agent turn. `follow-ups`: collects the
 * project's open follow-up cards into one "Follow-ups week <date>" card in To do and archives them
 * (seeded once per project, Mondays 09:00; the owner can edit, turn off or delete it). Its prompt
 * is only a description; agent and model are what the collected card runs with.
 */
export const SCHEDULE_ACTIONS = ["follow-ups", "main-e2e", "board-report"] as const;
export type ScheduleAction = (typeof SCHEDULE_ACTIONS)[number];
export const FOLLOW_UPS_TASK_TITLE = "Collect follow-ups";
export const FOLLOW_UPS_TASK_SCHEDULE = "every monday at 09:00";
export const FOLLOW_UPS_TASK_PROMPT =
  "Collects this project's open follow-up cards (minor and nit review findings) into one card in To do and archives them. No agent turn runs for the collecting.";

/**
 * 2026-12-10 (the "Nightly" card): `main-e2e` runs the project's whole e2e suite at main's head in
 * a clean detached worktree, on the board's test slots and its whole-suite slot like a card's run
 * (the suite is told `E2E_NIGHTLY_ENV`). No agent turn. A scheduled slot is skipped when main has
 * not moved since its last green run (`skipped-unchanged`); Run now always runs. Green: main's sha
 * is recorded. Red: one To do card "main is red: <specs>" is opened, or updated (never a second),
 * and it waits in Needs you. One per project. Harness 2026-12-14: none was ever added, so neither the
 * nightly nor the main batch ever ran and main's baseline stayed empty: it is seeded once for each
 * project with cards whose suite may run outside the sandbox (`seedMainE2eTasks`); the owner can
 * turn it off or delete it (deleted, it stays deleted).
 */
export const MAIN_E2E_TASK_TITLE = "Nightly e2e on main";
export const MAIN_E2E_TASK_SCHEDULE = "every day at 03:00";
export const MAIN_E2E_TASK_PROMPT =
  "Runs the whole e2e suite at main's head in a clean worktree, on the board's test slots. Skipped when main has not moved since the last green run. Green: nothing else happens. Red: one To do card “main is red: …” with the failures and the merges since the last green run. No agent turn runs for the suite.";
/**
 * Metrics 2 (roadmap C4): `board-report` builds the project's daily report from the board's
 * numbers (no agent turn): what merged and reverted since the last report, what is stuck and the
 * one action that unblocks it, rate-limit pauses and the time lost, $ spent. It is kept for the
 * metrics panel, shown as one macOS notification and pushed to the owner's iPhone. Seeded once per
 * project with cards (every day at 09:00, on); the owner can edit, turn off or delete it.
 */
export const BOARD_REPORT_TASK_TITLE = "Daily board report";
export const BOARD_REPORT_TASK_SCHEDULE = "every day at 09:00";
export const BOARD_REPORT_TASK_PROMPT =
  "Builds this project's daily report from the board's numbers: what merged and reverted since the last report, what is stuck and the one action that unblocks it, rate-limit pauses and the time they cost, and $ spent. Shown in the Metrics panel, sent as one notification and to your iPhone. No agent turn runs for it.";
/** Told to the nightly's suite (`1`): run the whole suite, whatever changed (scripts/board-e2e: `--nightly`). */
export const E2E_NIGHTLY_ENV = "E2E_NIGHTLY";
/** 2026-12-13: told to a main batch's bisection probe: the merge's first parent, the base its affected tests are selected against. */
export const E2E_BASE_ENV = "E2E_BASE";

export const SCHEDULED_RUN_TRIGGERS = ["schedule", "catch-up", "manual", "event"] as const;
export type ScheduledRunTrigger = (typeof SCHEDULED_RUN_TRIGGERS)[number];

export const SCHEDULED_RUN_STATUSES = [
  "claimed",
  "waiting",
  "running",
  "done",
  "failed",
  "skipped-overlap",
  "skipped-cap",
  "missed",
  /** 2026-12-10: a `main-e2e` slot with main where its last green run left it. */
  "skipped-unchanged",
  /** Something came in and the owner said no. */
  "declined",
] as const;
export type ScheduledRunStatus = (typeof SCHEDULED_RUN_STATUSES)[number];

/** Why a `waiting` run has not started. */
/** AFT-586: `turn`: a loop's run waits for the turn running in its chat. */
export const SCHEDULED_WAITING_FOR = ["slot", "rate-limit", "account-login", "hold", "turn"] as const;
export type ScheduledWaitingFor = (typeof SCHEDULED_WAITING_FOR)[number];

/** A run still going (it holds the task: the next slot is skipped). */
export const isActiveRunStatus = (s: ScheduledRunStatus): boolean => s === "claimed" || s === "waiting" || s === "running";

/** A missed slot runs once on wake when it is at most this old; older ones are recorded as missed. */
export const SCHEDULE_MAX_LATENESS_MS = 12 * 3_600_000;
/** A slot run later than this counts as a catch-up. */
export const SCHEDULE_CATCH_UP_AFTER_MS = 2 * 60_000;
export const SCHEDULE_DAILY_CAP_DEFAULT = 24;
export const SCHEDULE_DAILY_CAP_MAX = 1440;
export const SCHEDULE_MAX_TURNS_MAX = 500;
export const SCHEDULE_TITLE_MAX = 120;
export const SCHEDULE_PROMPT_MAX = 20_000;
/** A rate-limited chat run continues in the same chat at most this many times. */
export const SCHEDULE_RATE_LIMIT_RESUMES = 12;
/** The message a rate-limited chat run continues with. */
export const SCHEDULE_CONTINUE_TEXT = "Continue where you left off.";

export const ScheduledTaskInput = Schema.Struct({
  /** Absent: a new task. */
  id: Schema.optionalKey(Schema.String),
  projectId: Schema.String,
  title: Schema.String,
  prompt: Schema.String,
  trigger: Schema.Literals(SCHEDULE_TRIGGERS),
  /** For `cron`: the plain words or cron the owner typed (the server reads it again). */
  scheduleText: Schema.optionalKey(Schema.String),
  /** For `once`: epoch ms. */
  runAt: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
  /** For `event`: what starts it. */
  event: Schema.optionalKey(EventSource),
  /** The owner's IANA time zone. */
  timezone: Schema.String,
  target: Schema.Literals(SCHEDULE_TARGETS),
  cardColumn: Schema.optionalKey(Schema.Literals(SCHEDULE_CARD_COLUMNS)),
  agent: AgentId,
  model: Schema.String,
  /** Absent or null: the settings' default account of the agent. */
  accountId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  permissionMode: PermissionMode,
  maxTurns: Schema.optionalKey(Schema.NullOr(PositiveInt)),
  dailyCap: Schema.optionalKey(PositiveInt),
  enabled: Schema.optionalKey(Schema.Boolean),
  /**
   * 2026-12-10: a new task only: the owner's `main-e2e` (the nightly). Ignored on an edit (a task
   * keeps the action it was made with); `follow-ups` is seeded, never made here.
   */
  action: Schema.optionalKey(Schema.Literal("main-e2e")),
});
export type ScheduledTaskInput = typeof ScheduledTaskInput.Type;

export const ScheduledRun = Schema.Struct({
  id: Schema.String,
  taskId: Schema.String,
  /** The slot (epoch ms); a manual run's is the click's time. */
  scheduledFor: NonNegativeInt,
  trigger: Schema.Literals(SCHEDULED_RUN_TRIGGERS),
  status: Schema.Literals(SCHEDULED_RUN_STATUSES),
  waitingFor: Schema.NullOr(Schema.Literals(SCHEDULED_WAITING_FOR)),
  threadId: Schema.NullOr(Schema.String),
  cardId: Schema.NullOr(Schema.String),
  tokens: Schema.NullOr(NonNegativeInt),
  error: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(NonNegativeInt),
  endedAt: Schema.NullOr(NonNegativeInt),
  /** AFT-586: a loop's run the agent marked "no change" (`board_loop_next`). Absent: false. */
  noChange: Schema.optionalKey(Schema.Boolean),
  /** What came in and started it. */
  from: Schema.optionalKey(Schema.Struct({ who: Schema.String, title: Schema.String })),
});
export type ScheduledRun = typeof ScheduledRun.Type;

/**
 * AFT-586: a `/loop` of a chat: the task's runs send its prompt as a new turn in that same chat
 * (`threadId`), on its cron (`interval`) or when the agent last asked (`self-paced`).
 */
export const LOOP_MODES = ["interval", "self-paced"] as const;
export type LoopMode = (typeof LOOP_MODES)[number];
export const ScheduledLoop = Schema.Struct({
  threadId: Schema.String,
  mode: Schema.Literals(LOOP_MODES),
  /** Epoch ms: the loop ends itself then (30 days after it was made). */
  expiresAt: NonNegativeInt,
  /** Runs that started (done, failed or going). */
  runs: NonNegativeInt,
  /** Why the agent picked the next run's time (self-paced), or why the loop stopped. */
  reason: Schema.NullOr(Schema.String),
  /** Set when the loop ended (stopped by its agent, expired or its chat gone): it never runs again. */
  endedReason: Schema.NullOr(Schema.String),
});
export type ScheduledLoop = typeof ScheduledLoop.Type;

export const ScheduledTask = Schema.Struct({
  id: Schema.String,
  projectId: Schema.String,
  title: Schema.String,
  prompt: Schema.String,
  trigger: Schema.Literals(SCHEDULE_TRIGGERS),
  /** The cron as stored (`cron` trigger), else null. */
  cron: Schema.NullOr(Schema.String),
  /** What the owner typed for it (shown again in the form). */
  scheduleText: Schema.NullOr(Schema.String),
  /** The schedule in words ("Weekdays at 09:00", "Once on …", "Only by hand"). */
  words: Schema.String,
  runAt: Schema.NullOr(NonNegativeInt),
  timezone: Schema.String,
  target: Schema.Literals(SCHEDULE_TARGETS),
  cardColumn: Schema.Literals(SCHEDULE_CARD_COLUMNS),
  /** A harness action instead of a prompt (`SCHEDULE_ACTIONS`); absent: an agent task. Never changed by a save. */
  action: Schema.optionalKey(Schema.Literals(SCHEDULE_ACTIONS)),
  agent: AgentId,
  model: Schema.String,
  accountId: Schema.NullOr(Schema.String),
  permissionMode: PermissionMode,
  maxTurns: Schema.NullOr(PositiveInt),
  dailyCap: PositiveInt,
  enabled: Schema.Boolean,
  /** Epoch ms of the next slot; null when off, manual, or a spent one-time task. */
  nextRunAt: Schema.NullOr(NonNegativeInt),
  /** The next 3 slots (empty when none). */
  nextRuns: Schema.Array(NonNegativeInt),
  lastRunAt: Schema.NullOr(NonNegativeInt),
  /** The newest run (any status), for the list's "last result". */
  lastRun: Schema.NullOr(ScheduledRun),
  /** The run going now (claimed, waiting or running), if any. */
  activeRun: Schema.NullOr(ScheduledRun),
  /** Tokens over every run. */
  totalTokens: NonNegativeInt,
  createdAt: NonNegativeInt,
  updatedAt: NonNegativeInt,
  /** What starts it (`event` trigger), and why it cannot hear it now. */
  event: Schema.optionalKey(EventSource),
  problem: Schema.optionalKey(Schema.Literals(EVENT_PROBLEMS)),
  /** AFT-586: a chat's `/loop` (absent: an ordinary task). */
  loop: Schema.optionalKey(ScheduledLoop),
});
export type ScheduledTask = typeof ScheduledTask.Type;

/** A field of the form the server could not accept, with the reason to show beside it. */
export class ScheduleInvalid extends Schema.TaggedError<ScheduleInvalid>()("ScheduleInvalid", {
  field: Schema.Literals(["title", "prompt", "schedule", "runAt", "timezone", "account", "maxTurns", "dailyCap", "event"]),
  message: Schema.String,
}) {}

/** Run now refused: the previous run still goes (`overlap`), or the task's project is gone. */
export class ScheduledRunRefused extends Schema.TaggedError<ScheduledRunRefused>()("ScheduledRunRefused", {
  reason: Schema.Literals(["overlap"]),
  message: Schema.String,
}) {}

export const ScheduledRpcs = RpcGroup.make(
  Rpc.make("ListScheduledTasks", {
    payload: { projectId: Schema.String },
    success: Schema.Array(ScheduledTask),
    error: Schema.Union([NotFound, DbError]),
  }),
  /** The project's tasks at once, then again after every change (a save, a run's step). */
  Rpc.make("WatchScheduledTasks", {
    payload: { projectId: Schema.String },
    success: Schema.Array(ScheduledTask),
    error: Schema.Union([NotFound, DbError]),
    stream: true,
  }),
  /** Creates or updates a task; the schedule is read again on the server. */
  Rpc.make("SaveScheduledTask", {
    payload: { task: ScheduledTaskInput },
    success: ScheduledTask,
    error: Schema.Union([NotFound, ScheduleInvalid, DbError]),
  }),
  Rpc.make("DeleteScheduledTask", {
    payload: { taskId: Schema.String },
    success: Schema.Void,
    error: Schema.Union([NotFound, DbError]),
  }),
  Rpc.make("SetScheduledTaskEnabled", {
    payload: { taskId: Schema.String, enabled: Schema.Boolean },
    success: ScheduledTask,
    error: Schema.Union([NotFound, DbError]),
  }),
  Rpc.make("RunScheduledTaskNow", {
    payload: { taskId: Schema.String },
    success: ScheduledRun,
    error: Schema.Union([NotFound, ScheduledRunRefused, DbError]),
  }),
  /**
   * AFT-586: `/loop …` typed in a chat's composer: a loop of that chat (read again on the server,
   * `parseLoopCommand`). Its first run starts at once. `timezone`: the owner's.
   */
  Rpc.make("CreateLoop", {
    payload: { threadId: Schema.String, text: Schema.String, timezone: Schema.String },
    success: ScheduledTask,
    error: Schema.Union([NotFound, ScheduleInvalid, DbError]),
  }),
  /** The task's runs, newest first (at most `limit`, default 50). */
  Rpc.make("ListScheduledTaskRuns", {
    payload: { taskId: Schema.String, limit: Schema.optionalKey(PositiveInt) },
    success: Schema.Array(ScheduledRun),
    error: Schema.Union([NotFound, DbError]),
  }),
);
