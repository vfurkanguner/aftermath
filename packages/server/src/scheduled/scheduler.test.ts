import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOARD_REPORT_TASK_TITLE,
  type BoardReport,
  FOLLOW_UPS_TASK_TITLE,
  LOOP_AUTONOMOUS_PROMPT,
  LOOP_NEXT_TOOL,
  LOOP_STOP_TOOL,
  type TurnToolServer,
  MAIN_E2E_TASK_TITLE,
  SCHEDULE_CONTINUE_TEXT,
  type ScheduledTaskInput,
} from "@aftermath/contracts";
import { listReports, makeReport } from "../db/board-reports.js";
import { Effect, Option, PubSub, Stream } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { toThread } from "../chat/chat-service.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import * as Threads from "../db/threads.js";
import * as Cards from "../db/cards.js";
import { followUpsBatchWrite, followUpsWrite } from "../kanban/follow-ups.js";
import { MAIN_RED_PREFIX, mainRedWrite } from "../kanban/main-red.js";
import * as CardActivity from "../db/card-activity.js";
import type { MainSuiteResult } from "./main-e2e.js";
import { makeScheduler, type TurnEnded } from "./scheduler.js";
import * as Store from "./store.js";

/** Scheduled tasks §3: the scheduler on a real DB, with fake chat, board and engine seams. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const boot = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient | import("effect").Scope.Scope>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "scheduler-"));
  dirs.push(dir);
  return Effect.runPromise(body.pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie));
};

const TZ = "Europe/Istanbul";
/** Monday 2026-12-07 08:59 in Istanbul. */
const MONDAY_0859 = Date.parse("2026-12-07T05:59:00Z");
const MINUTE = 60_000;
const HOUR = 3_600_000;

const eventually = (check: () => Effect.Effect<boolean, unknown, SqlClient.SqlClient>, what: string) =>
  Effect.gen(function* () {
    for (let i = 0; i < 400; i++) {
      if (yield* check()) return;
      yield* Effect.sleep(5);
    }
    return yield* Effect.die(new Error(`timed out waiting for ${what}`));
  });

const rig = Effect.gen(function* () {
  const db = yield* Effect.context<SqlClient.SqlClient>();
  const project = yield* Projects.insertOrGet({ name: "proj", path: "/tmp/proj" });
  const clock = { now: MONDAY_0859 };
  const ends = yield* PubSub.unbounded<TurnEnded>();
  const sent: Array<{ threadId: string; text: string; turnId: string }> = [];
  const threads: Array<{ id: string; title: string; scheduled: { taskId: string; maxTurns: number | null } }> = [];
  const cards: Array<{ title: string; description: string; label: string; column: string }> = [];
  const slots = { used: 0, max: 2, held: new Set<string>() };
  const blocks = new Map<string, { kind: "login" } | { kind: "rate-limit"; untilMs: number }>();
  const main = {
    sha: "a".repeat(40),
    results: [] as MainSuiteResult[],
    suites: [] as Array<{ sha: string; runId: string }>,
    merges: [] as ReadonlyArray<{ sha: string; subject: string }>,
    mergeAsks: [] as Array<{ from: string; to: string }>,
    slotBusy: false,
    waited: [] as string[],
    /** 2026-12-13 (main batch): the bisection's probes, and which merge commits are red. */
    probes: [] as Array<{ sha: string; specs: ReadonlyArray<string> }>,
    red: new Set<string>(),
    /** Review 2026-12-14: which specs fail at which commit (set: used instead of `red`). */
    redFor: null as null | ((sha: string, spec: string) => boolean),
    queued: 0,
  };
  /** Metrics 2: the reports handed to the notifications. */
  const delivered: BoardReport[] = [];
  /** AFT-586: loops: chats with a turn running, the lines posted in chats, the owner's notices. */
  const busy = new Set<string>();
  const lines: Array<{ threadId: string; text: string }> = [];
  const notices: Array<{ threadId: string; text: string }> = [];
  let n = 0;
  const scheduler = yield* makeScheduler({
    db,
    now: () => clock.now,
    tickMs: 3_600_000,
    chat: {
      modelsOf: () => ["default"],
      createThread: (p) =>
        Effect.gen(function* () {
          n += 1;
          // A real thread row, so the unattended flag can be read back.
          const row = yield* Threads.insert({
            id: `thread-${n}`,
            projectId: p.projectId,
            title: p.title,
            agent: p.agent,
            model: p.model,
            permissionMode: p.permissionMode,
            accountId: p.accountId,
            scheduled: p.scheduled,
          }).pipe(Effect.provideContext(db));
          threads.push({ id: row.id, title: p.title, scheduled: p.scheduled });
          return { id: row.id };
        }),
      send: (threadId, text) =>
        Effect.sync(() => {
          n += 1;
          const turnId = `turn-${n}`;
          sent.push({ threadId, text, turnId });
          return { turnId };
        }),
      turnEnds: Stream.fromPubSub(ends),
    },
    board: {
      createCard: (p) =>
        Effect.sync(() => {
          cards.push({ title: p.title, description: p.description, label: p.createdByTask.label, column: p.column });
          return { id: `card-${cards.length}` };
        }),
      // The real weekly batch on the test DB (2026-12-08).
      batchFollowUps: (p) => followUpsBatchWrite(p).pipe(Effect.provideContext(db)),
      // The real "main is red" card write on the test DB (2026-12-10).
      reportMainRed: (p) => mainRedWrite(p).pipe(Effect.provideContext(db)),
    },
    // 2026-12-10: a fake main and a fake suite (no git, no processes).
    mainE2e: {
      head: () => Effect.sync(() => ({ sha: main.sha, branch: "main" })),
      merges: (_projectId, from, to) =>
        Effect.sync(() => {
          main.mergeAsks.push({ from, to });
          return main.merges;
        }),
      runSuite: (p) =>
        Effect.gen(function* () {
          main.suites.push({ sha: p.sha, runId: p.runId });
          if (main.slotBusy) {
            yield* p.onWaiting(true);
            main.waited.push(p.runId);
            while (main.slotBusy) yield* Effect.sleep(5);
            yield* p.onWaiting(false);
          }
          return main.results.shift() ?? { kind: "passed" };
        }),
      probe: (p) =>
        Effect.sync((): MainSuiteResult => {
          main.probes.push({ sha: p.sha, specs: p.specs });
          // Red: the asked specs fail there (a probe is red only for the batch's own failing specs).
          const failing = main.redFor === null ? (main.red.has(p.sha) ? p.specs : []) : p.specs.filter((s) => main.redFor!(p.sha, s));
          return failing.length > 0
            ? { kind: "failed", failures: failing.map((s) => ({ name: `${s} › fails`, message: "boom" })), failuresOmitted: 0, reportPath: null }
            : { kind: "passed" };
        }),
    },
    // Metrics 2: the real report on the test DB (nothing stuck), delivered into `delivered`.
    report: {
      make: (p) => makeReport({ ...p, stuck: [] }).pipe(Effect.provideContext(db)),
      deliver: (report) => Effect.sync(() => void delivered.push(report)),
    },
    engine: {
      acquireSlot: (key) =>
        Effect.sync(() => {
          if (slots.held.has(key)) return true;
          if (slots.used >= slots.max) return false;
          slots.used += 1;
          slots.held.add(key);
          return true;
        }),
      releaseSlot: (key) =>
        Effect.sync(() => {
          if (slots.held.delete(key)) slots.used -= 1;
        }),
      dispatchHeld: () => false,
      testRunsQueued: () => main.queued,
      accountBlockOf: (id) => blocks.get(id) ?? null,
      classifyFailure: (_a, text) => Effect.succeed(text?.includes("rate") === true ? "rate-limit" : "permanent"),
      changes: Stream.never,
    },
    resolveAccount: (_agent, accountId) => Effect.succeed(accountId ?? "acc-default"),
    log: () => Effect.void,
    loop: {
      send: (threadId, text) =>
        busy.has(threadId)
          ? Effect.fail({ _tag: "ThreadBusy" })
          : Effect.sync(() => {
              n += 1;
              const turnId = `turn-${n}`;
              sent.push({ threadId, text, turnId });
              return { turnId };
            }),
      busy: (threadId) => busy.has(threadId),
      chatLine: (threadId, text) => Effect.sync(() => void lines.push({ threadId, text })),
      notify: (threadId, text) => Effect.sync(() => void notices.push({ threadId, text })),
    },
  });
  const end = (e: Omit<TurnEnded, "type">) => {
    const ended: TurnEnded = { type: "turn-ended", ...e };
    return PubSub.publish(ends, ended);
  };
  const input = (over: Partial<ScheduledTaskInput> = {}): ScheduledTaskInput => ({
    projectId: project.id,
    title: "Daily report",
    prompt: "Summarise {{project}} on {{date}}",
    trigger: "cron",
    scheduleText: "every weekday at 9:00",
    timezone: TZ,
    target: "chat",
    agent: "claude",
    model: "default",
    permissionMode: "auto",
    ...over,
  });
  const runsOf = (taskId: string) => Store.listRuns(taskId, 100);
  /** AFT-586: the owner's own chat a loop runs in (a real row). */
  const ownerChat = (id = "chat-1") =>
    Threads.insert({ id, projectId: project.id, title: "My chat", agent: "claude", model: "default", permissionMode: "auto", accountId: "acc-1" }).pipe(
      Effect.provideContext(db),
      Effect.as(id),
    );
  return { scheduler, clock, sent, threads, cards, slots, blocks, end, input, runsOf, project, main, delivered, busy, lines, notices, ownerChat };
});

