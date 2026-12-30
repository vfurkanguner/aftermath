import { type AgentId, SCHEDULE_DAILY_CAP_MAX } from "@aftermath/contracts";
import { type Context, Effect, Option, type Scope, Semaphore } from "effect";
import { SqlClient } from "effect/sql";
import type { Sealer } from "../auth/sealed.js";
import * as Arrivals from "../automations/arrivals.js";
import type { ChatServiceShape } from "../chat/chat-service.js";
import * as Events from "../db/events.js";
import * as Settings from "../db/settings.js";
import * as Threads from "../db/threads.js";
import type { X25519KeyPair } from "../remote/noise.js";
import type { SchedulerShape } from "../scheduled/scheduler.js";
import * as Tasks from "../scheduled/store.js";
import { type Bundle, type BundleBot, bundleAbout, cameIn, dropRuns, type Left, type Repo, type Result, resultAbout, setKnown, type StartState, resume, type StateResult, waitsSince, whenOf } from "./cover-data.js";
import { keyOfText, openSealed, sealTo } from "./envelope.js";
import * as Keys from "./keys.js";
import { askedPrompt } from "./prompt.js";
import type { BotsShape, CoveredTurn } from "./service.js";
import * as Store from "./store.js";

/*
 * The cloud host's side of bots that go on while their Mac is off (`cover-data.ts`). Each heartbeat's
 * answer says whose bots it has. It gets them ready while the Mac is there, has them work only while
 * it is off, and lets them go once it is back: what they did is sent first.
 */

/** As the control plane lists it (`infra/auth-worker/src/cloud/cover.ts`). */
export interface Cover {
  readonly macId: string;
  /** The Mac's key for it. */
  readonly pub: string;
  readonly version: number;
  readonly off: boolean;
  /** When the Mac was last heard of (Unix s). */
  readonly seenAt: number;
}
interface Answer {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
}
export interface CoverHostDeps {
  readonly db: Context.Context<SqlClient.SqlClient>;
  readonly now: () => number;
  readonly sealer: Sealer | undefined;
  /** This host, once its endpoint is up. */
  readonly me: () => { readonly hostId: string; readonly noise: X25519KeyPair } | undefined;
  /** The control plane's id of this host. */
  readonly hostId: string;
  readonly request: (method: "GET" | "POST", path: string, body?: unknown) => Effect.Effect<Answer | undefined>;
  readonly bots: Pick<BotsShape, "flush" | "working" | "remove" | "told">;
  readonly chat: Pick<ChatServiceShape, "createThreadInternal">;
  readonly scheduler: Pick<SchedulerShape, "tick">;
  /** The project there, got if it is not; null: it cannot be. */
  readonly project: (repo: Repo) => Effect.Effect<{ readonly id: string; readonly path: string } | null>;
  /** The account a bot's agent works with; null: nobody is signed in to it. */
  readonly account: (agent: AgentId, name: string | null) => Effect.Effect<string | null>;
  readonly github: (projectId: string) => Effect.Effect<boolean>;
  /** Takes in what is new of a project before its bots begin. */
  readonly refresh: (projectId: string) => Effect.Effect<void>;
  readonly log: (line: string) => Effect.Effect<void>;
}
export interface CoverHost {
  /** What the heartbeat's answer said. */
  readonly see: (covers: ReadonlyArray<Cover>) => Effect.Effect<void>;
  /** It gets bots ready, or has something to send: the host does not go to sleep yet. */
  readonly busy: () => boolean;
  readonly done: (turn: CoveredTurn) => Effect.Effect<void>;
  readonly late: (bot: Store.BotRow) => Effect.Effect<void>;
  /** At boot: nothing goes on before the control plane says that the Mac is still off. */
  readonly rest: Effect.Effect<void, never, Scope.Scope>;
}

type Need = "agent" | "project" | "github" | null;
interface Kept {
  readonly pub: string;
  /** Of the bundle that is in place; 0: none. */
  readonly version: number;
  readonly needs: Readonly<Record<string, Need>>;
  /** Its bots worked here since they were last let go. */
  readonly dirty: boolean;
}
const NONE: Omit<Kept, "pub"> = { version: 0, needs: {}, dirty: false };
const keptKey = (macId: string): string => `bot_cover_host:${macId}`;
/** The Mac's last word may be older than what it had started by then. */
const CLOCKS_MS = 5 * 60_000;
const MS = 1000;
const PAGE = 1000;
/** What the server takes in one (sealed and packed); above it, only the words of a turn go. */
const RESULT_MAX = 1_400_000;
const WORDS: ReadonlySet<string> = new Set(["user-message", "turn-started", "text-delta", "usage", "turn-completed", "turn-interrupted", "turn-failed"]);

