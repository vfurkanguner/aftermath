import type { AgentId, BotAsks, BotLook, EffortLevel, EventBody, EventSource } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import * as Arrivals from "../automations/arrivals.js";
import * as Tasks from "../scheduled/store.js";
import type { LogLine, StoredWish, Waiting } from "./store.js";

/*
 * Bots that go on in the cloud while their Mac is off: what the two machines tell each other. The Mac
 * leaves a `Bundle` (`cover-mac.ts`); its owner's cloud host works from it while the Mac is off, and
 * answers with a `Result` for each turn, and one when it lets them go (`cover-host.ts`). Both are
 * sealed (`envelope.ts`) and lie at the account's server until they are read.
 */

/** What the Mac keeps about it (a setting). */
export const COVER_KEY = "bot_cover";
export interface CoverKept {
  readonly macId: string;
  /** This Mac's own key for it, sealed. */
  readonly key: string;
  /** The hosts it met, by id: a key that changes is not trusted. */
  readonly hosts: Readonly<Record<string, string>>;
  /** The server has a cover of this Mac. */
  readonly on: boolean;
  /** The bots of the last bundle: until the host let them go they are held, whatever is chosen since. */
  readonly bots?: ReadonlyArray<string>;
}

export interface Repo {
  readonly rootCommits: ReadonlyArray<string>;
  readonly originUrl: string | null;
  readonly name: string;
}
export interface BundleStart {
  readonly id: string;
  readonly trigger: Tasks.TaskRow["trigger"];
  readonly cron: string | null;
  readonly scheduleText: string | null;
  readonly runAt: number | null;
  readonly timezone: string;
  readonly event: EventSource | null;
  readonly nextRunAt: number | null;
  /** What the Mac has seen already, newest first. */
  readonly known: ReadonlyArray<{ readonly dedupe: string; readonly number: number | null }>;
}
export interface BundleBot {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly look: BotLook;
  readonly job: string;
  readonly personality: string;
  readonly asks: BotAsks;
  readonly github: boolean;
  readonly timezone: string;
  readonly agent: AgentId;
  readonly model: string;
  readonly effort: EffortLevel | null;
  /** The account's name on the Mac; null: its default one. */
  readonly account: string | null;
  readonly repo: Repo;
  readonly memory: ReadonlyArray<{ readonly id: string; readonly text: string; readonly who: string; readonly at: number }>;
  readonly log: ReadonlyArray<LogLine>;
  readonly starts: ReadonlyArray<BundleStart>;
  readonly keys: ReadonlyArray<{ readonly id: string; readonly name: string; readonly host: string; readonly secret: string }>;
}
export interface Bundle {
  readonly v: 1;
  readonly bots: ReadonlyArray<BundleBot>;
}

export interface CameIn {
  /** `queued`: still to do; `seen`: looked at, it starts nothing; `done`. */
  readonly state: "seen" | "done" | "queued";
  readonly arrival: Arrivals.NewArrival;
}
/** What became of one of the Mac's starts on the host. */
export interface StartState {
  readonly bot: string;
  readonly id: string;
  /** The schedule this is about: one changed since is left alone. */
  readonly when: string;
  readonly nextRunAt: number | null;
  readonly cameIn: ReadonlyArray<CameIn>;
}
export interface Left extends Waiting {
  readonly bot: string;
  readonly at: number;
}
export interface TurnResult {
  readonly type: "turn";
  readonly bot: string;
  readonly turnId: string;
  readonly events: ReadonlyArray<{ readonly at: string; readonly body: EventBody }>;
  readonly log: LogLine | null;
  readonly memory: ReadonlyArray<{ readonly id: string; readonly text: string; readonly who: string; readonly at: number; readonly replaces: ReadonlyArray<string> }>;
  readonly wish: StoredWish | null;
  readonly waiting: ReadonlyArray<Left>;
  /** A thread it opened that is done: it moves to the Mac. */
  readonly work: ReadonlyArray<string>;
  readonly starts: ReadonlyArray<StartState>;
}
export interface StateResult {
  readonly type: "state";
  readonly starts: ReadonlyArray<StartState>;
  readonly waiting: ReadonlyArray<Left>;
  readonly work: ReadonlyArray<string>;
  /** By the Mac's bot: what keeps it from working there; null: nothing. */
  readonly needs: Readonly<Record<string, "agent" | "project" | "github" | null>>;
}
export type Result = TurnResult | StateResult;

export const bundleAbout = (macId: string, hostId: string): string => `bundle ${macId} ${hostId}`;
export const resultAbout = (macId: string, hostId: string): string => `result ${macId} ${hostId}`;

/** How many of what a start has seen go along: with the newest number, enough to know what is new. */
const KNOWN_MAX = 500;

export const whenOf = (t: Pick<Tasks.TaskRow, "cron" | "runAt" | "event" | "timezone">): string => JSON.stringify([t.cron, t.runAt, t.timezone, t.event === null ? null : { ...t.event, hookId: undefined }]);

