import {
  type AgentId,
  describeCron,
  MAIN_BATCH_HOURS_DEFAULT,
  MAIN_E2E_TASK_PROMPT,
  isTimeZone,
  NotFound,
  parseCron,
  parseSchedule,
  SCHEDULE_CONTINUE_TEXT,
  SCHEDULE_DAILY_CAP_DEFAULT,
  SCHEDULE_DAILY_CAP_MAX,
  SCHEDULE_MAX_TURNS_MAX,
  SCHEDULE_PROMPT_MAX,
  SCHEDULE_RATE_LIMIT_RESUMES,
  SCHEDULE_TITLE_MAX,
  type ScheduledRun,
  ScheduledRunRefused,
  type ScheduledTask,
  type ScheduledTaskInput,
  ScheduleInvalid,
  type TurnFailureReason,
} from "@aftermath/contracts";
import { Cause, Context, Effect, Fiber, PubSub, Schedule, Semaphore, Stream } from "effect";
import type { BoardReport } from "@aftermath/contracts";
import { SqlClient } from "effect/sql";
import * as Cards from "../db/cards.js";
import * as Projects from "../db/projects.js";
import type { FailureClass } from "../kanban/failure-class.js";
import { localTimeZone, migrateGoalFollowUpsAtBoot, seedFollowUpsTasksAtBoot } from "../kanban/follow-ups.js";
import { readTestSettings } from "../kanban/e2e-config.js";
import { failingSpecs, type MainRedInput } from "../kanban/main-red.js";
import { batchDue, type BisectResult, bisectMerges, bisectScope, type ProbeResult, probeResultOf } from "./main-batch.js";
import { seedBoardReportTasks } from "./board-report-task.js";
import { seedMainE2eTasks } from "./main-e2e-task.js";
import { firstSlotAfter, upcomingSlots } from "./due.js";
import { MERGES_MAX, type MainE2eDeps, type MainQuarantineSignal, type MainSuiteResult } from "./main-e2e.js";
import * as Store from "./store.js";
import { dateIn, renderPrompt, timeIn } from "./template.js";

/*
 * Scheduled tasks §3 (spec 2026-12-06-scheduled-tasks-design.md): the tick, the runner and the
 * owner's operations. The schedule lives in the DB (`store.ts`); this keeps only what a running
 * chat turn needs in memory (its thread → run), rebuilt as failed after a restart.
 */

/** How often due tasks are looked for (also on boot, on wake and after a save). */
export const SCHEDULER_TICK_MS = 30_000;

/** What a run's turn end looks like to the scheduler (`ChatService.activity`'s `turn-ended`). */
export interface TurnEnded {
  readonly type: "turn-ended";
  readonly threadId: string;
  readonly turnId: string;
  readonly outcome: "completed" | "failed" | "interrupted";
  readonly message?: string;
  readonly reason?: TurnFailureReason;
}

/** The narrow seams the scheduler uses (tests replace them). */
export interface SchedulerDeps {
  readonly db: Context.Context<SqlClient.SqlClient>;
  /** The scheduler's clock (E2E: plus `AFTERMATH_TEST_SCHEDULER_CLOCK_FILE`'s offset). */
  readonly now: () => number;
  readonly tickMs: number;
  readonly chat: {
    readonly modelsOf: (agent: AgentId) => ReadonlyArray<string> | undefined;
    readonly createThread: (p: {
      readonly projectId: string;
      readonly agent: AgentId;
      readonly model: string;
      readonly permissionMode: ScheduledTask["permissionMode"];
      readonly title: string;
      readonly accountId: string;
      readonly scheduled: { readonly taskId: string; readonly maxTurns: number | null };
    }) => Effect.Effect<{ readonly id: string }, unknown>;
    readonly send: (threadId: string, text: string) => Effect.Effect<{ readonly turnId: string }, unknown>;
    /** Every turn's end (the engine's `activity`, filtered). */
    readonly turnEnds: Stream.Stream<TurnEnded>;
  };
  readonly board: {
    readonly createCard: (p: {
      readonly projectId: string;
      readonly column: "todo" | "backlog";
      readonly title: string;
      readonly description: string;
      readonly agent: AgentId;
      readonly model: string;
      readonly permissionMode: ScheduledTask["permissionMode"];
      readonly accountId: string | undefined;
      readonly createdByTask: { readonly label: string; readonly runId: string };
    }) => Effect.Effect<{ readonly id: string }, unknown>;
    /**
     * 2026-12-08: the weekly follow-ups batch (`action: "follow-ups"`): collects the project's open
     * follow-up cards into one card in To do. Null: nothing to collect. No agent turn.
     */
    readonly batchFollowUps: (p: {
      readonly projectId: string;
      readonly date: string;
      readonly agent: AgentId;
      readonly model: string;
      readonly permissionMode: ScheduledTask["permissionMode"];
      readonly accountId: string;
      readonly createdByTask: { readonly label: string; readonly runId: string };
    }) => Effect.Effect<{ readonly id: string; readonly collected: number } | null, unknown>;
    /** 2026-12-10: a red nightly opens or updates the project's one "main is red" card (null: the board is full). */
    readonly reportMainRed: (p: MainRedInput) => Effect.Effect<{ readonly id: string } | null, unknown>;
    /**
     * Automatic quarantine (owner 2026-12-13): a nightly's flaky tests are quarantined (each with
     * its fix card) and its quarantined tests' passes on main counted toward their release.
     */
    readonly reportMainQuarantine?: (p: {
      readonly projectId: string;
      readonly runId: string;
      readonly signal: MainQuarantineSignal;
      readonly agent: AgentId;
      readonly model: string;
      readonly permissionMode: ScheduledTask["permissionMode"];
      readonly accountId: string;
      readonly createdByTask: { readonly label: string; readonly runId: string };
    }) => Effect.Effect<unknown, unknown>;
  };
  /** 2026-12-10: the nightly `main-e2e` task's git and suite (`main-e2e.ts`). */
  readonly mainE2e: MainE2eDeps;
  /**
   * Metrics 2: the daily `board-report` task. `make` builds the project's report from the board's
   * numbers and stores it (no agent turn); `deliver` hands it to the notifications (coalesced).
   */
  readonly report: {
    readonly make: (p: { readonly projectId: string; readonly runId: string; readonly nowMs: number }) => Effect.Effect<BoardReport, unknown>;
    readonly deliver: (report: BoardReport) => Effect.Effect<void>;
  };
  readonly engine: {
    readonly acquireSlot: (key: string) => Effect.Effect<boolean>;
    readonly releaseSlot: (key: string) => Effect.Effect<void>;
    readonly dispatchHeld: () => boolean;
    /** 2026-12-13 (main batch): test runs waiting for a slot now (0: the tests are idle). */
    readonly testRunsQueued: () => number;
    readonly accountBlockOf: (accountId: string) => { readonly kind: "login" } | { readonly kind: "rate-limit"; readonly untilMs: number } | null;
    readonly classifyFailure: (accountId: string, text: string | null, reason: TurnFailureReason | null) => Effect.Effect<FailureClass>;
    /** Board change signals (a slot freed, say): the runner looks again. */
    readonly changes: Stream.Stream<unknown>;
  };
  /** The account a task runs on (`undefined`: the agent's default); fails when it cannot. */
  readonly resolveAccount: (agent: AgentId, accountId: string | undefined) => Effect.Effect<string, unknown>;
  readonly log: (line: string) => Effect.Effect<void>;
}