test("saves plain words with the next 3 runs, and refuses words it cannot read", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const task = yield* r.scheduler.save(r.input());
      expect(task.words).toBe("Weekdays at 09:00");
      expect(task.cron).toBe("0 9 * * 1-5");
      expect(task.nextRuns.map((ms) => new Date(ms).toISOString())).toEqual([
        "2026-12-07T06:00:00.000Z",
        "2026-12-08T06:00:00.000Z",
        "2026-12-09T06:00:00.000Z",
      ]);
      const bad = yield* r.scheduler.save(r.input({ scheduleText: "whenever" })).pipe(Effect.flip);
      expect(bad).toMatchObject({ _tag: "ScheduleInvalid", field: "schedule" });
    }),
  );
});

test("a due slot runs once in an unattended chat; a second tick claims nothing more", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const task = yield* r.scheduler.save(r.input());
      yield* r.scheduler.tick;
      expect(r.sent).toEqual([]);
      r.clock.now += MINUTE;
      yield* r.scheduler.tick;
      yield* r.scheduler.tick;
      expect(r.threads).toHaveLength(1);
      expect(r.sent).toHaveLength(1);
      expect(r.sent[0]?.text).toBe("Summarise proj on 2026-12-07");
      expect(r.threads[0]?.scheduled).toEqual({ taskId: task.id, maxTurns: null });
      const thread = yield* Threads.get(r.threads[0]?.id ?? "");
      expect(thread._tag === "Some" && thread.value.unattended).toBe(true);
      expect(thread._tag === "Some" && thread.value.scheduledTask).toEqual({ id: task.id, title: "Daily report" });
      const runs = yield* r.runsOf(task.id);
      expect(runs.map((x) => [x.trigger, x.status])).toEqual([["schedule", "running"]]);
      expect(r.slots.used).toBe(1);
    }),
  );
});

test("the turn's end finishes the run and frees its slot", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      yield* r.scheduler.start;
      const task = yield* r.scheduler.save(r.input());
      r.clock.now += MINUTE;
      yield* r.scheduler.tick;
      const turn = r.sent[0];
      if (turn === undefined) throw new Error("no send");
      yield* r.end({ threadId: turn.threadId, turnId: turn.turnId, outcome: "completed" });
      yield* eventually(() => r.runsOf(task.id).pipe(Effect.map((runs) => runs[0]?.status === "done")), "done");
      expect(r.slots.used).toBe(0);
      const view = (yield* r.scheduler.list(r.project.id))[0];
      expect(view?.lastRun?.status).toBe("done");
      expect(view?.activeRun).toBeNull();
    }),
  );
});

test("a slot while the previous run still goes is skipped (overlap)", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const task = yield* r.scheduler.save(r.input({ scheduleText: "every hour" }));
      r.clock.now += MINUTE; // 09:00
      yield* r.scheduler.tick;
      r.clock.now += HOUR; // 10:00, the first still running
      yield* r.scheduler.tick;
      const runs = yield* r.runsOf(task.id);
      expect(runs.map((x) => x.status)).toEqual(["skipped-overlap", "running"]);
      const refused = yield* r.scheduler.runNow(task.id).pipe(Effect.flip);
      expect(refused).toMatchObject({ _tag: "ScheduledRunRefused", reason: "overlap" });
    }),
  );
});

test("after 30 h asleep: older slots are missed and the newest runs once as a catch-up", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const task = yield* r.scheduler.save(r.input({ scheduleText: "every day at 9:00" }));
      r.clock.now = Date.parse("2026-12-08T12:00:00Z"); // Tuesday 15:00: Monday's and Tuesday's 09:00 passed
      yield* r.scheduler.tick;
      const runs = yield* r.runsOf(task.id);
      expect(runs.map((x) => [new Date(x.scheduledFor).toISOString(), x.trigger, x.status])).toEqual([
        ["2026-12-08T06:00:00.000Z", "catch-up", "running"],
        ["2026-12-07T06:00:00.000Z", "schedule", "missed"],
      ]);
      expect(r.sent).toHaveLength(1);
      // The next slot is Wednesday's, not another catch-up.
      const view = (yield* r.scheduler.list(r.project.id))[0];
      expect(new Date(view?.nextRunAt ?? 0).toISOString()).toBe("2026-12-09T06:00:00.000Z");
    }),
  );
});

