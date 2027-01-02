import {
  type ArrivalsState,
  callFields,
  type EventProblem,
  type EventSource,
  type EventSources,
  EventsUnavailable,
  NotFound,
  PULL_REQUEST_TRIES,
} from "@aftermath/contracts";
import { Cause, Context, Effect, Option, PubSub, Schedule, Scope, Semaphore, Stream } from "effect";
import type { SqlClient } from "effect/sql";
import type { AuthServiceShape } from "../auth/auth-service.js";
import * as Events from "../db/events.js";
import * as Projects from "../db/projects.js";
import * as Bots from "../bots/store.js";
import type { Answer } from "../bots/issues.js";
import * as Settings from "../db/settings.js";
import * as Arrivals from "./arrivals.js";
import { type Found, type Gh, gh as ownGh, readerOf, wasDraft } from "./github.js";

/*
 * Automations that start when something happens. This listens: GitHub once a minute, the account
 * server's hooks (webhooks and Slack, which wait there while this Mac sleeps) every 15 seconds. What
 * comes in waits for the owner, or is queued for the scheduler, which runs it as any other run.
 */

export const GITHUB_EVERY_MS = 60_000;
export const HOOKS_EVERY_MS = 15_000;
/** Nothing was looked at for this long: what came meanwhile came while this Mac slept, and waits. */
export const ASLEEP_MS = 10 * 60_000;
/** The clocks here and there may differ by this much. */
const CLOCKS_MS = 5 * 60_000;
const TITLE_MAX = 160;
const BODY_MAX = 20_000;
const HOOKS_MAX = 100;
/** Hooks to end at the account's server once it answers. */
const ENDED_KEY = "automationEndedHooks";
const MS = 1000;

export interface AutomationsDeps {
  readonly db: Context.Context<SqlClient.SqlClient>;
  readonly now: () => number;
  readonly everyMs?: number | undefined;
  readonly request: AuthServiceShape["hookRequest"];
  /** A cloud host: the calls it does not take now stay for the Mac. */
  readonly onHost?: boolean;
  readonly gh?: Gh;
  /** The scheduler looks at what is queued. */
  readonly run: Effect.Effect<void>;
  /** A project's automations changed. */
  readonly changed: (projectId: string) => Effect.Effect<void>;
  readonly log: (line: string) => Effect.Effect<void>;
}

/** What the scheduler asks when an automation is saved, turned on, deleted, or its run ends. */
export interface AutomationHooks {
  /** What is stored for it (a Slack channel gets its hook), or why it cannot be. */
  readonly prepare: (next: EventSource, previous: EventSource | null) => Effect.Effect<EventSource, string>;
  readonly ended: (event: EventSource) => Effect.Effect<void>;
  readonly turnedOn: (event: EventSource) => Effect.Effect<void>;
  readonly turnedOff: (taskId: string) => Effect.Effect<void>;
  readonly runStarted: (runId: string, threadId: string) => Effect.Effect<void>;
  readonly runDone: (runId: string, threadId: string, turnId: string) => Effect.Effect<void>;
}

export interface AutomationsShape extends AutomationHooks {
  readonly watch: Stream.Stream<ArrivalsState>;
  readonly answer: (ids: ReadonlyArray<string>, start: boolean) => Effect.Effect<void>;
  readonly sources: (projectId: string) => Effect.Effect<EventSources, NotFound>;
  readonly connectSlack: Effect.Effect<{ readonly url: string }, EventsUnavailable>;
  readonly makeWebhook: Effect.Effect<{ readonly hookId: string; readonly url: string; readonly secret: string }, EventsUnavailable>;
  readonly newSecret: (hookId: string) => Effect.Effect<{ readonly secret: string }, EventsUnavailable>;
  readonly dropWebhook: (hookId: string) => Effect.Effect<void>;
  readonly readCall: (hookId: string) => Effect.Effect<{ readonly body: string; readonly at: number } | null, EventsUnavailable>;
  /** A bot's answer to the Slack message that started it, by the message's key. */
  readonly answerSlack: (botId: string, from: string, text: string) => Effect.Effect<Answer<null>>;
  /** One look at everything that is due. */
  readonly look: Effect.Effect<void>;
  readonly start: Effect.Effect<void, never, Scope.Scope>;
}
export class Automations extends Context.Service<Automations, AutomationsShape>()("aftermath/Automations") {}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const firstLine = (s: string): string => (s.split("\n").find((l) => l.trim() !== "") ?? "").replace(/\s+/g, " ").trim().slice(0, TITLE_MAX);
const hookOf = (e: EventSource): string | undefined => (e.kind === "slack" || e.kind === "webhook" ? e.hookId : undefined);