export const makeCoverHost = (deps: CoverHostDeps): Effect.Effect<CoverHost> =>
  Effect.gen(function* () {
    const withDb = Effect.provideContext(deps.db);
    const one = Semaphore.makeUnsafe(1);
    let working = 0;
    /** Null until the first answer: whose bots are here still, nobody knows. */
    let covers: ReadonlyArray<Cover> | null = null;
    /** By Mac: its bots work here now. */
    const active = new Set<string>();

    const read = (macId: string) =>
      Settings.get(keptKey(macId)).pipe(
        withDb,
        Effect.map((raw): Kept | null => {
          try {
            return Option.isNone(raw) ? null : (JSON.parse(raw.value) as Kept);
          } catch {
            return null;
          }
        }),
      );
    const write = (macId: string, kept: Kept) => Settings.set(keptKey(macId), JSON.stringify(kept)).pipe(withDb);
    const botsOf = (macId: string) => Store.list().pipe(withDb, Effect.map((all) => all.flatMap((b) => (b.cover?.macId === macId ? [{ ...b, cover: b.cover }] : []))));
    type Mine = Effect.Success<ReturnType<typeof botsOf>>[number];

    // ── What they did, sent ───────────────────────────────────────────────────────────────

    const queue = (macId: string, pub: string, r: Result) =>
      Effect.gen(function* () {
        const me = deps.me();
        if (me === undefined) return;
        const seal = (v: Result) => sealTo(me.noise, keyOfText(pub), resultAbout(macId, deps.hostId), JSON.stringify(v));
        let body = seal(r);
        if (body.length > RESULT_MAX && r.type === "turn") body = seal({ ...r, events: r.events.filter((e) => WORDS.has(e.body.type)) });
        if (body.length > RESULT_MAX && r.type === "turn") body = seal({ ...r, events: r.events.filter((e) => e.body.type === "user-message") });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO bot_cover_out (id, mac_id, body, at) VALUES (${crypto.randomUUID()}, ${macId}, ${body}, ${deps.now()})`;
      }).pipe(Effect.orDie, withDb);
    /** Whether all of it is there. */
    const send = (macId: string) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        for (;;) {
          const row = (yield* sql<{ readonly id: string; readonly body: string }>`SELECT id, body FROM bot_cover_out WHERE mac_id = ${macId} ORDER BY at, rowid LIMIT 1`)[0];
          if (row === undefined) return true;
          const said = yield* deps.request("POST", `/${macId}`, { key: row.id, body: row.body });
          if (said === undefined || (said.status !== 200 && said.status !== 404 && said.status !== 400)) return false;
          yield* sql`DELETE FROM bot_cover_out WHERE id = ${row.id}`;
        }
      }).pipe(Effect.orDie, withDb);

    const statesOf = (bot: Mine, last: boolean) =>
      Effect.gen(function* () {
        const states: StartState[] = [];
        for (const t of yield* Tasks.tasksOfBot(bot.id)) {
          const id = bot.cover.starts[t.id];
          if (id === undefined) continue;
          const came = t.event === null ? [] : yield* cameIn(t.id, last);
          states.push({ bot: bot.cover.botId, id, when: whenOf(t), nextRunAt: t.event === null ? ((yield* waitsSince(t.id)) ?? t.nextRunAt) : t.nextRunAt, cameIn: came });
        }
        return states;
      }).pipe(withDb);
    const leftOf = (bot: Mine) =>
      Effect.gen(function* () {
        const left: Left[] = [];
        for (const w of yield* Store.allWaiting(bot.id)) {
          // A bot of the same Mac handed it over: it is known there by its own id.
          const from = w.cause.botId === undefined ? undefined : (yield* Store.get(w.cause.botId))?.cover?.botId;
          left.push({ ...w, cause: from === undefined ? w.cause : { ...w.cause, botId: from }, chain: yield* chainOf(w.chain), bot: bot.cover.botId, at: deps.now() });
          yield* Store.dropWaiting(w.id);
        }
        return left;
      }).pipe(withDb);
    const chainOf = (chain: ReadonlyArray<string>) => Effect.forEach(chain, (id) => Store.get(id).pipe(withDb, Effect.map((b) => b?.cover?.botId ?? id)));

    const turnEvents = (threadId: string, turnId: string) =>
      Effect.gen(function* () {
        const events = [];
        // Its conversation is only as long as the time the Mac was off.
        for (let from = 0; ; ) {
          const page = yield* Events.after(threadId, from, PAGE);
          for (const e of page) if (e.turnId === turnId) events.push({ at: e.at, body: e.body });
          if (page.length < PAGE) return events;
          from = page.at(-1)!.seq;
        }
      }).pipe(withDb);

    const done = (t: CoveredTurn) =>
      Effect.gen(function* () {
        const { bot, cause } = t;
        const kept = yield* read(bot.cover.macId);
        if (kept === null) return;
        const memory = (yield* Store.memory(bot.id).pipe(withDb)).filter((m) => m.proposed && m.at >= t.startedAt).map(({ proposed: _, ...m }) => m);
        const title = cause?.title ?? bot.name;
        const waiting: Left[] = t.asked.length === 0 ? [] : [{ id: `cover:${t.turnId}`, bot: bot.cover.botId, at: deps.now(), cause: cause ?? { kind: "time", title: "It was time" }, prompt: askedPrompt(title, t.asked), chain: [bot.cover.botId] }];
        yield* queue(bot.cover.macId, kept.pub, {
          type: "turn",
          bot: bot.cover.botId,
          turnId: t.turnId,
          events: yield* turnEvents(bot.threadId, t.turnId),
          log: t.log,
          memory,
          wish: (yield* Store.get(bot.id).pipe(withDb))?.keyWish ?? null,
          waiting,
          work: cause?.kind === "work" && cause.threadId !== undefined ? [cause.threadId] : [],
          starts: yield* statesOf(bot, false),
        });
        yield* Store.patch(bot.id, { keyWish: null }).pipe(withDb);
        // Once this turn has let go: what waits to be let go with it may be.
        yield* Effect.forkDetach(Effect.sleep(500).pipe(Effect.andThen(again)));
      });

    // ── Getting them ready ────────────────────────────────────────────────────────────────

    const drop = (bot: Mine) =>
      Effect.gen(function* () {
        // Not by the scheduler: the address a call comes to is the Mac's.
        for (const t of yield* Tasks.tasksOfBot(bot.id).pipe(withDb)) yield* Tasks.deleteTask(t.id).pipe(withDb);
        for (const k of yield* Keys.keysOfBot(bot.id).pipe(withDb)) yield* dropKey(bot, k.id);
        yield* deps.bots.remove(bot.id).pipe(Effect.ignore);
      });
    const dropKey = (bot: Store.BotRow, id: string) => Keys.setBotKey(bot.id, id, false).pipe(Effect.andThen(id.startsWith(Keys.COVER_KEY) ? Keys.removeKey(id) : Effect.void), withDb);

    const place = (macId: string, b: BundleBot, all: ReadonlyArray<Mine>) =>
      Effect.gen(function* () {
        const project = yield* deps.project(b.repo);
        if (project === null) return "project" as const;
        const accountId = yield* deps.account(b.agent, b.account);
        if (accountId === null) return "agent" as const;
        if (b.starts.some((s) => s.event?.kind === "issue" || s.event?.kind === "pull-request") && !(yield* deps.github(project.id))) return "github" as const;
        let had = all.find((x) => x.cover.botId === b.id);
        if (had !== undefined) {
          const thread = yield* Threads.get(had.threadId).pipe(withDb);
          const same = Option.isSome(thread) && thread.value.agent === b.agent && thread.value.model === b.model && (thread.value.effort ?? null) === b.effort && thread.value.accountId === accountId;
          if (!same || had.projectId !== project.id) {
            yield* drop(had);
            had = undefined;
          }
        }
        let id = had?.id;
        if (id === undefined) {
          const thread = yield* deps.chat
            .createThreadInternal({ projectId: project.id, agent: b.agent, model: b.model, ...(b.effort === null ? {} : { effort: b.effort }), permissionMode: "auto", title: b.name, accountId, ownerChat: false, hidden: true })
            .pipe(Effect.option);
          if (Option.isNone(thread)) return "agent" as const;
          id = yield* Store.insert({ projectId: project.id, threadId: thread.value.id, look: b.look, job: b.job, timezone: b.timezone }, deps.now()).pipe(withDb);
        }
        const botId = id;
        yield* Effect.gen(function* () {
          for (const t of yield* Tasks.tasksOfBot(botId)) yield* Tasks.deleteTask(t.id);
          const starts: Record<string, string> = {};
          for (const s of b.starts) {
            const { id: startId, known, trigger, cron, scheduleText, runAt, timezone, event, nextRunAt } = s;
            const taskId = yield* Tasks.saveTask(
              {
                ...{ trigger, cron, scheduleText, runAt, timezone, event, nextRunAt, botId, accountId, projectId: project.id, title: b.name, prompt: b.job, agent: b.agent, model: b.model },
                ...{ target: "chat", cardColumn: "backlog", action: null, permissionMode: "auto", maxTurns: null, dailyCap: SCHEDULE_DAILY_CAP_MAX, enabled: false },
              },
              deps.now(),
            );
            if (event !== null) yield* setKnown(taskId, event, known);
            starts[taskId] = startId;
          }
          yield* Store.patch(botId, {
            ...{ name: b.name, role: b.role, look: b.look, job: b.job, personality: b.personality, asks: b.asks, github: b.github, on: false, keyWish: null, cover: { macId, botId: b.id, starts } },
            setup: { ...Store.NEW_SETUP, step: "done" },
          });
          yield* Store.removeMemory(botId, (yield* Store.memory(botId)).map((m) => m.id));
          for (const m of b.memory) yield* Store.addMemory(botId, { ...m, proposed: false, replaces: [] });
          yield* Store.clearLog(botId);
          for (const l of b.log) yield* Store.addLog(botId, l);
          for (const k of yield* Keys.keysOfBot(botId)) yield* dropKey({ id: botId } as Store.BotRow, k.id);
          for (const k of deps.sealer === undefined ? [] : b.keys) {
            const keyId = `${Keys.COVER_KEY}${botId}:${k.id}`;
            yield* Keys.insertKey(deps.sealer!, { ...k, id: keyId }, deps.now());
            yield* Keys.setBotKey(botId, keyId, true);
          }
        }).pipe(withDb);
        return null;
      });

    /** The bundle in place; the needs it found. */
    const ready = (c: Cover, kept: Kept) =>
      Effect.gen(function* () {
        const me = deps.me();
        if (me === undefined) return kept;
        const got = yield* deps.request("GET", `/${c.macId}`);
        const { version, bundle } = got?.body ?? {};
        if (got?.status !== 200 || typeof version !== "number" || typeof bundle !== "string") return kept;
        const text = openSealed(me.noise, keyOfText(kept.pub), bundleAbout(c.macId, deps.hostId), bundle);
        if (text === null) {
          yield* deps.log("[bots] a Mac's bots could not be opened here");
          return kept;
        }
        const { bots } = JSON.parse(text) as Bundle;
        const all = yield* botsOf(c.macId);
        for (const b of all) if (!bots.some((x) => x.id === b.cover.botId)) yield* drop(b);
        const needs: Record<string, Need> = {};
        for (const b of bots) needs[b.id] = yield* place(c.macId, b, all);
        const next: Kept = { ...kept, version, needs };
        yield* write(c.macId, next);
        if (JSON.stringify(needs) !== JSON.stringify(kept.needs)) yield* queue(c.macId, kept.pub, { type: "state", starts: [], waiting: [], work: [], needs });
        return next;
      });

    // ── Their time ────────────────────────────────────────────────────────────────────────

    const setOn = (bot: Mine, on: boolean) =>
      Effect.gen(function* () {
        yield* Store.patch(bot.id, { on });
        for (const t of yield* Tasks.tasksOfBot(bot.id)) {
          if (on) yield* resume(t.id);
          // What has not begun is not begun here: it is kept as it came.
          const missed = on ? null : yield* dropRuns(t.id, Number.MAX_SAFE_INTEGER);
          if (!on) yield* Arrivals.hold(t.id);
          const nextRunAt = t.event === null ? (missed ?? t.nextRunAt) : null;
          yield* Tasks.setEnabled(t.id, on && (t.event !== null || nextRunAt !== null), nextRunAt, deps.now());
        }
      }).pipe(withDb);

    const begin = (c: Cover, kept: Kept) =>
      Effect.gen(function* () {
        // Written first: whatever happens from here on is told to the Mac.
        yield* write(c.macId, { ...kept, dirty: true });
        const bots = (yield* botsOf(c.macId)).filter((b) => kept.needs[b.cover.botId] === null);
        for (const projectId of new Set(bots.map((b) => b.projectId))) yield* deps.refresh(projectId);
        const since = c.seenAt * MS - CLOCKS_MS;
        for (const b of bots) {
          for (const t of yield* Tasks.tasksOfBot(b.id).pipe(withDb)) {
            if (t.event === null) continue;
            const seen = (yield* Arrivals.eventTasks().pipe(withDb)).find((x) => x.id === t.id)?.seenAt ?? 0;
            yield* Arrivals.setSeenAt(t.id, Math.max(seen, since)).pipe(withDb);
          }
          yield* setOn(b, true);
        }
        active.add(c.macId);
        yield* deps.bots.told;
        for (const b of bots) yield* deps.bots.flush(b.id);
        yield* Effect.forkDetach(deps.scheduler.tick);
      });
    /** The Mac is back: nothing new begins; once their turns are over, the rest is told and they are let go. */
    const end = (c: Cover, kept: Kept) =>
      Effect.gen(function* () {
        const bots = yield* botsOf(c.macId);
        for (const b of bots) if (b.on) yield* setOn(b, false);
        active.delete(c.macId);
        if (bots.some((b) => deps.bots.working(b.threadId))) return false;
        const waits = yield* Effect.forEach(bots, (b) => Store.firstWaiting(b.id).pipe(withDb));
        if (kept.dirty || waits.some((w) => w !== null)) {
          const [starts, waiting]: [StartState[], Left[]] = [[], []];
          for (const b of bots) {
            starts.push(...(yield* statesOf(b, true)));
            waiting.push(...(yield* leftOf(b)));
          }
          yield* queue(c.macId, kept.pub, { type: "state", starts, waiting, work: [], needs: kept.needs } satisfies StateResult);
          yield* write(c.macId, { ...kept, dirty: false });
        }
        return true;
      });

    const step = (c: Cover) =>
      Effect.gen(function* () {
        const was = yield* read(c.macId);
        // A Mac's key is kept from the first time on: the control plane cannot put another in its place.
        if (was !== null && was.pub !== c.pub) return yield* deps.log("[bots] a Mac's key changed: its bots stay as they are");
        let kept: Kept = was ?? { pub: c.pub, ...NONE };
        if (was === null) yield* write(c.macId, kept);
        const free = (yield* botsOf(c.macId)).every((b) => !deps.bots.working(b.threadId));
        const lacks = kept.version !== c.version || Object.values(kept.needs).some((n) => n !== null);
        if (c.off) {
          if (active.has(c.macId)) return void (yield* send(c.macId));
          // The Mac was back meanwhile, and left what it knows now: what is here is told, then forgotten.
          if (free && kept.dirty && kept.version !== c.version && (yield* end(c, kept))) kept = { ...kept, dirty: false };
          if (lacks && free && !kept.dirty) kept = yield* ready(c, kept);
          if (kept.version === 0) return;
          yield* begin(c, kept);
          return void (yield* send(c.macId));
        }
        const over = yield* end(c, kept);
        const sent = yield* send(c.macId);
        if (!over || !sent) return;
        if (kept.dirty) kept = { ...kept, dirty: false };
        yield* deps.request("POST", `/${c.macId}`, { release: true });
        if (lacks) {
          yield* ready(c, kept);
          yield* send(c.macId);
        }
      });
    const round = Effect.gen(function* () {
      if (covers === null) return;
      const ids = new Set(covers.map((c) => c.macId));
      for (const b of yield* Store.list().pipe(withDb)) {
        if (b.cover === null || ids.has(b.cover.macId) || deps.bots.working(b.threadId)) continue;
        // The owner has them wait again, or the Mac is gone.
        active.delete(b.cover.macId);
        yield* drop({ ...b, cover: b.cover });
        yield* Settings.remove(keptKey(b.cover.macId)).pipe(withDb);
      }
      for (const c of covers) yield* step(c).pipe(Effect.catchCause((cause) => deps.log(`[bots] a Mac's bots: ${String(cause)}`)));
    });
    /** One at a time; asked for again meanwhile, it runs once more. */
    let asked = false;
    const again: Effect.Effect<void> = Effect.suspend(() => {
      if (asked) return Effect.void;
      asked = true;
      working += 1;
      return one.withPermits(1)(Effect.sync(() => void (asked = false)).pipe(Effect.andThen(round))).pipe(
        Effect.catchCause((cause) => deps.log(`[bots] the bots of a Mac: ${String(cause)}`)),
        Effect.ensuring(Effect.sync(() => void (working -= 1))),
      );
    });

    return {
      see: (next) =>
        Effect.suspend(() => {
          covers = next;
          return again;
        }),
      busy: () => working > 0,
      done,
      late: () => again.pipe(Effect.forkDetach, Effect.asVoid),
      rest: Effect.gen(function* () {
        for (const b of yield* Store.list().pipe(withDb)) if (b.cover !== null) yield* setOn({ ...b, cover: b.cover }, false);
      }),
    } satisfies CoverHost;
  });