test("a slot older than 12 h is only recorded as missed", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const task = yield* r.scheduler.save(r.input({ scheduleText: "every day at 9:00" }));
      r.clock.now = MONDAY_0859 + 14 * HOUR; // 23:00, 14 h late
      yield* r.scheduler.tick;
      expect((yield* r.runsOf(task.id)).map((x) => x.status)).toEqual(["missed"]);
      expect(r.sent).toEqual([]);
    }),
  );
});

test("no free slot: the run waits, then starts once one frees", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      r.slots.max = 0;
      const task = yield* r.scheduler.save(r.input());
      r.clock.now += MINUTE;
      yield* r.scheduler.tick;
      let runs = yield* r.runsOf(task.id);
      expect([runs[0]?.status, runs[0]?.waitingFor]).toEqual(["waiting", "slot"]);
      r.slots.max = 1;
      yield* r.scheduler.tick;
      runs = yield* r.runsOf(task.id);
      expect([runs[0]?.status, runs[0]?.waitingFor]).toEqual(["running", null]);
    }),
  );
});

test("a rate limit: the run waits for the account, then continues in the same chat", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      yield* r.scheduler.start;
      const task = yield* r.scheduler.save(r.input());
      r.clock.now += MINUTE;
      yield* r.scheduler.tick;
      const first = r.sent[0];
      if (first === undefined) throw new Error("no send");
      r.blocks.set("acc-default", { kind: "rate-limit", untilMs: r.clock.now + HOUR });
      yield* r.end({ threadId: first.threadId, turnId: first.turnId, outcome: "failed", message: "rate limited" });
      yield* eventually(() => r.runsOf(task.id).pipe(Effect.map((runs) => runs[0]?.waitingFor === "rate-limit")), "waiting");
      expect(r.slots.used).toBe(0);
      r.blocks.clear();
      yield* r.scheduler.tick;
      expect(r.sent.map((s) => [s.threadId, s.text])).toEqual([
        [first.threadId, "Summarise proj on 2026-12-07"],
        [first.threadId, SCHEDULE_CONTINUE_TEXT],
      ]);
      expect((yield* r.runsOf(task.id))[0]?.retries).toBe(1);
    }),
  );
});

test("a card target makes one To do card labelled by the task", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const task = yield* r.scheduler.save(r.input({ target: "card", trigger: "manual" }));
      expect(task.nextRunAt).toBeNull();
      const run = yield* r.scheduler.runNow(task.id);
      expect(run).toMatchObject({ trigger: "manual", status: "done", cardId: "card-1" });
      expect(r.cards).toEqual([
        { title: "Daily report (2026-12-07)", description: "Summarise proj on 2026-12-07", label: "scheduled task “Daily report”", column: "todo" },
      ]);
    }),
  );
});

test("the daily cap skips scheduled slots past it", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      yield* r.scheduler.start;
      const task = yield* r.scheduler.save(r.input({ scheduleText: "every hour", dailyCap: 1 }));
      r.clock.now += MINUTE;
      yield* r.scheduler.tick;
      const first = r.sent[0];
      if (first === undefined) throw new Error("no send");
      yield* r.end({ threadId: first.threadId, turnId: first.turnId, outcome: "completed" });
      yield* eventually(() => r.runsOf(task.id).pipe(Effect.map((runs) => runs[0]?.status === "done")), "done");
      r.clock.now += HOUR;
      yield* r.scheduler.tick;
      expect((yield* r.runsOf(task.id)).map((x) => x.status)).toEqual(["skipped-cap", "done"]);
    }),
  );
});

test("a one-time task runs once and turns itself off", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const task = yield* r.scheduler.save(r.input({ trigger: "once", runAt: MONDAY_0859 + 30 * MINUTE }));
      expect(task.words).toBe("Once on 2026-12-07 at 09:29");
      r.clock.now += 31 * MINUTE;
      yield* r.scheduler.tick;
      yield* r.scheduler.tick;
      expect(r.sent).toHaveLength(1);
      const view = (yield* r.scheduler.list(r.project.id))[0];
      expect([view?.enabled, view?.nextRunAt]).toEqual([false, null]);
    }),
  );
});

test("a restart: a running chat run is failed, a claimed one starts", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const task = yield* r.scheduler.save(r.input({ scheduleText: "every hour" }));
      r.clock.now += MINUTE;
      yield* r.scheduler.tick;
      // A second scheduler on the same DB is the restarted server.
      const again = yield* rig;
      yield* again.scheduler.start;
      const runs = yield* r.runsOf(task.id);
      expect([runs[0]?.status, runs[0]?.error]).toEqual(["failed", "Aftermath restarted during the run."]);
    }),
  );
});

test("the owner writing in the chat makes it attended", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const task = yield* r.scheduler.save(r.input({ maxTurns: 7 }));
      r.clock.now += MINUTE;
      yield* r.scheduler.tick;
      const id = r.threads[0]?.id ?? "";
      expect(yield* Threads.unattendedOf(id)).toEqual({ unattended: true, maxTurns: 7 });
      expect(yield* Threads.clearUnattended(id)).toBe(true);
      expect(yield* Threads.unattendedOf(id)).toEqual({ unattended: false, maxTurns: null });
      expect(yield* Threads.clearUnattended(id)).toBe(false);
      expect(task.maxTurns).toBe(7);
      // The renderer's view carries the task link (glyph, chip) and the flag only while set.
      const row = yield* Threads.get(id);
      if (row._tag !== "Some") throw new Error("no thread");
      const viewed = toThread(row.value, "idle", false);
      expect(viewed.scheduledTask).toEqual({ id: task.id, title: "Daily report" });
      expect(viewed.unattended).toBeUndefined();
      const unattendedView = toThread({ ...row.value, unattended: true }, "idle", false);
      expect(unattendedView.unattended).toBe(true);
    }),
  );
});