export interface SchedulerShape {
  readonly list: (projectId: string) => Effect.Effect<ReadonlyArray<ScheduledTask>, NotFound>;
  readonly watch: (projectId: string) => Stream.Stream<ReadonlyArray<ScheduledTask>, NotFound>;
  readonly save: (input: ScheduledTaskInput) => Effect.Effect<ScheduledTask, NotFound | ScheduleInvalid>;
  readonly remove: (taskId: string) => Effect.Effect<void, NotFound>;
  readonly setEnabled: (taskId: string, enabled: boolean) => Effect.Effect<ScheduledTask, NotFound>;
  readonly runNow: (taskId: string) => Effect.Effect<ScheduledRun, NotFound | ScheduledRunRefused>;
  readonly runs: (taskId: string, limit: number) => Effect.Effect<ReadonlyArray<ScheduledRun>, NotFound>;
  /** Claims what is due and starts what can start. Never fails. */
  readonly tick: Effect.Effect<void>;
  /** The Mac woke: a tick now (missed slots coalesce into one catch-up). */
  readonly onPower: (event: "suspend" | "resume") => Effect.Effect<void>;
  /** Recovery, then the tick loop, the turn-end watcher and the board-signal watcher (in `scope`). */
  readonly start: Effect.Effect<void, never, import("effect").Scope.Scope>;
}

export class Scheduler extends Context.Service<Scheduler, SchedulerShape>()("aftermath/Scheduler") {}

const RESTART_COPY = "Aftermath restarted during the run.";
const STOPPED_COPY = "The run was stopped before it finished.";
const OVERLAP_COPY = "The previous run of this task is still going.";
const RUNS_DEFAULT = 50;
/** Metrics 2: how often projects without a report task are looked for (besides the boot). */
export const REPORT_SEED_EVERY_MS = 3_600_000;

const toRun = (r: Store.RunRow): ScheduledRun => ({
  id: r.id,
  taskId: r.taskId,
  scheduledFor: r.scheduledFor,
  trigger: r.trigger,
  status: r.status,
  waitingFor: r.waitingFor,
  threadId: r.threadId,
  cardId: r.cardId,
  tokens: r.tokens,
  error: r.error,
  startedAt: r.startedAt,
  endedAt: r.endedAt,
});

/** The schedule in words, for the list. */
export const taskWords = (t: Pick<Store.TaskRow, "trigger" | "cron" | "runAt" | "timezone">): string => {
  if (t.trigger === "manual") return "Only by hand";
  if (t.trigger === "once") return t.runAt === null ? "Once" : `Once on ${dateIn(t.runAt, t.timezone)} at ${timeIn(t.runAt, t.timezone)}`;
  if (t.cron === null) return "Repeats";
  const parsed = parseCron(t.cron);
  return parsed.ok ? describeCron(parsed.spec) : `Cron: ${t.cron}`;
};

const errorText = (e: unknown): string => {
  if (typeof e === "object" && e !== null) {
    const tag = (e as { _tag?: unknown })._tag;
    const message = (e as { message?: unknown }).message;
    if (typeof message === "string" && message !== "") return message;
    if (typeof tag === "string") return tag;
  }
  return String(e);
};