/** When a run that has not begun was due; null: none waits. */
export const waitsSince = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql<{ readonly at: number | null }>`SELECT MIN(scheduled_for) AS at FROM scheduled_task_runs WHERE task_id = ${taskId} AND status IN ('claimed', 'waiting')`)[0]?.at ?? null;
  }).pipe(Effect.orDie);

/** What a start has seen; what is `0` old came with a bundle. */
export const knownOf = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly dedupe: string; readonly number: number | null }>`SELECT dedupe, number FROM automation_arrivals WHERE task_id = ${taskId} ORDER BY number IS NULL, number DESC, rowid DESC LIMIT ${KNOWN_MAX}`;
  }).pipe(Effect.orDie);

export const setKnown = (taskId: string, event: EventSource, known: BundleStart["known"]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.forEach(
        known,
        (k) =>
          Arrivals.keep(taskId, { dedupe: k.dedupe, kind: event.kind, who: "", title: "", body: "", place: "", at: 0, ...(k.number === null ? {} : { number: k.number }) }, "seen", false),
        { discard: true },
      ),
    );
  }).pipe(Effect.orDie);

type ArrivalRow = Omit<Arrivals.RunArrival, "number" | "url" | "reply"> & { readonly number: number | null; readonly url: string | null; readonly reply: string | null; readonly state: Arrivals.ArrivalState; readonly run: string | null };

/** What came in on the host itself. `last`: the bots stop here, so what has not begun is handed over. */
export const cameIn = (taskId: string, last: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<ArrivalRow>`SELECT a.id, a.task_id AS "taskId", a.dedupe, a.kind, a.who, a.title, a.body, a.place, a.number, a.url, a.reply, a.at, a.state, r.status AS run
      FROM automation_arrivals a LEFT JOIN scheduled_task_runs r ON r.id = a.run_id WHERE a.task_id = ${taskId} AND a.at > 0 ORDER BY a.at, a.rowid`;
    return rows.flatMap((r): CameIn[] => {
      const begun = r.state === "started" && r.run !== "claimed" && r.run !== "waiting";
      const state = r.state === "seen" || r.state === "declined" ? "seen" : begun ? "done" : "queued";
      if (state === "queued" && !last) return [];
      return [
        {
          state,
          arrival: {
            dedupe: r.dedupe,
            kind: r.kind,
            who: r.who,
            title: r.title,
            body: state === "queued" ? r.body : "",
            place: r.place,
            at: r.at,
            ...(r.number === null ? {} : { number: r.number }),
            ...(r.url === null ? {} : { url: r.url }),
            ...(r.reply === null ? {} : { reply: r.reply }),
          },
        },
      ];
    });
  }).pipe(Effect.orDie);

/** Runs of a start that have not begun: gone. The earliest time among them. */
export const dropRuns = (taskId: string, before: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const gone = yield* sql<{ readonly id: string; readonly at: number }>`SELECT id, scheduled_for AS at FROM scheduled_task_runs WHERE task_id = ${taskId} AND status IN ('claimed', 'waiting') AND scheduled_for < ${before}`;
    for (const { id } of gone) {
      yield* sql`UPDATE automation_arrivals SET state = 'queued', run_id = NULL WHERE run_id = ${id}`;
      yield* sql`DELETE FROM scheduled_task_runs WHERE id = ${id}`;
    }
    return gone.length === 0 ? null : Math.min(...gone.map((g) => g.at));
  }).pipe(Effect.orDie);

/** What was put aside (`Arrivals.hold`) starts it again. */
export const resume = (taskId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE automation_arrivals SET state = 'queued' WHERE task_id = ${taskId} AND state = 'waiting'`;
  }).pipe(Effect.orDie);

/** On the Mac: what the host did with a start holds here too, also for what waits to begin. `last`: the host's last word, which may say that a time is still to do. */
export const mergeStart = (s: StartState, nowMs: number, last = false) =>
  Effect.gen(function* () {
    const task = yield* Tasks.getTask(s.id);
    if (task === null || whenOf(task) !== s.when) return;
    const sql = yield* SqlClient.SqlClient;
    if (task.event === null) {
      const until = s.nextRunAt ?? Number.MAX_SAFE_INTEGER;
      yield* dropRuns(task.id, until);
      if (last && s.nextRunAt !== null && (task.nextRunAt === null || task.nextRunAt > s.nextRunAt)) return yield* Tasks.setEnabled(task.id, task.enabled || task.runAt !== null, s.nextRunAt, nowMs);
      if (task.nextRunAt !== null && task.nextRunAt < until) yield* Tasks.setEnabled(task.id, task.enabled && s.nextRunAt !== null, s.nextRunAt, nowMs);
      return;
    }
    const done = s.cameIn.filter((c) => c.state === "done");
    if (done.length > 0) yield* dropRuns(task.id, Number.MAX_SAFE_INTEGER);
    for (const c of s.cameIn) {
      const added = yield* Arrivals.keep(task.id, c.arrival, c.state === "queued" ? "queued" : "seen", false);
      if (!added && c.state === "done") yield* sql`UPDATE automation_arrivals SET state = 'seen' WHERE task_id = ${task.id} AND dedupe = ${c.arrival.dedupe} AND state IN ('queued', 'waiting')`;
    }
  }).pipe(Effect.orDie);