// 2026-12-08: the weekly follow-ups batch is a seeded, owner-editable task whose run is a harness
// action: no chat, no slot, no agent turn.
test("the seeded weekly follow-ups task collects the open follow-up cards on Monday 09:00, no agent turn", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const card = Option.getOrThrow(
        yield* Cards.insert({
          id: "card-a",
          projectId: r.project.id,
          // Done: its follow-up's source has landed, so the batch collects it.
          column: "done",
          rank: "a0",
          title: "Agent import",
          description: "",
          agent: "claude",
          model: "default",
          permissionMode: "auto",
          accountId: "acc-default",
        }).pipe(Effect.option),
      );
      const followUp = yield* followUpsWrite(card, [{ severity: "nit", text: "NIT-ONE" }], { nowMs: r.clock.now, timezone: TZ });
      const [task] = yield* r.scheduler.list(r.project.id);
      expect(task).toMatchObject({ title: FOLLOW_UPS_TASK_TITLE, action: "follow-ups", words: "Mondays at 09:00", enabled: true });
      expect(new Date(task!.nextRunAt!).toISOString()).toBe("2026-12-07T06:00:00.000Z");

      // The owner edits the schedule in the panel: the action stays.
      const edited = yield* r.scheduler.save(
        r.input({ id: task!.id, title: task!.title, prompt: task!.prompt, scheduleText: "every monday at 9:00", target: "chat" }),
      );
      expect(edited).toMatchObject({ action: "follow-ups", target: "card", cardColumn: "todo" });

      r.clock.now += MINUTE;
      yield* r.scheduler.tick;
      expect(r.sent).toEqual([]);
      expect(r.threads).toEqual([]);
      expect(r.slots.used).toBe(0);
      const [run] = yield* r.runsOf(task!.id);
      expect(run?.status).toBe("done");
      const batch = Option.getOrThrow(yield* Cards.get(run!.cardId!));
      expect(batch).toMatchObject({ title: "Follow-ups week 2026-12-07", column: "todo", kind: "follow-up-batch" });
      expect(Option.getOrThrow(yield* Cards.get(followUp!)).attention).toBe("cancelled");

      // Run now with nothing to collect: done, no card.
      const manual = yield* r.scheduler.runNow(task!.id);
      expect(manual).toMatchObject({ status: "done", cardId: null });
    }),
  );
});

// 2026-12-10: the nightly on main (`action: "main-e2e"`): the whole suite at main's head, no agent
// turn. A fake main and a fake suite on the fake clock: green → no card; red → one card; red again
// → the same card updated; main unchanged since its last green run → skipped.
test("the nightly e2e on main: green records main, red opens one card and updates it, unchanged main is skipped", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const A = "a".repeat(40);
      const B = "b".repeat(40);
      const C = "c".repeat(40);
      const task = yield* r.scheduler.save(
        r.input({ title: "Nightly e2e on main", prompt: "", scheduleText: "every day at 03:00", target: "chat", action: "main-e2e" }),
      );
      expect(task).toMatchObject({ action: "main-e2e", target: "card", cardColumn: "todo", words: "Every day at 03:00" });
      // One per project.
      const again = yield* r.scheduler.save(r.input({ title: "Another", action: "main-e2e" })).pipe(Effect.flip);
      expect(again).toMatchObject({ _tag: "ScheduleInvalid", field: "title" });

      const redCards = () =>
        Cards.listByProject(r.project.id).pipe(Effect.map((cs) => cs.filter((c) => c.title.startsWith(MAIN_RED_PREFIX))));
      /** The night `day` (December) at 03:00 Istanbul, 10 s in; returns that night's run once it has ended. */
      const night = (day: number) =>
        Effect.gen(function* () {
          r.clock.now = Date.parse(`2026-12-${String(day).padStart(2, "0")}T00:00:10Z`);
          yield* r.scheduler.tick;
          yield* eventually(
            () => r.runsOf(task.id).pipe(Effect.map((runs) => runs[0] !== undefined && runs[0].endedAt !== null && runs[0].scheduledFor <= r.clock.now)),
            `the run of night ${day}`,
          );
          return (yield* r.runsOf(task.id))[0]!;
        });

      // Night 1 (Tue 8th): main at A, green. No card, no agent turn; A is main's last green.
      r.main.sha = A;
      const n1 = yield* night(8);
      expect(n1).toMatchObject({ status: "done", cardId: null, error: null });
      expect(r.main.suites).toEqual([{ sha: A, runId: n1.id }]);
      expect(yield* Store.mainGreen(r.project.id)).toBe(A);
      expect(yield* redCards()).toEqual([]);
      expect(r.sent).toEqual([]);
      expect(r.threads).toEqual([]);
      expect(r.slots.used).toBe(0);

      // Night 2: main has not moved since its green run: skipped, no suite.
      const n2 = yield* night(9);
      expect(n2.status).toBe("skipped-unchanged");
      expect(r.main.suites).toHaveLength(1);

      // Night 3: main moved to B and is red. One To do card, waiting in Needs you, with the
      // failures, main's sha, the report and the merges since A.
      r.main.sha = B;
      r.main.merges = [{ sha: "d".repeat(40), subject: "Merge aftermath/badges: Badges" }];
      r.main.results.push({
        kind: "failed",
        failures: [
          { name: "e2e/badges.spec.ts › board › badge shows", message: "Error: expect(locator).toBeVisible()\n  at …" },
          { name: "e2e/mcp-apps.spec.ts › opens an app", message: "Timeout 30000ms exceeded." },
        ],
        failuresOmitted: 0,
        reportPath: "/data/test-reports/main-nightly-x/report.html",
      });
      const n3 = yield* night(10);
      // Asked by the batch check (2026-12-13) and by the red night's settle: always A..B.
      expect(r.main.mergeAsks.length).toBeGreaterThan(0);
      expect(r.main.mergeAsks.every((a) => a.from === A && a.to === B)).toBe(true);
      // One merge since A: probed to confirm the failure there. It passes there in this fake (a
      // flake, or a commit after it), so no merge is blamed (review 2026-12-13).
      expect(r.main.probes.map((p) => p.sha)).toEqual(["d".repeat(40)]);
      const [card] = yield* redCards();
      expect(card).toMatchObject({
        column: "todo",
        title: "main is red: e2e/badges.spec.ts, e2e/mcp-apps.spec.ts",
        // Harness 2026-12-14: no attention, so the dispatcher pulls it at once.
        attention: null,
        priority: "urgent",
        createdByTaskRun: n3.id,
      });
      expect(card!.description).toContain(B);
      expect(card!.description).toContain("e2e/badges.spec.ts › board › badge shows · Error: expect(locator).toBeVisible()");
      expect(card!.description).toContain("file:///data/test-reports/main-nightly-x/report.html");
      expect(card!.description).toContain(`- ${"d".repeat(10)} Merge aftermath/badges: Badges`);
      expect(card!.description).toContain("Bisection: the merge that broke main is not known (the failing tests pass at the newest merge");
      expect(card!.description).not.toContain("Bisected:");
      expect(n3).toMatchObject({ status: "failed", cardId: card!.id });
      expect(yield* Store.mainGreen(r.project.id)).toBe(A);

      // Night 4: main at C, still red (another spec): the same card, updated; never a second one.
      r.main.sha = C;
      r.main.results.push({
        kind: "failed",
        failures: [{ name: "e2e/usage.spec.ts › scans usage", message: "boom" }],
        failuresOmitted: 2,
        reportPath: null,
      });
      const n4 = yield* night(11);
      const after = yield* redCards();
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject({ id: card!.id, title: "main is red: e2e/usage.spec.ts", attention: null });
      expect(after[0]!.description).toContain(C);
      expect(after[0]!.description).toContain("and 2 more");
      expect(n4.cardId).toBe(card!.id);
      const lines = (yield* CardActivity.list(card!.id, 20)).map((l) => l.text);
      expect(lines.filter((l) => l.startsWith("Main is red at"))).toEqual([
        `Main is red at ${B.slice(0, 10)}: 2 tests fail in the nightly e2e run`,
        `Main is red at ${C.slice(0, 10)}: 3 tests fail in the nightly e2e run`,
      ]);

      // Night 5: C is green again: recorded, no new card. Night 6: unchanged, skipped.
      const n5 = yield* night(12);
      expect(n5.status).toBe("done");
      expect(yield* Store.mainGreen(r.project.id)).toBe(C);
      const n6 = yield* night(13);
      expect(n6.status).toBe("skipped-unchanged");
      expect(r.main.suites).toHaveLength(4);
      expect(yield* redCards()).toHaveLength(1);

      // Run now always runs, main unchanged or not.
      yield* r.scheduler.runNow(task.id);
      yield* eventually(() => Effect.succeed(r.main.suites.length === 5), "the manual run's suite");
      expect(r.sent).toEqual([]);
    }),
  );
});