interface Call {
  readonly id: number;
  /** What it is there, however often it was sent (a Slack message's own id). */
  readonly key?: string;
  readonly hook: string;
  readonly body: string;
  readonly at: number;
}
const callsOf = (v: unknown): ReadonlyArray<Call> =>
  Array.isArray(v) ? (v as Partial<Call>[]).filter((c): c is Call => typeof c?.id === "number" && typeof c.hook === "string" && typeof c.body === "string" && typeof c.at === "number") : [];
const idsOf = (v: unknown): ReadonlySet<string> => new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export const makeAutomations = (deps: AutomationsDeps): Effect.Effect<AutomationsShape> =>
  Effect.gen(function* () {
    const withDb = Effect.provideContext(deps.db);
    const gh = deps.gh ?? ownGh;
    const signals = yield* PubSub.unbounded<void>();
    const told = PubSub.publish(signals, undefined).pipe(Effect.asVoid);
    const one = Semaphore.makeUnsafe(1);
    /** Calls kept here that the account's server is still to forget. */
    let done: number[] = [];
    let githubAt = Number.NEGATIVE_INFINITY;
    /** Who the owner is, at each place their repositories live. */
    const owner = new Map<string, string>();
    /** The pull requests each automation's last look listed. */
    const listed = new Map<string, ReadonlySet<number>>();

    const problem = (task: Arrivals.EventTask, next: EventProblem | null) =>
      task.problem === next ? Effect.void : Arrivals.setProblem(task.id, next).pipe(withDb, Effect.andThen(deps.changed(task.projectId)));

    /** `mine`: the owner's own, never asked about. */
    const take = (task: Arrivals.EventTask, a: Arrivals.NewArrival, mine: boolean, late: boolean) => {
      const asks = task.botId === null && (late || ("askFirst" in task.event && task.event.askFirst && !mine));
      return Arrivals.keep(task.id, { ...a, title: firstLine(a.title) || "Untitled", body: a.body.slice(0, BODY_MAX) }, asks ? "waiting" : "queued", late).pipe(withDb);
    };

    const lookAtGithub = (task: Arrivals.EventTask, source: Extract<EventSource, { kind: "issue" | "pull-request" }>) =>
      Effect.gen(function* () {
        const project = yield* Projects.get(task.projectId).pipe(withDb);
        if (Option.isNone(project)) return false;
        const reader = yield* readerOf(gh, project.value.path);
        const looked = yield* reader.look(source);
        if (!looked.ok) {
          if (looked.problem !== null) yield* problem(task, looked.problem);
          return false;
        }
        yield* problem(task, null);
        const nowMs = deps.now();
        const first = task.seenAt === null;
        const late = !first && nowMs - (task.seenAt ?? 0) > ASLEEP_MS;
        const known = new Set((yield* Arrivals.keysOf(task.id).pipe(withDb)).map((k) => k.dedupe));
        const newest = yield* Arrivals.newestNumber(task.id).pipe(withDb);
        // An old one can come into the list when a newer one closes. It is news only when it was a draft, when
        // it changed since the last look (it got the label), or when it was in that look's list too (a check failed).
        const before = listed.get(task.id);
        const listedMax = before === undefined ? 0 : Math.max(0, ...before);
        if (looked.listed !== undefined) listed.set(task.id, new Set(looked.listed));
        const old = (f: Found): boolean => {
          const n = f.arrival.number ?? 0;
          if (source.kind === "pull-request" && source.when !== "opened") return before !== undefined && n <= listedMax && !before.has(n);
          if (n > newest || wasDraft(known, n)) return false;
          return source.kind === "pull-request" || source.label === null || (f.changedAt ?? 0) < (task.seenAt ?? 0) - CLOCKS_MS;
        };
        let any = false;
        const seen = (f: Found) => Arrivals.keep(task.id, f.arrival, "seen", false).pipe(withDb);
        for (const f of looked.found.toSorted((a, b) => (a.arrival.number ?? 0) - (b.arrival.number ?? 0))) {
          if (known.has(f.arrival.dedupe)) continue;
          if (first || f.draft === true || old(f)) {
            yield* seen(f);
            continue;
          }
          const me = owner.get(reader.at) || (yield* reader.whoAmI);
          owner.set(reader.at, me);
          // Not known who the owner is: nothing is the owner's own, and "only me" waits.
          if (me === "" && source.who === "me") return false;
          if (source.kind === "pull-request" && source.when !== "opened") {
            const tries = (yield* Arrivals.keysOf(task.id, `${source.when}:${f.arrival.number}:`).pipe(withDb)).filter((k) => k.state !== "seen").length;
            if (tries >= PULL_REQUEST_TRIES) {
              yield* seen(f);
              continue;
            }
          }
          const may = yield* reader.mayStart(source.repo, source.who, f, me);
          // Not known now: the next look asks again.
          if (may === null) return any;
          if (!may) {
            yield* seen(f);
            continue;
          }
          any = (yield* take(task, f.arrival, me !== "" && f.author === me, late)) || any;
        }
        yield* Arrivals.setSeenAt(task.id, nowMs).pipe(withDb);
        return any;
      });

    const callOf = (event: EventSource, call: Call): { readonly arrival: Arrivals.NewArrival; readonly mine: boolean } | null => {
      const base = { dedupe: `call:${call.key ?? call.id}`, at: call.at * MS };
      if (event.kind === "webhook") {
        const fields = callFields(call.body);
        const title = fields.find(([k]) => ["title", "message", "subject", "name", "event"].includes(k.toLowerCase()))?.[1] ?? fields[0]?.[1] ?? firstLine(call.body);
        return { mine: true, arrival: { ...base, kind: "webhook", who: "Webhook", title: title || "A call", body: call.body, place: "" } };
      }
      if (event.kind !== "slack") return null;
      let told: Record<string, unknown>;
      try {
        told = JSON.parse(call.body) as Record<string, unknown>;
      } catch {
        return null;
      }
      const mine = told.mine === true;
      if ((event.who === "me" && !mine) || str(told.text) === "") return null;
      return { mine, arrival: { ...base, kind: "slack", who: str(told.user) || "Someone", title: str(told.text), body: str(told.text), place: `#${event.channelName}`, reply: str(told.thread), url: str(told.url) || undefined } };
    };

    /** Hooks whose automation went while the account's server did not answer. */
    const endedHooks = Settings.get(ENDED_KEY).pipe(
      withDb,
      Effect.map((v) => [...idsOf(JSON.parse(Option.getOrElse(v, () => "[]")))]),
    );
    const endHook = (id: string) => deps.request("DELETE", `/${id}`).pipe(Effect.map((r) => r !== undefined && (r.status === 200 || r.status === 404)));
    const dropHook = (id: string) =>
      Effect.gen(function* () {
        if (yield* endHook(id)) return;
        yield* Settings.set(ENDED_KEY, JSON.stringify([...(yield* endedHooks), id])).pipe(withDb);
      });

    const lookAtHooks = (tasks: ReadonlyArray<Arrivals.EventTask>) =>
      Effect.gen(function* () {
        const left = yield* endedHooks;
        if (left.length > 0) {
          const still: string[] = [];
          for (const id of left) if (!(yield* endHook(id))) still.push(id);
          if (still.length < left.length) yield* Settings.set(ENDED_KEY, JSON.stringify(still)).pipe(withDb);
        }
        const of = new Map(tasks.flatMap((t) => (hookOf(t.event) === undefined || (deps.onHost === true && !t.enabled) ? [] : [[hookOf(t.event)!, t] as const])));
        if (of.size === 0) return false;
        const told = done;
        const r = yield* deps.request("POST", "/pull", { hooks: [...of.keys()].slice(0, HOOKS_MAX), done: told });
        if (r === undefined || r.status === 401) {
          for (const task of of.values()) yield* problem(task, "account");
          return false;
        }
        if (r.status !== 200) return false;
        const nowMs = deps.now();
        const [paused, gone] = [idsOf(r.body.paused), idsOf(r.body.gone)];
        for (const [id, task] of of) {
          const next = gone.has(id) ? "gone" : paused.has(id) ? "paused" : task.event.kind === "slack" && r.body.slack === false ? "slack" : null;
          // Too many calls turned it off at the server: it is off here too, until the owner turns it on.
          if (next === "paused" && task.enabled) {
            yield* Arrivals.turnOff(task.id).pipe(withDb);
            yield* deps.changed(task.projectId);
          }
          yield* problem(task, next);
        }
        let any = false;
        const kept: number[] = [];
        for (const call of callsOf(r.body.calls)) {
          const task = of.get(call.hook);
          if (task === undefined) continue;
          kept.push(call.id);
          // While it was off, or before it was made (a first test call): nothing starts.
          if (!task.enabled || paused.has(call.hook) || call.at * MS <= (task.seenAt ?? 0)) continue;
          const what = callOf(task.event, call);
          if (what !== null) any = (yield* take(task, what.arrival, what.mine, nowMs - call.at * MS > ASLEEP_MS)) || any;
        }
        done = kept;
        return any;
      });

    const look = one
      .withPermits(1)(
        Effect.gen(function* () {
          const tasks = yield* Arrivals.eventTasks().pipe(withDb);
          let any = yield* lookAtHooks(tasks);
          const nowMs = deps.now();
          if (nowMs - githubAt >= Math.min(GITHUB_EVERY_MS, deps.everyMs ?? GITHUB_EVERY_MS)) {
            githubAt = nowMs;
            for (const task of tasks) if (task.enabled && (task.event.kind === "issue" || task.event.kind === "pull-request")) any = (yield* lookAtGithub(task, task.event)) || any;
          }
          if (!any) return;
          yield* told;
          yield* deps.run;
        }),
      )
      .pipe(Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : deps.log(`automations: could not look: ${Cause.pretty(cause)}`))));

    const state = Effect.all({ waiting: Arrivals.waiting(), started: Arrivals.started() }).pipe(withDb);

    /** An answer of the account's server, or why there is none. */
    const ask = (...args: Parameters<typeof deps.request>) =>
      deps.request(...args).pipe(
        Effect.flatMap((r) => {
          if (r !== undefined && r.status === 200) return Effect.succeed(r.body);
          const reason = r === undefined || r.status === 401 ? "account" : r.status === 503 ? "off" : r.status === 409 ? "full" : "offline";
          return Effect.fail(new EventsUnavailable({ reason }));
        }),
      );

    /** In the thread of the message it answers; false: Slack does not have it. */
    const reply = (hook: string, thread: string, arrivalId: string, text: string) =>
      Effect.gen(function* () {
        const sent = yield* deps.request("POST", `/${hook}/reply`, { thread, text });
        if (sent?.status !== 200) {
          yield* deps.log(`automations: the answer did not reach Slack (${sent?.status ?? "signed out"})`);
          return false;
        }
        yield* Arrivals.setAnswered(arrivalId).pipe(withDb);
        yield* told;
        return true;
      });

    return {
      watch: Stream.unwrap(
        Effect.gen(function* () {
          const sub = yield* PubSub.subscribe(signals);
          return Stream.concat(Stream.fromEffect(state), Stream.fromSubscription(sub).pipe(Stream.mapEffect(() => state)));
        }),
      ),
      answer: (ids, start) =>
        Effect.gen(function* () {
          const projects = yield* Arrivals.answer(ids, start, deps.now()).pipe(withDb);
          for (const id of projects) yield* deps.changed(id);
          yield* told;
          if (start) yield* deps.run;
        }),
      sources: (projectId) =>
        Effect.gen(function* () {
          const project = yield* Projects.get(projectId).pipe(withDb);
          if (Option.isNone(project)) return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
          const [repository, slack] = yield* Effect.all([readerOf(gh, project.value.path).pipe(Effect.flatMap((r) => r.repository)), deps.request("GET", "/slack")], { concurrency: 2 });
          const connected = slack?.body.connected === true;
          const channels = Array.isArray(slack?.body.channels) ? (slack.body.channels as Record<string, unknown>[]).map((c) => ({ id: str(c.id), name: str(c.name) })) : [];
          return {
            ...repository,
            account: slack !== undefined && slack.status !== 401,
            slack: { state: connected ? "connected" : slack?.body.off === true ? "off" : "signed-out", workspace: str(slack?.body.workspace), channels },
          } satisfies EventSources;
        }),
      connectSlack: ask("POST", "/slack/connect").pipe(Effect.map((b) => ({ url: str(b.url) }))),
      makeWebhook: ask("POST", "", { kind: "webhook" }).pipe(Effect.map((b) => ({ hookId: str(b.id), url: str(b.url), secret: str(b.secret) }))),
      newSecret: (id) => ask("PATCH", `/${id}`, { secret: true }).pipe(Effect.map((b) => ({ secret: str(b.secret) }))),
      dropWebhook: (id) =>
        Effect.gen(function* () {
          // An automation's own address ends with the automation only.
          const used = (yield* Arrivals.eventTasks().pipe(withDb)).some((t) => hookOf(t.event) === id);
          if (!used) yield* dropHook(id);
        }),
      readCall: (id) =>
        ask("POST", "/pull", { hooks: [id], done: [] }).pipe(
          Effect.map((b) => {
            const last = callsOf(b.calls).at(-1);
            return last === undefined ? null : { body: last.body, at: last.at * MS };
          }),
        ),
      prepare: (next, previous) =>
        Effect.gen(function* () {
          if (next.kind !== "slack") return next;
          const { hookId: _, ...asked } = next;
          if (previous?.kind === "slack" && previous.hookId !== undefined && previous.channelId === next.channelId && previous.every === next.every) return { ...asked, hookId: previous.hookId };
          const made = yield* deps.request("POST", "", { kind: "slack", channel: next.channelId, every: next.every });
          if (made === undefined || made.status === 401) return yield* Effect.fail("Sign in to Aftermath first.");
          if (made.status === 409) return yield* Effect.fail(made.body.error === "full" ? "This account has as many as it may." : "Add Aftermath to that channel in Slack first.");
          if (made.status !== 200) return yield* Effect.fail("Aftermath's server did not answer. Try again.");
          return { ...asked, hookId: str(made.body.id) };
        }),
      ended: (event) => {
        const id = hookOf(event);
        return id === undefined ? Effect.void : dropHook(id);
      },
      turnedOn: (event) => {
        const id = hookOf(event);
        return id === undefined ? Effect.void : deps.request("PATCH", `/${id}`, { on: true }).pipe(Effect.asVoid);
      },
      turnedOff: (taskId) => Arrivals.hold(taskId).pipe(withDb, Effect.andThen(told)),
      runStarted: (runId, threadId) => Arrivals.setThread(runId, threadId).pipe(withDb, Effect.andThen(told)),
      runDone: (runId, threadId, turnId) =>
        Effect.gen(function* () {
          const a = yield* Arrivals.ofRun(runId).pipe(withDb);
          if (a === null || a.taskId === null || !a.reply) return;
          const task = (yield* Arrivals.eventTasks().pipe(withDb)).find((t) => t.id === a.taskId);
          const hook = task === undefined ? undefined : hookOf(task.event);
          // A bot that asks before it writes to people answers with its own tool (`answerSlack`), or not at all.
          if (task !== undefined && task.botId !== null) {
            const bot = yield* Bots.get(task.botId).pipe(withDb);
            if (bot === null || bot.asks.people || (yield* Arrivals.slackOfBot(task.botId, a.dedupe).pipe(withDb))?.answered === true) return;
          }
          const text = yield* Events.lastReplyOfTurn(threadId, turnId).pipe(withDb);
          if (hook === undefined || text === null) return;
          yield* reply(hook, a.reply, a.id, text);
        }),
      answerSlack: (botId, from, text) =>
        Effect.gen(function* () {
          const a = yield* Arrivals.slackOfBot(botId, from).pipe(withDb);
          const hook = a === null ? undefined : hookOf(a.event);
          if (a === null || hook === undefined || !a.reply) return { ok: false, why: "That message is not there any more." } as const;
          if (a.answered) return { ok: false, why: "They have your answer already." } as const;
          return (yield* reply(hook, a.reply, a.id, text)) ? ({ ok: true, value: null } as const) : ({ ok: false, why: "Slack did not take it. Your owner can look at Slack's connection." } as const);
        }),
      look,
      start: look.pipe(Effect.repeat(Schedule.spaced(deps.everyMs ?? HOOKS_EVERY_MS)), Effect.forkScoped, Effect.asVoid),
    } satisfies AutomationsShape;
  });