export const makeScheduler = (deps: SchedulerDeps): Effect.Effect<SchedulerShape> =>
  Effect.gen(function* () {
    const withDb = Effect.provideContext(deps.db);
    const signals = yield* PubSub.unbounded<string>();
    const changed = (projectId: string) => PubSub.publish(signals, projectId).pipe(Effect.asVoid);
    /** One pass at a time (claims, starts and turn ends never interleave). */
    const lock = yield* Semaphore.make(1);
    /** Running chat runs by thread: the run, its turn (null until `send` returned), its account. */
    const live = new Map<string, { readonly runId: string; turnId: string | null; readonly accountId: string; readonly projectId: string }>();
    /** 2026-12-10: the nightly runs whose suite fiber is going (waiting for a slot or running), and those fibers. */
    const mainLive = new Set<string>();
    const mainFibers = new Set<Fiber.Fiber<unknown, unknown>>();

    const requireProject = (projectId: string) =>
      Projects.get(projectId).pipe(
        withDb,
        Effect.flatMap((p) => (p._tag === "Some" ? Effect.succeed(p.value) : Effect.fail(new NotFound({ what: "project", id: projectId })))),
      );
    const requireTask = (taskId: string) =>
      Store.getTask(taskId).pipe(
        withDb,
        Effect.flatMap((t) => (t === null ? Effect.fail(new NotFound({ what: "scheduled task", id: taskId })) : Effect.succeed(t))),
      );

    const view = (t: Store.TaskRow): Effect.Effect<ScheduledTask> =>
      Effect.gen(function* () {
        const summary = yield* Store.runSummary(t.id).pipe(withDb);
        return {
          id: t.id,
          projectId: t.projectId,
          title: t.title,
          prompt: t.prompt,
          trigger: t.trigger,
          cron: t.cron,
          scheduleText: t.scheduleText,
          words: taskWords(t),
          runAt: t.runAt,
          timezone: t.timezone,
          target: t.target,
          cardColumn: t.cardColumn,
          ...(t.action === null ? {} : { action: t.action }),
          agent: t.agent,
          model: t.model,
          accountId: t.accountId,
          permissionMode: t.permissionMode,
          maxTurns: t.maxTurns,
          dailyCap: t.dailyCap,
          enabled: t.enabled,
          nextRunAt: t.enabled ? t.nextRunAt : null,
          nextRuns: upcomingSlots(t, deps.now(), 3),
          lastRunAt: t.lastRunAt,
          lastRun: summary.last === null ? null : toRun(summary.last),
          activeRun: summary.active === null ? null : toRun(summary.active),
          totalTokens: summary.totalTokens,
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
        };
      });

    const list = (projectId: string) =>
      requireProject(projectId).pipe(
        Effect.andThen(Store.listTasks(projectId).pipe(withDb)),
        Effect.flatMap((tasks) => Effect.forEach(tasks, view)),
      );

    // ── The runner ──────────────────────────────────────────────────────────────────────────

    const finish = (runId: string, projectId: string, patch: Store.RunPatch) =>
      Store.patchRun(runId, { endedAt: deps.now(), ...patch }).pipe(withDb, Effect.andThen(changed(projectId)));

    const startCard = (run: Store.RunRow, task: Store.TaskRow, projectName: string) =>
      Effect.gen(function* () {
        // A restart between the card and the run's end: the card is there already.
        const made = yield* Cards.byTaskRun(run.id).pipe(withDb);
        if (made._tag === "Some") {
          yield* finish(run.id, task.projectId, { status: "done", cardId: made.value.id, waitingFor: null });
          return;
        }
        const nowMs = deps.now();
        yield* Store.patchRun(run.id, { status: "running", startedAt: nowMs, waitingFor: null }).pipe(withDb);
        yield* Store.setLastRunAt(task.id, nowMs).pipe(withDb);
        const description = renderPrompt(task.prompt, { nowMs, timezone: task.timezone, lastRunAt: task.lastRunAt, project: projectName });
        const created = yield* deps.board
          .createCard({
            projectId: task.projectId,
            column: task.cardColumn,
            title: `${task.title} (${dateIn(nowMs, task.timezone)})`.slice(0, SCHEDULE_TITLE_MAX),
            description,
            agent: task.agent,
            model: task.model,
            permissionMode: task.permissionMode,
            accountId: task.accountId ?? undefined,
            createdByTask: { label: `scheduled task “${task.title}”`, runId: run.id },
          })
          .pipe(Effect.result);
        if (created._tag === "Success") {
          yield* finish(run.id, task.projectId, { status: "done", cardId: created.success.id, error: null });
        } else {
          yield* finish(run.id, task.projectId, { status: "failed", error: `The card could not be made: ${errorText(created.failure)}` });
        }
      });

    /** 2026-12-08: the weekly follow-ups batch: a harness action, no slot and no agent turn. */
    const startFollowUps = (run: Store.RunRow, task: Store.TaskRow) =>
      Effect.gen(function* () {
        const made = yield* Cards.byTaskRun(run.id).pipe(withDb);
        if (made._tag === "Some") {
          yield* finish(run.id, task.projectId, { status: "done", cardId: made.value.id, waitingFor: null });
          return;
        }
        const account = yield* deps.resolveAccount(task.agent, task.accountId ?? undefined).pipe(Effect.result);
        if (account._tag === "Failure") {
          yield* finish(run.id, task.projectId, { status: "failed", error: `The task's account cannot run it: ${errorText(account.failure)}` });
          return;
        }
        const nowMs = deps.now();
        yield* Store.patchRun(run.id, { status: "running", startedAt: nowMs, waitingFor: null }).pipe(withDb);
        yield* Store.setLastRunAt(task.id, nowMs).pipe(withDb);
        const batch = yield* deps.board
          .batchFollowUps({
            projectId: task.projectId,
            date: dateIn(nowMs, task.timezone),
            agent: task.agent,
            model: task.model,
            permissionMode: task.permissionMode,
            accountId: account.success,
            createdByTask: { label: `scheduled task “${task.title}”`, runId: run.id },
          })
          .pipe(Effect.result);
        if (batch._tag === "Failure") {
          yield* finish(run.id, task.projectId, { status: "failed", error: `The follow-ups could not be collected: ${errorText(batch.failure)}` });
        } else if (batch.success === null) {
          yield* finish(run.id, task.projectId, { status: "done", error: null });
        } else {
          yield* finish(run.id, task.projectId, { status: "done", cardId: batch.success.id, error: null });
        }
      });

    /**
     * 2026-12-10: the nightly on main (`action: "main-e2e"`): the whole e2e suite at main's head,
     * on the board's test slots, no agent turn. A scheduled slot with main unchanged since its last
     * green run is skipped (Run now always runs). Its suite runs in a fiber of its own (it takes
     * long); `mainLive` keeps the pump from starting it twice while it waits for a slot.
     */
    const startMainE2e = (run: Store.RunRow, task: Store.TaskRow) =>
      Effect.gen(function* () {
        if (mainLive.has(run.id)) return;
        const account = yield* deps.resolveAccount(task.agent, task.accountId ?? undefined).pipe(Effect.result);
        if (account._tag === "Failure") {
          yield* finish(run.id, task.projectId, { status: "failed", error: `The task's account cannot run it: ${errorText(account.failure)}` });
          return;
        }
        const head = yield* deps.mainE2e.head(task.projectId).pipe(Effect.result);
        if (head._tag === "Failure") {
          yield* finish(run.id, task.projectId, { status: "failed", error: `Main could not be read: ${head.failure}` });
          return;
        }
        const { sha, branch } = head.success;
        const green = yield* Store.mainGreen(task.projectId).pipe(withDb);
        if (run.trigger !== "manual" && green === sha) {
          yield* finish(run.id, task.projectId, { status: "skipped-unchanged", waitingFor: null, error: null });
          return;
        }
        const nowMs = deps.now();
        yield* Store.patchRun(run.id, { status: "running", startedAt: nowMs, waitingFor: null }).pipe(withDb);
        yield* Store.setLastRunAt(task.id, nowMs).pipe(withDb);
        yield* changed(task.projectId);
        // Owner 2026-12-16 (AFT-524): main's batch start and end are in the server log.
        yield* deps.log(`main batch: run ${run.id} starts at ${sha.slice(0, 10)} (project ${task.projectId}, ${run.trigger})`);
        // 2026-12-13: every whole-suite run on main closes the batch of merges before it. Review
        // 2026-12-14: once it passed or failed only. One that could not finish (or was cut by a
        // restart) leaves the batch open: an error keeps its start, marked, so it is retried after
        // the interval (never on every tick, as a suite that errors at once would be).
        const batchStart = yield* Store.mainBatch(task.projectId).pipe(withDb);
        let batchClosed = false;
        const closeBatch = Store.setMainBatch(task.projectId, sha, nowMs).pipe(
          withDb,
          Effect.tap(() => Effect.sync(() => (batchClosed = true))),
        );
        const batchErrored = Effect.suspend(() =>
          batchClosed || batchStart === null ? Effect.void : Store.setMainBatch(task.projectId, batchStart.sha, nowMs, true).pipe(withDb),
        );
        const onWaiting = (waiting: boolean) =>
          Store.patchRun(run.id, waiting ? { status: "waiting", waitingFor: "slot" } : { status: "running", waitingFor: null }).pipe(
            withDb,
            Effect.andThen(changed(task.projectId)),
          );
        const settle = (result: MainSuiteResult) =>
          Effect.gen(function* () {
            yield* deps.log(
              `main batch: run ${run.id} ${
                result.kind === "passed"
                  ? "passed"
                  : result.kind === "error"
                    ? `errored: ${result.message}`
                    : `failed: ${result.failures.length + result.failuresOmitted} failing`
              } at ${sha.slice(0, 10)}`,
            );
            const report = deps.board.reportMainQuarantine;
            if (result.kind !== "error" && result.signal !== undefined && report !== undefined) {
              yield* report({
                projectId: task.projectId,
                runId: run.id,
                signal: result.signal,
                agent: task.agent,
                model: task.model,
                permissionMode: task.permissionMode,
                accountId: account.success,
                createdByTask: { label: `scheduled task “${task.title}”`, runId: run.id },
              }).pipe(
                Effect.catchCause((cause) => deps.log(`nightly run ${run.id}: the quarantine was not updated: ${Cause.pretty(cause)}`)),
              );
            }
            if (result.kind === "passed") {
              yield* closeBatch;
              yield* Store.setMainGreen(task.projectId, sha).pipe(withDb);
              yield* finish(run.id, task.projectId, { status: "done", waitingFor: null, error: null });
              return;
            }
            if (result.kind === "error") {
              yield* batchErrored;
              yield* finish(run.id, task.projectId, { status: "failed", waitingFor: null, error: `The suite did not finish: ${result.message}` });
              return;
            }
            yield* closeBatch;
            const merges = green === null ? [] : yield* deps.mainE2e.merges(task.projectId, green, sha);
            const count = result.failures.length + result.failuresOmitted;
            // 2026-12-13: the batch is bisected over the merges since main was last green (oldest
            // first): the failing specs, and each probed merge's own affected tests, at its commit.
            // Review 2026-12-14: main already red at an earlier batch among them: only the specs new
            // since, over the merges after it (`bisectScope`).
            const failing = failingSpecs(result.failures);
            const previousRed = yield* Store.mainRed(task.projectId).pipe(withDb);
            yield* Store.setMainRed(task.projectId, sha, failing).pipe(withDb);
            const scope = bisectScope({ merges, green: green ?? sha, head: sha, specs: failing, previousRed, max: MERGES_MAX });
            const specs = scope.specs;
            let probes = 0;
            const probe = (merge: { readonly sha: string }) =>
              deps.mainE2e
                .probe({ projectId: task.projectId, runId: `${run.id}-bisect-${++probes}`, sha: merge.sha, specs })
                .pipe(Effect.map((r): ProbeResult => probeResultOf(r, specs)));
            const bisect: BisectResult =
              green === null
                ? { kind: "unknown", reason: "no green whole-suite run on main is recorded yet", probes: 0 }
                : specs.length === 0
                  ? { kind: "unknown", reason: "the failures name no spec", probes: 0 }
                  : // A cut list (more than MERGES_MAX merges since green): its oldest is not known green.
                    yield* bisectMerges(scope.merges, probe, { truncated: scope.truncated, start: scope.start });
            const card = yield* deps.board
              .reportMainRed({
                projectId: task.projectId,
                sha,
                branch,
                lastGreen: green,
                merges,
                failures: result.failures,
                failuresOmitted: result.failuresOmitted,
                reportPath: result.reportPath,
                bisect,
                at: new Date(deps.now()).toISOString(),
                agent: task.agent,
                model: task.model,
                permissionMode: task.permissionMode,
                accountId: account.success,
                createdByTask: { label: `scheduled task “${task.title}”`, runId: run.id },
              })
              .pipe(Effect.result);
            const red = `Main is red at ${sha.slice(0, 10)}: ${count} failing ${count === 1 ? "test" : "tests"}.`;
            if (card._tag === "Failure") {
              yield* finish(run.id, task.projectId, { status: "failed", waitingFor: null, error: `${red} The card could not be made: ${errorText(card.failure)}` });
            } else if (card.success === null) {
              yield* finish(run.id, task.projectId, { status: "failed", waitingFor: null, error: `${red} The board is full: no card was made.` });
            } else {
              yield* finish(run.id, task.projectId, { status: "failed", waitingFor: null, cardId: card.success.id, error: red });
            }
          });
        mainLive.add(run.id);
        const body = deps.mainE2e.runSuite({ projectId: task.projectId, runId: run.id, sha, onWaiting }).pipe(
          Effect.flatMap(settle),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : deps.log(`nightly run ${run.id} failed: ${Cause.pretty(cause)}`).pipe(
                  Effect.andThen(batchErrored.pipe(Effect.ignore)),
                  Effect.andThen(finish(run.id, task.projectId, { status: "failed", waitingFor: null, error: "The nightly run failed internally." })),
                ),
          ),
          Effect.ensuring(Effect.sync(() => mainLive.delete(run.id))),
        );
        const fiber = yield* Effect.forkDetach(body);
        mainFibers.add(fiber);
        fiber.addObserver(() => mainFibers.delete(fiber));
      });

    /**
     * Metrics 2: the daily report (`action: "board-report"`): built from the numbers, stored, then
     * delivered (the notification and the phone, coalesced). No account, slot or agent turn.
     */
    const startBoardReport = (run: Store.RunRow, task: Store.TaskRow) =>
      Effect.gen(function* () {
        const nowMs = deps.now();
        yield* Store.patchRun(run.id, { status: "running", startedAt: nowMs, waitingFor: null }).pipe(withDb);
        yield* Store.setLastRunAt(task.id, nowMs).pipe(withDb);
        const made = yield* deps.report.make({ projectId: task.projectId, runId: run.id, nowMs }).pipe(Effect.result);
        if (made._tag === "Failure") {
          yield* finish(run.id, task.projectId, { status: "failed", waitingFor: null, error: `The report could not be made: ${errorText(made.failure)}` });
          return;
        }
        yield* finish(run.id, task.projectId, { status: "done", waitingFor: null, error: null });
        yield* deps.report.deliver(made.success);
      });

    const wait = (run: Store.RunRow, projectId: string, waitingFor: "slot" | "rate-limit" | "account-login" | "hold") =>
      run.status === "waiting" && run.waitingFor === waitingFor
        ? Effect.void
        : Store.patchRun(run.id, { status: "waiting", waitingFor }).pipe(withDb, Effect.andThen(changed(projectId)));

    const startChat = (run: Store.RunRow, task: Store.TaskRow, projectName: string) =>
      Effect.gen(function* () {
        const account = yield* deps.resolveAccount(task.agent, task.accountId ?? undefined).pipe(Effect.result);
        if (account._tag === "Failure") {
          yield* finish(run.id, task.projectId, { status: "failed", error: `The task's account cannot run it: ${errorText(account.failure)}` });
          return;
        }
        const accountId = account.success;
        const block = deps.engine.accountBlockOf(accountId);
        if (block !== null) return yield* wait(run, task.projectId, block.kind === "login" ? "account-login" : "rate-limit");
        if (deps.engine.dispatchHeld()) return yield* wait(run, task.projectId, "hold");
        if (!(yield* deps.engine.acquireSlot(run.id))) return yield* wait(run, task.projectId, "slot");
        const nowMs = deps.now();
        let threadId = run.threadId;
        let text: string;
        if (threadId === null) {
          const title = `${task.title} · ${dateIn(nowMs, task.timezone)} ${timeIn(nowMs, task.timezone)}`.slice(0, SCHEDULE_TITLE_MAX);
          const thread = yield* deps.chat
            .createThread({
              projectId: task.projectId,
              agent: task.agent,
              model: task.model,
              permissionMode: task.permissionMode,
              title,
              accountId,
              scheduled: { taskId: task.id, maxTurns: task.maxTurns },
            })
            .pipe(Effect.result);
          if (thread._tag === "Failure") {
            yield* deps.engine.releaseSlot(run.id);
            yield* finish(run.id, task.projectId, { status: "failed", error: `The chat could not be opened: ${errorText(thread.failure)}` });
            return;
          }
          threadId = thread.success.id;
          text = renderPrompt(task.prompt, { nowMs, timezone: task.timezone, lastRunAt: task.lastRunAt, project: projectName });
          yield* Store.setLastRunAt(task.id, nowMs).pipe(withDb);
        } else {
          // Back from a rate limit: the same chat goes on.
          text = SCHEDULE_CONTINUE_TEXT;
        }
        yield* Store.patchRun(run.id, {
          status: "running",
          waitingFor: null,
          threadId,
          ...(run.startedAt === null ? { startedAt: nowMs } : {}),
        }).pipe(withDb);
        // Registered before the send: a turn that ends at once is still seen as this run's.
        const entry = { runId: run.id, turnId: null as string | null, accountId, projectId: task.projectId };
        live.set(threadId, entry);
        const sent = yield* deps.chat.send(threadId, text).pipe(Effect.result);
        if (sent._tag === "Failure") {
          live.delete(threadId);
          yield* deps.engine.releaseSlot(run.id);
          yield* finish(run.id, task.projectId, { status: "failed", error: `The message could not be sent: ${errorText(sent.failure)}` });
          return;
        }
        if (live.get(threadId) === entry) entry.turnId = sent.success.turnId;
        yield* changed(task.projectId);
      });

    /** Starts every claimed or waiting run that can start now. */
    const pump = Effect.gen(function* () {
      const pending = yield* Store.pendingRuns().pipe(withDb);
      for (const run of pending) {
        if (run.status === "running") continue;
        const task = yield* Store.getTask(run.taskId).pipe(withDb);
        if (task === null) continue;
        const project = yield* Projects.get(task.projectId).pipe(withDb);
        const name = project._tag === "Some" ? project.value.name : "";
        yield* (task.action === "follow-ups"
          ? startFollowUps(run, task)
          : task.action === "board-report"
            ? startBoardReport(run, task)
          : task.action === "main-e2e"
            ? startMainE2e(run, task)
            : task.target === "card"
            ? startCard(run, task, name)
            : startChat(run, task, name)
        ).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : deps.log(`scheduled run ${run.id} not started: ${Cause.pretty(cause)}`),
          ),
        );
      }
    });

    /** Metrics 2: every project with cards gets its daily report task, once (at boot, then hourly). */
    let reportSeededAt: number | null = null;
    const seedReports = Effect.gen(function* () {
      const nowMs = deps.now();
      if (reportSeededAt !== null && nowMs - reportSeededAt < REPORT_SEED_EVERY_MS) return;
      reportSeededAt = nowMs;
      const seeded = yield* seedBoardReportTasks(nowMs, localTimeZone()).pipe(
        withDb,
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : deps.log(`report tasks not seeded: ${Cause.pretty(cause)}`).pipe(Effect.as([] as ReadonlyArray<string>)),
        ),
      );
      for (const projectId of seeded) yield* changed(projectId);
      // Harness 2026-12-14: the nightly too (it also runs the main batch), once per project whose
      // suite may run outside the sandbox: none was ever added, so main's baseline stayed empty.
      const nightlies = yield* seedMainE2eTasks(nowMs, localTimeZone()).pipe(
        withDb,
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : deps.log(`nightly tasks not seeded: ${Cause.pretty(cause)}`).pipe(Effect.as([] as ReadonlyArray<string>)),
        ),
      );
      for (const projectId of nightlies) yield* changed(projectId);
    });

    /**
     * 2026-12-13 (main batch): each project with an enabled nightly (`main-e2e`) task runs the whole
     * suite on main once per batch of merges (`batchDue`): a run of that task, claimed here, when main
     * moved by a merge since its last whole-suite run and the interval passed or no test run waits.
     * With none recorded, main's last green sha (else its head) starts the first batch.
     */
    const batchTick = Effect.gen(function* () {
      const nowMs = deps.now();
      for (const task of yield* Store.enabledActionTasks("main-e2e").pipe(withDb)) {
        if (mainLive.size > 0) return;
        const head = yield* deps.mainE2e.head(task.projectId).pipe(Effect.result);
        if (head._tag === "Failure") continue;
        let last = yield* Store.mainBatch(task.projectId).pipe(withDb);
        if (last === null) {
          const green = yield* Store.mainGreen(task.projectId).pipe(withDb);
          last = { sha: green ?? head.success.sha, atMs: green === null ? nowMs : 0, errored: false };
          yield* Store.setMainBatch(task.projectId, last.sha, last.atMs).pipe(withDb);
        }
        if (last.sha === head.success.sha) continue;
        const merges = yield* deps.mainE2e.merges(task.projectId, last.sha, head.success.sha);
        // Harness 2026-12-14: while the queue is busy, at least every `mainBatchHours` (default 3).
        const hours = yield* readTestSettings(task.projectId).pipe(
          withDb,
          Effect.map((s) => s.mainBatchHours),
          Effect.orElseSucceed(() => MAIN_BATCH_HOURS_DEFAULT),
        );
        const due = batchDue({
          intervalMs: hours * 3_600_000,
          head: head.success.sha,
          lastSha: last.sha,
          lastAtMs: last.atMs,
          lastErrored: last.errored,
          merges: merges.length,
          nowMs,
          testRunsQueued: deps.engine.testRunsQueued(),
        });
        if (!due) continue;
        const claimed = yield* Store.claimManual(task, nowMs, "schedule").pipe(withDb);
        if (claimed.kind === "claimed") {
          yield* deps.log(`main batch: ${merges.length} merge(s) on main since ${last.sha.slice(0, 10)}, whole suite at ${head.success.sha.slice(0, 10)}`);
          yield* changed(task.projectId);
        }
      }
    });

    const tick: Effect.Effect<void> = lock
      .withPermits(1)(
        Effect.gen(function* () {
          yield* seedReports;
          const { projects } = yield* Store.claimDue(deps.now()).pipe(withDb);
          for (const projectId of projects) yield* changed(projectId);
          yield* batchTick.pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : deps.log(`main batch check failed: ${Cause.pretty(cause)}`),
            ),
          );
          yield* pump;
        }),
      )
      .pipe(Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : deps.log(`scheduler tick failed: ${Cause.pretty(cause)}`))));

    const onTurnEnded = (a: TurnEnded) =>
      Effect.gen(function* () {
        const entry = live.get(a.threadId);
        if (entry === undefined || (entry.turnId !== null && entry.turnId !== a.turnId)) return;
        live.delete(a.threadId);
        const run = yield* Store.getRun(entry.runId).pipe(withDb);
        yield* deps.engine.releaseSlot(entry.runId);
        if (run === null) return;
        const tokens = yield* Store.threadTokens(a.threadId).pipe(withDb);
        if (a.outcome === "completed") {
          yield* finish(run.id, entry.projectId, { status: "done", tokens, error: null });
        } else if (a.outcome === "interrupted") {
          yield* finish(run.id, entry.projectId, { status: "failed", tokens, error: STOPPED_COPY });
        } else {
          const cls = yield* deps.engine.classifyFailure(entry.accountId, a.message ?? null, a.reason ?? null);
          if (cls === "rate-limit" && run.retries < SCHEDULE_RATE_LIMIT_RESUMES) {
            yield* Store.patchRun(run.id, { status: "waiting", waitingFor: "rate-limit", retries: run.retries + 1, tokens }).pipe(withDb);
            yield* changed(entry.projectId);
          } else {
            yield* finish(run.id, entry.projectId, { status: "failed", tokens, error: a.message ?? "The run failed." });
          }
        }
        yield* pump;
      }).pipe(
        lock.withPermits(1),
        Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : deps.log(`scheduled turn end not recorded: ${Cause.pretty(cause)}`))),
      );

    /** After a restart: a chat run's turn was cut (failed); a claimed or waiting run starts on the next pass. */
    const recover = Effect.gen(function* () {
      const pending = yield* Store.pendingRuns().pipe(withDb);
      for (const run of pending) {
        if (run.status !== "running") continue;
        const task = yield* Store.getTask(run.taskId).pipe(withDb);
        if (task?.action === "main-e2e" || task?.action === "board-report") {
          // A report cut by the restart is not made again (the next day's covers its period).
          // The nightly's suite was cut (its tree is swept at boot): the next night runs it again.
          yield* Store.patchRun(run.id, { status: "failed", error: RESTART_COPY, endedAt: deps.now() }).pipe(withDb);
        } else if (task?.target === "card") {
          // Making the card is not a turn: try again (`startCard` finds a card it already made; the
          // follow-ups batch is one transaction, so it either made its card or nothing).
          yield* Store.patchRun(run.id, { status: "claimed" }).pipe(withDb);
        } else {
          yield* Store.patchRun(run.id, { status: "failed", error: RESTART_COPY, endedAt: deps.now() }).pipe(withDb);
        }
      }
    }).pipe(Effect.catchCause((cause) => deps.log(`scheduler recovery failed: ${Cause.pretty(cause)}`)));

    // ── The owner's operations ──────────────────────────────────────────────────────────────

    const save = (input: ScheduledTaskInput) =>
      Effect.gen(function* () {
        const previous = input.id === undefined ? null : yield* requireTask(input.id);
        const projectId = previous?.projectId ?? input.projectId;
        yield* requireProject(projectId);
        const invalid = (field: ScheduleInvalid["field"], message: string) => Effect.fail(new ScheduleInvalid({ field, message }));
        const title = input.title.replace(/\s+/g, " ").trim();
        if (title === "") return yield* invalid("title", "Give the task a title.");
        if (title.length > SCHEDULE_TITLE_MAX) return yield* invalid("title", `At most ${SCHEDULE_TITLE_MAX} characters.`);
        // 2026-12-10: the owner's nightly on main is made here (a new task only; an edit keeps its action).
        const action = previous === null ? (input.action ?? null) : previous.action;
        if (previous === null && action === "main-e2e" && (yield* Store.hasActionTask(projectId, "main-e2e").pipe(withDb))) {
          return yield* invalid("title", "This project has a nightly e2e task already.");
        }
        const prompt = (action === "main-e2e" && input.prompt.trim() === "" ? MAIN_E2E_TASK_PROMPT : input.prompt).trim();
        if (prompt === "") return yield* invalid("prompt", "Write what the agent should do.");
        if (prompt.length > SCHEDULE_PROMPT_MAX) return yield* invalid("prompt", `At most ${SCHEDULE_PROMPT_MAX} characters.`);
        if (!isTimeZone(input.timezone)) return yield* invalid("timezone", `Unknown time zone ${input.timezone}.`);
        const maxTurns = input.maxTurns ?? null;
        if (maxTurns !== null && (maxTurns < 1 || maxTurns > SCHEDULE_MAX_TURNS_MAX)) {
          return yield* invalid("maxTurns", `Max turns must be 1–${SCHEDULE_MAX_TURNS_MAX}.`);
        }
        const dailyCap = input.dailyCap ?? SCHEDULE_DAILY_CAP_DEFAULT;
        if (dailyCap < 1 || dailyCap > SCHEDULE_DAILY_CAP_MAX) return yield* invalid("dailyCap", `The daily cap must be 1–${SCHEDULE_DAILY_CAP_MAX}.`);
        const models = deps.chat.modelsOf(input.agent);
        if (models !== undefined && !models.includes(input.model)) return yield* Effect.fail(new NotFound({ what: "model", id: input.model }));
        const accountId = input.accountId ?? null;
        if (accountId !== null) {
          const ok = yield* deps.resolveAccount(input.agent, accountId).pipe(Effect.result);
          if (ok._tag === "Failure") return yield* invalid("account", "That account cannot run this agent.");
        }
        const nowMs = deps.now();
        let cron: string | null = null;
        let scheduleText: string | null = null;
        let runAt: number | null = null;
        if (input.trigger === "cron") {
          const parsed = parseSchedule(input.scheduleText ?? "");
          if (!parsed.ok) return yield* invalid("schedule", parsed.error);
          cron = parsed.cron;
          scheduleText = (input.scheduleText ?? "").trim();
        } else if (input.trigger === "once") {
          runAt = input.runAt ?? null;
          if (runAt === null) return yield* invalid("runAt", "Pick when it should run.");
          if (runAt < nowMs - 60_000 && runAt !== previous?.runAt) return yield* invalid("runAt", "That time has passed.");
        }
        const enabled = input.enabled ?? previous?.enabled ?? true;
        const slotFields = { trigger: input.trigger, cron, runAt, timezone: input.timezone };
        // A spent one-time task saved again with the same time stays spent.
        const nextRunAt = !enabled ? null : input.trigger === "once" && runAt !== null && runAt < nowMs - 60_000 ? null : firstSlotAfter(slotFields, nowMs);
        const id = yield* Store.saveTask(
          {
            ...(previous === null ? {} : { id: previous.id }),
            projectId,
            title,
            prompt,
            trigger: input.trigger,
            cron,
            scheduleText,
            runAt,
            timezone: input.timezone,
            // An action task (the weekly follow-ups batch, the nightly) keeps its action and makes To do cards.
            target: action !== null ? "card" : input.target,
            cardColumn: action !== null ? "todo" : (input.cardColumn ?? "todo"),
            action,
            agent: input.agent,
            model: input.model,
            accountId,
            permissionMode: input.permissionMode,
            maxTurns,
            dailyCap,
            enabled: enabled && (input.trigger !== "once" || nextRunAt !== null),
            nextRunAt,
          },
          nowMs,
        ).pipe(withDb);
        yield* changed(projectId);
        // A once-task due now, say: the tick looks at once.
        yield* Effect.forkDetach(tick);
        return yield* view((yield* requireTask(id)));
      });

    const setEnabled = (taskId: string, enabled: boolean) =>
      Effect.gen(function* () {
        const task = yield* requireTask(taskId);
        const nowMs = deps.now();
        // Turned on: from now (slots missed while off are not caught up).
        const next = enabled ? firstSlotAfter(task, task.trigger === "once" ? 0 : nowMs) : null;
        const spentOnce = task.trigger === "once" && (next === null || next < nowMs - 60_000);
        yield* Store.setEnabled(taskId, enabled && !spentOnce, spentOnce ? null : next, nowMs).pipe(withDb);
        yield* changed(task.projectId);
        return yield* view((yield* requireTask(taskId)));
      });

    const runNow = (taskId: string) =>
      Effect.gen(function* () {
        const task = yield* requireTask(taskId);
        const claim = yield* lock.withPermits(1)(Store.claimManual(task, deps.now()).pipe(withDb));
        if (claim.kind === "overlap") return yield* Effect.fail(new ScheduledRunRefused({ reason: "overlap", message: OVERLAP_COPY }));
        yield* changed(task.projectId);
        yield* lock.withPermits(1)(pump).pipe(Effect.catchCause((cause) => deps.log(`run now: ${Cause.pretty(cause)}`)));
        const run = yield* Store.getRun(claim.runId).pipe(withDb);
        if (run === null) return yield* Effect.die(new Error("manual run vanished"));
        return toRun(run);
      });

    const remove = (taskId: string) =>
      Effect.gen(function* () {
        const task = yield* requireTask(taskId);
        yield* lock.withPermits(1)(Store.deleteTask(taskId).pipe(withDb));
        yield* changed(task.projectId);
      });

    const runs = (taskId: string, limit: number) =>
      requireTask(taskId).pipe(
        Effect.andThen(Store.listRuns(taskId, limit > 0 ? limit : RUNS_DEFAULT).pipe(withDb)),
        Effect.map((rows) => rows.map(toRun)),
      );

    const watch = (projectId: string): Stream.Stream<ReadonlyArray<ScheduledTask>, NotFound> =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* requireProject(projectId);
          // Subscribed before the first read: a change during it is never lost.
          const sub = yield* PubSub.subscribe(signals);
          return Stream.concat(
            Stream.fromEffect(list(projectId)),
            Stream.fromSubscription(sub).pipe(
              Stream.filter((p) => p === projectId),
              Stream.mapEffect(() => list(projectId)),
            ),
          );
        }),
      );

    const start = Effect.gen(function* () {
      yield* recover;
      // Goals 4: open loose follow-up cards of a goal's cards move into that goal's follow-up child.
      // A failure is logged: the loose follow-ups stay in Backlog (the weekly batch may collect them).
      const migrated = yield* migrateGoalFollowUpsAtBoot().pipe(
        withDb,
        Effect.catchCause((cause) =>
          deps.log(`goal follow-ups not migrated: ${Cause.pretty(cause)}`).pipe(Effect.as([] as ReadonlyArray<string>)),
        ),
      );
      for (const projectId of migrated) yield* changed(projectId);
      // Follow-ups G: a project whose follow-up cards predate its weekly task gets one (once).
      const seeded = yield* seedFollowUpsTasksAtBoot(deps.now(), localTimeZone()).pipe(
        withDb,
        Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<string>)),
      );
      for (const projectId of seeded) yield* changed(projectId);
      // The nightly's suites stop with the scheduler (interrupting one kills its process tree).
      yield* Effect.addFinalizer(() => Effect.forEach([...mainFibers], (f) => Fiber.interrupt(f), { discard: true }));
      // Started at once, so the turn-end subscription exists before `start` returns: a turn that
      // ends right after (before this fiber would otherwise first run) is never missed.
      yield* deps.chat.turnEnds.pipe(Stream.runForEach(onTurnEnded), Effect.forkScoped({ startImmediately: true }));
      // A slot freed, an account unblocked (a board signal): the waiting runs look again.
      yield* deps.engine.changes.pipe(
        Stream.debounce(250),
        Stream.runForEach(() => lock.withPermits(1)(pump).pipe(Effect.catchCause(() => Effect.void))),
        Effect.forkScoped,
      );
      yield* tick.pipe(Effect.repeat(Schedule.spaced(deps.tickMs)), Effect.forkScoped);
    });

    return {
      list,
      watch,
      save,
      remove,
      setEnabled,
      runNow,
      runs: (taskId, limit) => runs(taskId, limit),
      tick,
      onPower: (event) => (event === "resume" ? tick : Effect.void),
      start,
    } satisfies SchedulerShape;
  });