test("the nightly waits for a test slot like any run, and a suite that cannot finish records no green", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const task = yield* r.scheduler.save(r.input({ title: "Nightly", prompt: "", scheduleText: "every day at 03:00", action: "main-e2e" }));
      r.main.slotBusy = true;
      r.main.results.push({ kind: "error", message: "The test run timed out after 2 h." });
      r.clock.now = Date.parse("2026-12-08T00:00:10Z");
      yield* r.scheduler.tick;
      yield* eventually(
        () => r.runsOf(task.id).pipe(Effect.map((runs) => runs[0]?.status === "waiting" && runs[0].waitingFor === "slot")),
        "the run waiting for a slot",
      );
      // Its run still goes: the next slot would be skipped as an overlap, not run twice.
      yield* r.scheduler.tick;
      expect(r.main.suites).toHaveLength(1);
      r.main.slotBusy = false;
      yield* eventually(() => r.runsOf(task.id).pipe(Effect.map((runs) => runs[0]?.status === "failed")), "the run's end");
      const [run] = yield* r.runsOf(task.id);
      expect(run?.error).toBe("The suite did not finish: The test run timed out after 2 h.");
      expect(run?.cardId).toBeNull();
      expect(yield* Store.mainGreen(r.project.id)).toBeNull();
      expect(r.main.waited).toEqual([run!.id]);
    }),
  );
});

// 2026-12-13 (main batch): the whole suite runs on main once per batch of merges, at most every
// 60 min or sooner when no test run waits; a red batch is bisected over its merges and the "main is
// red" card names the merge that broke it and its card (linked by an activity line), nothing reverted.
test("main batch: due after merges (interval or idle), bisected when red, the culprit merge and card named", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const A = "a".repeat(40);
      const HEAD = "e".repeat(40);
      const M1 = "1".repeat(40);
      const M2 = "2".repeat(40);
      const M3 = HEAD;
      // Monday 09:30 Istanbul: before the nightly's next 03:00 slot. Set before the task is saved:
      // the scheduler's own first tick (forked at start) may run at any point after the save, and
      // must see this clock and main's green, not the rig's defaults.
      r.clock.now = Date.parse("2026-12-07T06:30:00Z");
      yield* Store.setMainGreen(r.project.id, A);
      r.main.sha = A;
      const task = yield* r.scheduler.save(r.input({ title: "Nightly", prompt: "", scheduleText: "every day at 03:00", action: "main-e2e" }));
      // The first look records the batch's start (main's last green); main has not moved: nothing.
      yield* r.scheduler.tick;
      expect(yield* Store.mainBatch(r.project.id)).toEqual({ sha: A, atMs: 0, errored: false });
      expect(yield* r.runsOf(task.id)).toEqual([]);
      // A whole-suite run 10 min ago, then three merges; card test runs are queued: not yet.
      yield* Store.setMainBatch(r.project.id, A, r.clock.now - 10 * MINUTE);
      r.main.sha = HEAD;
      r.main.merges = [
        { sha: M3, subject: "Merge aftermath/c: C" },
        { sha: M2, subject: "Merge aftermath/b: Badges" },
        { sha: M1, subject: "Merge aftermath/a: A" },
      ];
      r.main.queued = 2;
      yield* r.scheduler.tick;
      expect(yield* r.runsOf(task.id)).toEqual([]);
      // Nothing queued any more: the batch runs now (no need to wait for the 60 min).
      r.main.queued = 0;
      yield* Cards.insert({
        id: "card-b",
        projectId: r.project.id,
        column: "done",
        rank: "a0",
        title: "Badges",
        description: "",
        agent: "claude",
        model: "default",
        permissionMode: "auto",
        accountId: "acc-default",
      });
      yield* Cards.setMerge("card-b", { state: "merged", reason: null, mergedSha: M2 });
      r.main.red = new Set([M2, M3]);
      r.main.results.push({
        kind: "failed",
        failures: [{ name: "badges.spec.ts › board › badge shows", message: "Error: expect(locator).toBeVisible()" }],
        failuresOmitted: 0,
        reportPath: null,
      });
      yield* r.scheduler.tick;
      yield* eventually(() => r.runsOf(task.id).pipe(Effect.map((runs) => runs[0]?.status === "failed")), "the batch's end");
      const [run] = yield* r.runsOf(task.id);
      expect(run?.trigger).toBe("schedule");
      expect(r.main.suites).toEqual([{ sha: HEAD, runId: run!.id }]);
      expect((yield* Store.mainBatch(r.project.id))?.sha).toBe(HEAD);
      // The newest merge confirmed red first, then bisected with the failing spec: M1 green, M2 red → M2.
      expect(r.main.probes).toEqual([
        { sha: M3, specs: ["badges.spec.ts"] },
        { sha: M1, specs: ["badges.spec.ts"] },
        { sha: M2, specs: ["badges.spec.ts"] },
      ]);
      const red = Option.getOrThrow(yield* Cards.get(run!.cardId!));
      expect(red.title).toBe("main is red: badges.spec.ts");
      expect(red.description).toContain(`Bisected: the merge that broke main is ${M2.slice(0, 10)} Merge aftermath/b: Badges (card “Badges”, card-b). Nothing was reverted.`);
      const lines = (yield* CardActivity.list("card-b", 20)).map((l) => l.text);
      expect(lines).toContain(
        `Main's whole-suite batch bisected a failure on main to this card's merge (${M2.slice(0, 10)}): see the "main is red" card.`,
      );
      // Nothing reverted: main is where it was, and its last green stays A.
      expect(r.main.sha).toBe(HEAD);
      expect(yield* Store.mainGreen(r.project.id)).toBe(A);
      // Main unchanged since the batch: no second run.
      yield* r.scheduler.tick;
      expect(yield* r.runsOf(task.id)).toHaveLength(1);
    }),
  );
});

// Review 2026-12-14: the batch was recorded when its run started, so one that could not finish
// still closed it: its merges got no whole-suite run until another merge or the 03:00 nightly.
test("main batch: a batch that could not finish stays open and is retried after the interval", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const A = "a".repeat(40);
      const B = "b".repeat(40);
      r.clock.now = Date.parse("2026-12-07T06:30:00Z");
      const task = yield* r.scheduler.save(r.input({ title: "Nightly", prompt: "", scheduleText: "every day at 03:00", action: "main-e2e" }));
      yield* Store.setMainBatch(r.project.id, A, r.clock.now - 10 * MINUTE);
      r.main.sha = B;
      r.main.merges = [{ sha: B, subject: "Merge aftermath/x: X" }];
      r.main.queued = 0;
      r.main.results.push({ kind: "error", message: "The worktree of main could not be made: boom" });
      yield* r.scheduler.tick;
      yield* eventually(() => r.runsOf(task.id).pipe(Effect.map((runs) => runs[0]?.status === "failed")), "the batch's end");
      const startedAt = r.clock.now;
      expect(yield* Store.mainBatch(r.project.id)).toEqual({ sha: A, atMs: startedAt, errored: true });
      // Idle queue: not again at once (a suite that errors at once would run on every tick).
      r.clock.now += 10 * MINUTE;
      yield* r.scheduler.tick;
      expect(yield* r.runsOf(task.id)).toHaveLength(1);
      // The interval (3 h) passed: the same batch runs again, and closes once it ends.
      r.clock.now = startedAt + 180 * MINUTE;
      yield* r.scheduler.tick;
      yield* eventually(() => r.runsOf(task.id).pipe(Effect.map((runs) => runs.length === 2 && runs[0]?.status === "done")), "the retry's end");
      expect(r.main.suites.map((x) => x.sha)).toEqual([B, B]);
      expect(yield* Store.mainBatch(r.project.id)).toEqual({ sha: B, atMs: r.clock.now, errored: false });
    }),
  );
});

// Review 2026-12-14: main stayed red (badges, broken at M1) when M5 broke usage: the second batch's
// probes counted a commit red when either failed, so M1 was named again and M5 never.
test("main batch: a second breakage while main stays red is bisected to the new merge", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const A = "a".repeat(40);
      const M1 = "1".repeat(40);
      const M2 = "2".repeat(40);
      const M4 = "4".repeat(40);
      const M5 = "5".repeat(40);
      r.clock.now = Date.parse("2026-12-07T06:30:00Z");
      yield* Store.setMainGreen(r.project.id, A);
      // The previous batch ran at M2 and was red for badges.
      yield* Store.setMainBatch(r.project.id, M2, r.clock.now - 10 * MINUTE);
      yield* Store.setMainRed(r.project.id, M2, ["badges.spec.ts"]);
      const task = yield* r.scheduler.save(r.input({ title: "Nightly", prompt: "", scheduleText: "every day at 03:00", action: "main-e2e" }));
      r.main.sha = M5;
      r.main.merges = [
        { sha: M5, subject: "Merge aftermath/e: Usage" },
        { sha: M4, subject: "Merge aftermath/d: D" },
        { sha: M2, subject: "Merge aftermath/b: B" },
        { sha: M1, subject: "Merge aftermath/a: Badges" },
      ];
      r.main.queued = 0;
      const order = [M1, M2, M4, M5];
      r.main.redFor = (sha, spec) =>
        spec === "badges.spec.ts" ? order.indexOf(sha) >= 0 : spec === "usage.spec.ts" ? sha === M5 : false;
      r.main.results.push({
        kind: "failed",
        failures: [
          { name: "badges.spec.ts › badge shows", message: "x" },
          { name: "usage.spec.ts › usage shows", message: "y" },
        ],
        failuresOmitted: 0,
        reportPath: null,
      });
      yield* r.scheduler.tick;
      yield* eventually(() => r.runsOf(task.id).pipe(Effect.map((runs) => runs[0]?.status === "failed")), "the batch's end");
      expect(r.main.probes).toEqual([
        { sha: M5, specs: ["usage.spec.ts"] },
        { sha: M4, specs: ["usage.spec.ts"] },
      ]);
      const [run] = yield* r.runsOf(task.id);
      const red = Option.getOrThrow(yield* Cards.get(run!.cardId!));
      expect(red.description).toContain(`Bisected: the merge that broke main is ${M5.slice(0, 10)} Merge aftermath/e: Usage`);
      expect(yield* Store.mainRed(r.project.id)).toEqual({ sha: M5, specs: ["badges.spec.ts", "usage.spec.ts"] });
    }),
  );
});

test("main batch: a green batch feeds main's baseline (its last green); while tests are queued, at least every mainBatchHours (default 3)", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const A = "a".repeat(40);
      const B = "b".repeat(40);
      const task = yield* r.scheduler.save(r.input({ title: "Nightly", prompt: "", scheduleText: "every day at 03:00", action: "main-e2e" }));
      // Monday 09:30 Istanbul: before the nightly's next 03:00 slot.
      r.clock.now = Date.parse("2026-12-07T06:30:00Z");
      yield* Store.setMainBatch(r.project.id, A, r.clock.now - 30 * MINUTE);
      r.main.sha = B;
      r.main.merges = [{ sha: B, subject: "Merge aftermath/x: X" }];
      r.main.queued = 3;
      yield* r.scheduler.tick;
      expect(yield* r.runsOf(task.id)).toEqual([]);
      // Harness 2026-12-14: 2 h after the last whole-suite run, the queue still busy: not yet (3 h).
      r.clock.now += 90 * MINUTE;
      yield* r.scheduler.tick;
      expect(yield* r.runsOf(task.id)).toEqual([]);
      // The project's own setting (2 h): due, queued runs or not.
      yield* Settings.set(`board.mainBatchHours.${r.project.id}`, "2");
      yield* r.scheduler.tick;
      yield* eventually(() => r.runsOf(task.id).pipe(Effect.map((runs) => runs[0]?.status === "done")), "the batch's end");
      expect(yield* Store.mainGreen(r.project.id)).toBe(B);
      expect(r.main.probes).toEqual([]);
    }),
  );
});

// Harness 2026-12-14: main's baseline stayed empty because no nightly task was ever added (the
// owner's to add), so neither the nightly nor the main batch ran. It is seeded once per project with
// cards whose suite may run outside the sandbox; deleted, it is never seeded again.
test("the nightly e2e task is seeded once for a project whose suite runs outside the sandbox; deleted, it stays deleted", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      yield* Cards.insert({
        id: "card-n",
        projectId: r.project.id,
        column: "todo",
        rank: "a0",
        title: "Test me",
        description: "",
        agent: "claude",
        model: "default",
        permissionMode: "auto",
        accountId: "acc-default",
      });
      const nightlies = () =>
        r.scheduler.list(r.project.id).pipe(Effect.map((tasks) => tasks.filter((t) => t.action === "main-e2e")));
      // The suite is sandboxed (the nightly would refuse to run): none.
      r.clock.now += HOUR;
      yield* r.scheduler.tick;
      expect(yield* nightlies()).toEqual([]);
      // "Run the test suite outside the sandbox" on: seeded at the next hourly pass, on.
      yield* Settings.set(`board.suiteUnsandboxed.${r.project.id}`, "1");
      r.clock.now += HOUR;
      yield* r.scheduler.tick;
      const [task] = yield* nightlies();
      expect(task).toMatchObject({ title: MAIN_E2E_TASK_TITLE, words: "Every day at 03:00", enabled: true });
      // Deleted: never seeded again.
      yield* r.scheduler.remove(task!.id);
      r.clock.now += 2 * HOUR;
      yield* r.scheduler.tick;
      expect(yield* nightlies()).toEqual([]);
    }),
  );
});

// Metrics 2: the daily report (`action: "board-report"`), seeded once per project with cards at
// the first tick; its run builds the report from the numbers (no agent turn, no slot), stores it
// and delivers it once. Turned off, it does not run; deleted, it is never seeded again.
test("the seeded daily board report: made at its slot with no agent turn, stored, delivered once; off and deleted stay so", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      // No card yet: nothing is seeded.
      yield* r.scheduler.tick;
      expect(yield* r.scheduler.list(r.project.id)).toEqual([]);
      yield* Cards.insert({
        id: "card-r",
        projectId: r.project.id,
        column: "todo",
        rank: "a0",
        title: "Report me",
        description: "",
        agent: "claude",
        model: "default",
        permissionMode: "auto",
        accountId: "acc-default",
      });
      // Seeding is hourly after the boot's: an hour later the project gets its task.
      r.clock.now += HOUR;
      yield* r.scheduler.tick;
      const tasks = yield* r.scheduler.list(r.project.id);
      const task = tasks.find((t) => t.action === "board-report");
      expect(task).toMatchObject({ title: BOARD_REPORT_TASK_TITLE, words: "Every day at 09:00", enabled: true, target: "card" });

      // At its slot: done, no chat, no slot, no card; one report stored and delivered.
      r.clock.now = task!.nextRunAt! + MINUTE;
      yield* r.scheduler.tick;
      expect(r.sent).toEqual([]);
      expect(r.threads).toEqual([]);
      expect(r.cards).toEqual([]);
      expect(r.slots.used).toBe(0);
      const [run] = yield* r.runsOf(task!.id);
      expect(run).toMatchObject({ status: "done", error: null, cardId: null });
      const reports = yield* listReports(r.project.id);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ projectId: r.project.id, headline: "0 merged, 0 stuck" });
      expect(r.delivered.map((x) => x.id)).toEqual([reports[0]!.id]);
      // The next report starts where this one ended.
      r.clock.now += MINUTE;
      const second = yield* r.scheduler.runNow(task!.id);
      expect(second.status).toBe("done");
      const [newest] = yield* listReports(r.project.id);
      expect(newest!.since).toBe(reports[0]!.at);

      // Off: its next slot does not run.
      yield* r.scheduler.setEnabled(task!.id, false);
      r.clock.now += 24 * HOUR;
      yield* r.scheduler.tick;
      expect(yield* listReports(r.project.id)).toHaveLength(2);

      // Deleted: never seeded again.
      yield* r.scheduler.remove(task!.id);
      r.clock.now += 2 * HOUR;
      yield* r.scheduler.tick;
      expect((yield* r.scheduler.list(r.project.id)).filter((t) => t.action === "board-report")).toEqual([]);
    }),
  );
});

// ── AFT-586: /loop ────────────────────────────────────────────────────────────────────────────

const callTool = (servers: ReadonlyArray<TurnToolServer>, name: string, input: Record<string, unknown>) => {
  const tool = servers.flatMap((s) => s.tools).find((t) => t.name === name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return tool.call(input);
};

test("loop: a cron loop runs at once, then each slot in the same chat, and across a restart catches up once", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      const chat = yield* r.ownerChat();
      // The first server's life (its scope closes: the restart below is the only scheduler left).
      const loop = yield* Effect.scoped(
        Effect.gen(function* () {
      yield* r.scheduler.start;
      const loop = yield* r.scheduler.createLoop(chat, "/loop 10m check the board", TZ);
      expect(loop.loop).toMatchObject({ threadId: chat, mode: "interval", runs: 1, endedReason: null });
      expect(loop.loop?.expiresAt).toBe(MONDAY_0859 + 30 * 86_400_000);
      expect(loop.cron).toBe("*/10 * * * *");
      // Claude Code's /loop runs at once.
      expect(r.sent).toEqual([{ threadId: chat, text: "check the board", turnId: expect.any(String) }]);
      expect(r.threads).toEqual([]);
      expect(r.lines[0]?.text).toMatch(/^Loop started: every 10 minutes/);
      yield* r.end({ threadId: chat, turnId: r.sent[0]!.turnId, outcome: "completed" });
      yield* eventually(() => r.runsOf(loop.id).pipe(Effect.map((runs) => runs[0]?.status === "done")), "first run done");
      // 09:00: the next slot, in the same chat.
      r.clock.now += MINUTE;
      yield* r.scheduler.tick;
      expect(r.sent.map((x) => x.threadId)).toEqual([chat, chat]);
      return loop;
        }),
      );
      // The server restarts at 09:25 while that run goes: it is failed; 09:10 is missed, 09:20 runs once.
      const again = yield* rig;
      again.clock.now = MONDAY_0859 + 26 * MINUTE;
      yield* again.scheduler.start;
      yield* again.scheduler.tick;
      yield* eventually(() => Effect.succeed(again.sent.length === 1), "the catch-up run");
      expect(again.sent[0]).toMatchObject({ threadId: chat, text: "check the board" });
      const runs = yield* r.runsOf(loop.id);
      expect(runs.map((x) => [x.trigger, x.status])).toEqual([
        ["catch-up", "running"],
        ["schedule", "missed"],
        ["schedule", "failed"],
        ["schedule", "done"],
      ]);
    }),
  );
});

test("loop: a firing waits for the chat's running turn (the next slot meanwhile is an overlap), then runs", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      yield* r.scheduler.start;
      const chat = yield* r.ownerChat();
      r.busy.add(chat);
      const loop = yield* r.scheduler.createLoop(chat, "/loop every 5 minutes say hi", TZ);
      expect(r.sent).toEqual([]);
      let runs = yield* r.runsOf(loop.id);
      expect(runs.map((x) => [x.status, x.waitingFor])).toEqual([["waiting", "turn"]]);
      r.clock.now += MINUTE;
      yield* r.scheduler.tick;
      runs = yield* r.runsOf(loop.id);
      expect(runs.map((x) => x.status)).toEqual(["skipped-overlap", "waiting"]);
      // The owner's turn ends: the waiting run starts in that chat.
      r.busy.delete(chat);
      yield* r.end({ threadId: chat, turnId: "owner-turn", outcome: "completed" });
      yield* eventually(() => Effect.succeed(r.sent.length === 1), "the waiting run");
      expect(r.sent[0]).toMatchObject({ threadId: chat, text: "say hi" });
    }),
  );
});

test("loop: self-paced, the agent sets the next run (no change), the default applies without one, and it stops itself", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      yield* r.scheduler.start;
      const chat = yield* r.ownerChat();
      const loop = yield* r.scheduler.createLoop(chat, "/loop check the deploy", TZ);
      expect(loop.loop?.mode).toBe("self-paced");
      expect(loop.words).toBe("Self-paced loop");
      expect(r.scheduler.loopPrompt(chat)).toMatch(/board_loop_next/);
      expect(r.scheduler.loopTools("other-chat")).toEqual([]);
      // Run 1: the agent asks for 5 minutes, nothing changed.
      const said = yield* callTool(r.scheduler.loopTools(chat), LOOP_NEXT_TOOL, { delaySeconds: 300, reason: "deploy still running", noChange: "true" });
      expect(said).toEqual({ text: "The next run is in 5 min.", isError: false });
      yield* r.end({ threadId: chat, turnId: r.sent[0]!.turnId, outcome: "completed" });
      yield* eventually(() => r.runsOf(loop.id).pipe(Effect.map((runs) => runs[0]?.status === "done")), "run 1 done");
      expect((yield* r.runsOf(loop.id))[0]?.noChange).toBe(1);
      expect(r.lines.at(-1)?.text).toBe("Loop · no change · next run in 5 min: deploy still running");
      let view = (yield* r.scheduler.list(r.project.id)).find((t) => t.id === loop.id);
      expect(view?.nextRunAt).toBe(MONDAY_0859 + 5 * MINUTE);
      expect(view?.loop?.reason).toBe("deploy still running");
      // Run 2 at +5 min: the agent names no time: the default 20 minutes.
      r.clock.now += 5 * MINUTE;
      yield* r.scheduler.tick;
      expect(r.sent).toHaveLength(2);
      expect(r.sent[1]).toMatchObject({ threadId: chat, text: "check the deploy" });
      yield* r.end({ threadId: chat, turnId: r.sent[1]!.turnId, outcome: "completed" });
      yield* eventually(() => r.runsOf(loop.id).pipe(Effect.map((runs) => runs[0]?.status === "done")), "run 2 done");
      view = (yield* r.scheduler.list(r.project.id)).find((t) => t.id === loop.id);
      expect(view?.nextRunAt).toBe(r.clock.now + 20 * MINUTE);
      // Run 3: the agent stops the loop.
      r.clock.now += 20 * MINUTE;
      yield* r.scheduler.tick;
      expect(r.sent).toHaveLength(3);
      const stopped = yield* callTool(r.scheduler.loopTools(chat), LOOP_STOP_TOOL, { reason: "deployed" });
      expect(stopped.isError).toBe(false);
      yield* r.end({ threadId: chat, turnId: r.sent[2]!.turnId, outcome: "completed" });
      yield* eventually(() => r.runsOf(loop.id).pipe(Effect.map((runs) => runs[0]?.status === "done")), "run 3 done");
      view = (yield* r.scheduler.list(r.project.id)).find((t) => t.id === loop.id);
      expect([view?.enabled, view?.nextRunAt, view?.loop?.endedReason]).toEqual([false, null, "by the agent: deployed"]);
      expect(r.notices).toEqual([{ threadId: chat, text: "Loop stopped: by the agent: deployed" }]);
      expect(r.lines.at(-1)?.text).toBe("Loop stopped: by the agent: deployed");
      // It never runs again, and Resume cannot turn it back on.
      r.clock.now += 2 * HOUR;
      yield* r.scheduler.tick;
      expect(r.sent).toHaveLength(3);
      expect((yield* r.scheduler.setEnabled(loop.id, true)).enabled).toBe(false);
    }),
  );
});

test("loop: bare /loop keeps at the chat's task; a failed run posts a line and one notice", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      yield* r.scheduler.start;
      const chat = yield* r.ownerChat();
      const loop = yield* r.scheduler.createLoop(chat, "/loop", TZ);
      expect(loop.title).toBe("Loop: this thread's task");
      expect(r.sent[0]?.text).toBe(LOOP_AUTONOMOUS_PROMPT);
      yield* r.end({ threadId: chat, turnId: r.sent[0]!.turnId, outcome: "failed", message: "the agent crashed" });
      yield* eventually(() => r.runsOf(loop.id).pipe(Effect.map((runs) => runs[0]?.status === "failed")), "failed");
      expect(r.notices).toEqual([{ threadId: chat, text: "Loop run failed: the agent crashed" }]);
      expect(r.lines.some((l) => l.text === "Loop run failed: the agent crashed")).toBe(true);
      // A self-paced loop goes on after the default wait.
      const view = (yield* r.scheduler.list(r.project.id)).find((t) => t.id === loop.id);
      expect(view?.enabled).toBe(true);
      expect(view?.nextRunAt).toBe(r.clock.now + 20 * MINUTE);
      const bad = yield* r.scheduler.createLoop(chat, "/loop 5m", TZ).pipe(Effect.flip);
      expect(bad).toMatchObject({ _tag: "ScheduleInvalid", field: "prompt" });
    }),
  );
});

test("loop: it ends itself after 30 days; a deleted chat ends it", async () => {
  await boot(
    Effect.gen(function* () {
      const r = yield* rig;
      yield* r.scheduler.start;
      const chat = yield* r.ownerChat();
      const loop = yield* r.scheduler.createLoop(chat, "/loop 1h check", TZ);
      yield* r.end({ threadId: chat, turnId: r.sent[0]!.turnId, outcome: "completed" });
      yield* eventually(() => r.runsOf(loop.id).pipe(Effect.map((runs) => runs[0]?.status === "done")), "done");
      r.clock.now += 30 * 86_400_000 + MINUTE;
      yield* r.scheduler.tick;
      expect(r.sent).toHaveLength(1);
      const view = (yield* r.scheduler.list(r.project.id)).find((t) => t.id === loop.id);
      expect([view?.enabled, view?.loop?.endedReason]).toEqual([false, "It expired 30 days after it was started."]);
      expect(r.lines.at(-1)?.text).toBe("Loop stopped: It expired 30 days after it was started.");
      // A second loop whose chat goes away.
      const other = yield* r.ownerChat("chat-2");
      r.busy.add(other);
      const gone = yield* r.scheduler.createLoop(other, "/loop 1m ping", TZ);
      yield* Threads.remove(other);
      r.busy.delete(other);
      r.clock.now += MINUTE;
      yield* r.scheduler.tick;
      const after = (yield* r.scheduler.list(r.project.id)).find((t) => t.id === gone.id);
      expect([after?.enabled, after?.loop?.endedReason]).toEqual([false, "Its thread was deleted or archived."]);
      expect(r.sent).toHaveLength(1);
    }),
  );
});
