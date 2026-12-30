import { createHash, randomBytes } from "node:crypto";
import type { BotMacOff } from "@aftermath/contracts";
import { type Context, Duration, Effect, Option, Queue, type Scope, Semaphore, Stream } from "effect";
import { SqlClient } from "effect/sql";
import type { Sealer } from "../auth/sealed.js";
import type { ChatServiceShape } from "../chat/chat-service.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import * as Threads from "../db/threads.js";
import * as Moves from "../db/thread-moves.js";
import * as Tasks from "../scheduled/store.js";
import { x25519FromPrivate } from "../remote/noise.js";
import { type Bundle, type BundleBot, bundleAbout, COVER_KEY, type CoverKept as Kept, knownOf, mergeStart, type Repo, type Result, resultAbout, type TurnResult } from "./cover-data.js";
import { keyOfText, openSealed, sealTo } from "./envelope.js";
import * as Keys from "./keys.js";
import type { BotsShape } from "./service.js";
import * as Store from "./store.js";

/*
 * The Mac's side of bots that go on in the cloud (`cover-data.ts`). Every two minutes it says at the
 * account's server that it is there, and leaves its bots' bundle when something about them changed.
 * Back after it was off, a bot starts nothing here until the host let it go and what it did is merged.
 */

const EVERY_MS = 2 * 60_000;
/** While the host still has the bots, or gets them ready. */
const SOON_MS = 15_000;
const SOON_FOR_MS = 10 * 60_000;
const SETTLE_MS = 3_000;
/** The server takes a Mac as off after five minutes: heard longer ago, the host may have the bots. */
const CLEAR_MS = 4.5 * 60_000;
/** An answer that does not come holds the bots no longer than this. */
const HOLD_MAX_MS = 15 * 60_000;
const LEAVE_WAIT = "4 seconds";
const LOG_LINES = 15;
const PULLS_KEY = "bot_cover_pulls";
const PULL_TRIES = 40;

interface Pull {
  readonly hostId: string;
  readonly threadId: string;
  readonly botThreadId: string;
  readonly moveId: string | null;
  readonly tries: number;
}
interface Answer {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
}
export interface CoverMacDeps {
  readonly db: Context.Context<SqlClient.SqlClient>;
  readonly now: () => number;
  readonly sealer: Sealer | undefined;
  /** The account's server; undefined: not signed in. */
  readonly request: (method: "PUT" | "DELETE", path: string, body?: unknown) => Effect.Effect<Answer | undefined>;
  readonly bots: Pick<BotsShape, "flush" | "told" | "changes">;
  readonly addTurn: ChatServiceShape["addTurn"];
  readonly tick: Effect.Effect<void>;
  readonly repoOf: (path: string) => Effect.Effect<Omit<Repo, "name"> | null>;
  /** The name of a thread's account; null: the default one. */
  readonly accountName: (agent: string, accountId: string) => Effect.Effect<string | null>;
  readonly wake: (hostId: string) => Effect.Effect<unknown>;
  /** Brings a thread of the host over; its move. */
  readonly bring: (hostId: string, threadId: string) => Effect.Effect<string | null>;
  readonly log: (line: string) => Effect.Effect<void>;
  readonly everyMs?: number | undefined;
}
export interface CoverMac {
  readonly held: (botId: string) => Effect.Effect<boolean>;
  /** One round with the server: how long until the next. */
  readonly round: Effect.Effect<number>;
  /** The Mac goes to sleep, or the app ends. */
  readonly leave: Effect.Effect<void>;
  readonly back: Effect.Effect<void>;
  readonly start: Effect.Effect<void, never, Scope.Scope>;
}

const parsed = <A>(raw: Option.Option<string>, or: A): A => {
  try {
    return Option.isNone(raw) ? or : (JSON.parse(raw.value) as A);
  } catch {
    return or;
  }
};
const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");
const covers = (b: Store.BotRow): boolean => b.cover === null && b.macOff.works;
/** A bot in set-up, or off, does nothing there either. */
const works = (b: Store.BotRow): boolean => covers(b) && b.on;

export const makeCoverMac = (deps: CoverMacDeps): Effect.Effect<CoverMac> =>
  Effect.gen(function* () {
    const withDb = Effect.provideContext(deps.db);
    const one = Semaphore.makeUnsafe(1);
    const nudges = yield* Queue.sliding<void>(1);
    /** When the server last said that the bots are this Mac's. */
    let clearAt = Number.NEGATIVE_INFINITY;
    let heldFrom: number | null = null;
    /** Something may wait to begin here: it was held, or came from the cloud. */
    let waits = false;
    /** Results that are in already, should the server not have heard that. */
    const merged = new Set<number>();
    let sent: { readonly hash: string; readonly hostId: string } | null = null;
    let woken: { readonly hostId: string; readonly bots: ReadonlySet<string>; readonly at: number } | null = null;

    const read = Settings.get(COVER_KEY).pipe(withDb, Effect.map((raw) => parsed<Kept | null>(raw, null)));
    const write = (kept: Kept) => Settings.set(COVER_KEY, JSON.stringify(kept)).pipe(withDb);
    const mine = (sealer: Sealer) =>
      Effect.gen(function* () {
        const was = yield* read;
        const pair = was === null ? null : yield* Effect.try(() => x25519FromPrivate(sealer.open(was.key))).pipe(Effect.orElseSucceed(() => null));
        if (was !== null && pair !== null) return { kept: was, pair };
        const raw = randomBytes(32);
        const kept: Kept = { macId: randomBytes(16).toString("base64url"), key: sealer.seal(new Uint8Array(raw)), hosts: {}, on: false };
        yield* write(kept);
        return { kept, pair: x25519FromPrivate(raw) };
      });

    const bundleOf = (sealer: Sealer, all: ReadonlyArray<Store.BotRow>) =>
      Effect.gen(function* () {
        const bots: BundleBot[] = [];
        let [dueAt, watches] = [null as number | null, false];
        const hooks: string[] = [];
        for (const b of all.filter(works)) {
          const [thread, project] = [yield* Threads.get(b.threadId).pipe(withDb), yield* Projects.get(b.projectId).pipe(withDb)];
          if (Option.isNone(thread) || Option.isNone(project)) continue;
          const repo = yield* deps.repoOf(project.value.path);
          if (repo === null) continue;
          const starts = [];
          for (const t of yield* Tasks.tasksOfBot(b.id).pipe(withDb)) {
            if (!t.enabled) continue;
            if (t.nextRunAt !== null) dueAt = Math.min(dueAt ?? t.nextRunAt, t.nextRunAt);
            if (t.event?.kind === "issue" || t.event?.kind === "pull-request") watches = true;
            if ((t.event?.kind === "slack" || t.event?.kind === "webhook") && t.event.hookId !== undefined) hooks.push(t.event.hookId);
            starts.push({
              ...{ id: t.id, trigger: t.trigger, cron: t.cron, scheduleText: t.scheduleText, runAt: t.runAt, timezone: t.timezone, event: t.event, nextRunAt: t.nextRunAt },
              known: t.event === null ? [] : yield* knownOf(t.id).pipe(withDb),
            });
          }
          const keys = (yield* Keys.keysOfBot(b.id).pipe(withDb)).flatMap((k) => {
            const secret = Keys.secretOf(sealer, k);
            return secret === null ? [] : [{ id: k.id, name: k.name, host: k.host, secret }];
          });
          const { id, name, role, look, job, personality, asks, github, timezone } = b;
          const { agent, model, effort } = thread.value;
          bots.push({
            ...{ id, name, role, look, job, personality, asks, github, timezone, agent, model, effort: effort ?? null, starts, keys },
            account: yield* deps.accountName(agent, thread.value.accountId),
            repo: { ...repo, name: project.value.name },
            memory: (yield* Store.memory(id).pipe(withDb)).filter((m) => !m.proposed).map(({ text, who, at, ...m }) => ({ id: m.id, text, who, at })),
            log: yield* Store.log(id, LOG_LINES).pipe(withDb),
          });
        }
        return { text: JSON.stringify({ v: 1, bots } satisfies Bundle), dueAt: dueAt === null ? null : Math.floor(dueAt / 1000), watches, hooks };
      });

    const needs = (all: ReadonlyArray<Store.BotRow>, next: BotMacOff["needs"]) =>
      Effect.forEach(all, (b) => (b.macOff.needs === next ? Effect.void : Store.patch(b.id, { macOff: { works: true, needs: next } }).pipe(withDb)), { discard: true }).pipe(
        Effect.andThen(all.some((b) => b.macOff.needs !== next) ? deps.bots.told : Effect.void),
      );

    // ── What the bots did there ───────────────────────────────────────────────────────────

    const hasTurn = (threadId: string, turnId: string) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return (yield* sql`SELECT 1 AS n FROM messages WHERE thread_id = ${threadId} AND turn_id = ${turnId} LIMIT 1`).length > 0;
      }).pipe(Effect.orDie, withDb);
    const pulling = Semaphore.makeUnsafe(1);
    const pulls = Settings.get(PULLS_KEY).pipe(withDb, Effect.map((raw) => parsed<ReadonlyArray<Pull>>(raw, [])));
    const setPulls = (all: ReadonlyArray<Pull>) => Settings.set(PULLS_KEY, JSON.stringify(all)).pipe(withDb);
    const bringLater = (hostId: string, bot: Store.BotRow, threads: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const had = yield* pulls;
        const fresh = threads.filter((t) => !had.some((p) => p.threadId === t));
        if (fresh.length > 0) yield* setPulls([...had, ...fresh.map((threadId) => ({ hostId, threadId, botThreadId: bot.threadId, moveId: null, tries: 0 }))]);
      }).pipe(pulling.withPermits(1));
    /** One of them as it is now; null: it is done with. */
    const setPull = (threadId: string, next: Pull | null) =>
      pulls.pipe(Effect.flatMap((all) => setPulls(all.flatMap((p) => (p.threadId !== threadId ? [p] : next === null ? [] : [next])))), pulling.withPermits(1));

    /** False: its conversation is busy, so this comes once more. All of it is in once its turn is there. */
    const mergeTurn = (hostId: string, r: TurnResult) =>
      Effect.gen(function* () {
        const bot = yield* Store.get(r.bot).pipe(withDb);
        if (bot === null || (yield* hasTurn(bot.threadId, r.turnId))) return true;
        for (const s of r.starts) yield* mergeStart(s, deps.now()).pipe(withDb);
        for (const w of r.waiting) yield* Store.addWaiting(bot.id, w, w.at).pipe(withDb);
        const memory = yield* Store.memory(bot.id).pipe(withDb);
        for (const m of r.memory) if (!memory.some((x) => x.id === m.id || x.text.toLowerCase() === m.text.toLowerCase())) yield* Store.addMemory(bot.id, { ...m, proposed: true }).pipe(withDb);
        if (r.wish !== null && bot.keyWish === null) yield* Store.patch(bot.id, { keyWish: r.wish }).pipe(withDb);
        if (r.log !== null && !(yield* Store.log(bot.id, 200).pipe(withDb)).some((l) => l.at === r.log!.at && l.about === r.log!.about)) yield* Store.addLog(bot.id, r.log).pipe(withDb);
        yield* bringLater(hostId, bot, r.work);
        return r.events.length === 0 || (yield* deps.addTurn(bot.threadId, r.turnId, r.events));
      });
    const merge = (hostId: string, r: Result) =>
      Effect.gen(function* () {
        if (r.type === "turn") return yield* mergeTurn(hostId, r);
        for (const s of r.starts) yield* mergeStart(s, deps.now(), true).pipe(withDb);
        for (const w of r.waiting) {
          const bot = yield* Store.get(w.bot).pipe(withDb);
          if (bot === null) continue;
          yield* Store.addWaiting(bot.id, w, w.at).pipe(withDb);
          if (w.cause.kind === "work" && w.cause.threadId !== undefined) yield* bringLater(hostId, bot, [w.cause.threadId]);
        }
        for (const [id, need] of Object.entries(r.needs)) {
          const bot = yield* Store.get(id).pipe(withDb);
          if (bot !== null && covers(bot) && bot.macOff.needs !== need) yield* Store.patch(id, { macOff: { works: true, needs: need } }).pipe(withDb);
        }
        return true;
      });

    /** The threads its bots opened there come over; then what names them names them here. */
    const bring = Effect.gen(function* () {
      for (const p of yield* pulls) {
        if (p.moveId === null) {
          const moveId = yield* deps.bring(p.hostId, p.threadId);
          const over = moveId === null && p.tries + 1 >= PULL_TRIES;
          yield* setPull(p.threadId, over ? null : { ...p, moveId, tries: p.tries + 1 });
          const bot = over ? yield* Store.ofThread(p.botThreadId).pipe(withDb) : null;
          if (bot === null) continue;
          yield* Store.addLog(bot.id, { at: deps.now(), about: "work in the cloud", line: "A thread stayed on the cloud machine", said: "It could not be brought over. It is still there, under Machines." }).pipe(withDb);
          yield* deps.bots.told;
          continue;
        }
        const move = yield* Moves.get(p.moveId, "in").pipe(withDb);
        if (move !== null && !["aborted", "failed"].includes(move.state) && (move.threadId === null || move.state === "imported")) continue;
        yield* setPull(p.threadId, null);
        if (move === null || move.threadId === null || ["aborted", "failed"].includes(move.state)) continue;
        const sql = yield* Effect.provideContext(Effect.service(SqlClient.SqlClient), deps.db);
        yield* sql`UPDATE messages SET body = replace(body, ${p.threadId}, ${move.threadId}) WHERE thread_id = ${p.botThreadId} AND type = 'user-message' AND instr(body, ${p.threadId}) > 0`.pipe(Effect.orDie);
        yield* sql`UPDATE bot_inbox SET cause = replace(cause, ${p.threadId}, ${move.threadId}) WHERE instr(cause, ${p.threadId}) > 0`.pipe(Effect.orDie);
        yield* deps.bots.told;
      }
    }).pipe(Effect.catchCause(() => deps.log("[bots] a thread from the cloud could not be brought over")));
    /** Beside the rounds: a host may take minutes to wake, and the server is to hear of this Mac meanwhile. */
    let bringing = false;
    const bringNow = Effect.suspend(() => {
      if (bringing) return Effect.void;
      bringing = true;
      return Effect.forkDetach(bring.pipe(Effect.ensuring(Effect.sync(() => void (bringing = false))))).pipe(Effect.asVoid);
    });

    // ── A round ───────────────────────────────────────────────────────────────────────────

    const clear =
      Effect.gen(function* () {
        clearAt = deps.now();
        heldFrom = null;
        if (!waits) return;
        waits = false;
        for (const b of yield* Store.list().pipe(withDb)) if (b.cover === null) yield* Effect.forkDetach(deps.bots.flush(b.id));
        yield* Effect.forkDetach(deps.tick);
      });

    const talk = (off: boolean): Effect.Effect<number> =>
      Effect.gen(function* () {
        const every = deps.everyMs ?? EVERY_MS;
        const soon = Math.min(every, SOON_MS);
        const all = (yield* Store.list().pipe(withDb)).filter(covers);
        const was = yield* read;
        if (all.length === 0 && was?.on !== true) {
          yield* clear;
          return every;
        }
        /** No bot goes on there any more, and the host let them go: it forgets them. */
        const forget = (kept: Kept) =>
          deps.request("DELETE", `/${kept.macId}`).pipe(
            Effect.flatMap((gone) => (gone?.status === 200 ? write({ ...kept, on: false, bots: [] }) : Effect.void)),
            Effect.andThen(clear),
            Effect.as(every),
          );
        const { sealer } = deps;
        if (sealer === undefined) {
          yield* needs(all, "cloud");
          yield* clear;
          return every;
        }
        const { kept, pair } = yield* mine(sealer);
        const bundle = yield* bundleOf(sealer, all);
        const hash = sha256Hex(bundle.text);
        const put = (more: Record<string, unknown>) =>
          deps.request("PUT", "", { macId: kept.macId, pub: pair.publicKey.toString("base64url"), off, dueAt: bundle.dueAt, watches: bundle.watches, hooks: bundle.hooks, done: [], ...more });
        if (off) {
          // Changed since it was left: the host is not to begin with the bots as they were.
          const hostId = sent?.hostId ?? Object.keys(kept.hosts).at(-1);
          const pin = hostId === undefined ? undefined : kept.hosts[hostId];
          if (all.length === 0) yield* deps.request("DELETE", `/${kept.macId}`);
          else if (sent?.hash === hash || hostId === undefined || pin === undefined) yield* put({});
          else yield* put({ bundle: sealTo(pair, keyOfText(pin), bundleAbout(kept.macId, hostId), bundle.text), bundleFor: pin });
          return every;
        }
        let known = kept;
        let done: number[] = [];
        let busy = false;
        // Until there is nothing more to read; each round says what the one before it took in.
        for (;;) {
          const said = yield* put({ done });
          if (said === undefined || said.status === 401 || said.status === 404) {
            yield* needs(all, "cloud");
            sent = null;
            // Signed out without the server having heard it: its host may have the bots yet.
            if (known.on && said?.status !== 404) return soon;
            if (known.on) yield* write({ ...known, on: false, bots: [] });
            yield* clear;
            return every;
          }
          const { hostId, hostPub, has, taken, results } = said.body;
          if (said.status !== 200 || typeof hostId !== "string" || !Array.isArray(results)) return soon;
          // Not up yet for the first time: it says its key with its first report.
          if (typeof hostPub !== "string") {
            if (all.length === 0) return yield* forget(known);
            yield* wakeFor(hostId, all);
            yield* clear;
            return soon;
          }
          const pin = known.hosts[hostId] ?? hostPub;
          if (pin !== hostPub) {
            yield* deps.log("[bots] the cloud host's key changed: nothing is left there");
            if (all.length === 0) return yield* forget(known);
            yield* needs(all, "cloud");
            yield* clear;
            return every;
          }
          // It answers: the wait is counted from its last word.
          heldFrom = null;
          if (!known.on || known.hosts[hostId] === undefined) {
            known = { ...known, on: true, hosts: { ...known.hosts, [hostId]: hostPub } };
            yield* write(known);
          }
          const from = keyOfText(hostPub);
          done = [];
          for (const { id, body } of results as ReadonlyArray<{ readonly id: number; readonly body: string }>) {
            const text = openSealed(pair, from, resultAbout(known.macId, hostId), body);
            // One that does not open never will.
            if (text === null) yield* deps.log("[bots] what came from the cloud is not from its host, or not for this Mac");
            const took = text === null || merged.has(id) ? true : yield* Effect.suspend(() => merge(hostId, JSON.parse(text) as Result)).pipe(Effect.catchCause((c) => deps.log(`[bots] what a bot did in the cloud could not be read: ${String(c)}`).pipe(Effect.as(true))));
            if (!took) {
              busy = true;
              break;
            }
            merged.add(id);
            done.push(id);
          }
          if (done.length > 0) {
            waits = true;
            yield* deps.bots.told;
            continue;
          }
          if (taken === true || busy) return soon;
          if (all.length === 0) return yield* forget(known);
          yield* clear;
          // Left only now: one from before the results would have the host do things again.
          if (has !== true || sent === null || sent.hash !== hash || sent.hostId !== hostId) {
            const fresh = yield* bundleOf(sealer, all);
            const left = yield* put({ bundle: sealTo(pair, from, bundleAbout(known.macId, hostId), fresh.text), bundleFor: hostPub, dueAt: fresh.dueAt, watches: fresh.watches, hooks: fresh.hooks });
            if (left?.status !== 200) {
              yield* deps.log(`[bots] the bots could not be left for the cloud (${left?.status ?? "signed out"})`);
              return soon;
            }
            sent = { hash: sha256Hex(fresh.text), hostId };
            known = { ...known, bots: all.filter(works).map((b) => b.id) };
            yield* write(known);
          }
          const now = (yield* Store.list().pipe(withDb)).filter(works);
          if (now.some((b) => b.macOff.needs === "cloud")) yield* needs(now.filter((b) => b.macOff.needs === "cloud"), "start");
          const lacks = now.some((b) => b.macOff.needs !== null);
          yield* wakeFor(hostId, now.filter((b) => b.macOff.needs === "start" || b.macOff.needs === "cloud"));
          return lacks && woken !== null && deps.now() - woken.at < SOON_FOR_MS ? soon : every;
        }
      });
    /** Once for each bot, so that it gets it ready while the owner is here to see what is missing. */
    const wakeFor = (hostId: string, bots: ReadonlyArray<Store.BotRow>) =>
      Effect.suspend(() => {
        const had = woken?.hostId === hostId ? woken.bots : new Set<string>();
        if (bots.every((b) => had.has(b.id))) return Effect.void;
        woken = { hostId, bots: new Set([...had, ...bots.map((b) => b.id)]), at: deps.now() };
        return Effect.forkDetach(deps.wake(hostId).pipe(Effect.ignore)).pipe(Effect.asVoid);
      });

    const round = one.withPermits(1)(
      talk(false).pipe(
        Effect.tap(() => bringNow),
        Effect.catchCause((cause) => deps.log(`[bots] the round with the cloud failed: ${String(cause)}`).pipe(Effect.as(SOON_MS))),
      ),
    );
    return {
      held: (botId) =>
        Effect.gen(function* () {
          const bot = yield* Store.get(botId).pipe(withDb);
          if (bot === null || bot.cover !== null) return false;
          const now = deps.now();
          const kept = yield* read;
          if (now - clearAt < CLEAR_MS || kept?.on !== true || !(covers(bot) || kept.bots?.includes(botId) === true)) return false;
          heldFrom ??= now;
          waits = true;
          if (now - heldFrom > HOLD_MAX_MS) return false;
          yield* Queue.offer(nudges, undefined);
          return true;
        }),
      round,
      leave: Effect.suspend(() => {
        const was = clearAt;
        clearAt = Number.NEGATIVE_INFINITY;
        return read.pipe(Effect.flatMap((kept) => (kept?.on === true && was > Number.NEGATIVE_INFINITY ? one.withPermits(1)(talk(true)) : Effect.void)), Effect.timeout(LEAVE_WAIT), Effect.ignore);
      }),
      back: Effect.suspend(() => {
        clearAt = Number.NEGATIVE_INFINITY;
        heldFrom = null;
        return Queue.offer(nudges, undefined).pipe(Effect.asVoid);
      }),
      start: Effect.gen(function* () {
        // The owner asked again, or something about a bot changed.
        yield* deps.bots.changes.pipe(
          Stream.debounce(Duration.millis(Math.min(SETTLE_MS, deps.everyMs ?? SETTLE_MS))),
          Stream.runForEach(() => Queue.offer(nudges, undefined)),
          Effect.forkScoped,
        );
        yield* round.pipe(
          Effect.flatMap((ms) => Queue.take(nudges).pipe(Effect.timeoutOption(ms))),
          Effect.forever,
          Effect.forkScoped,
        );
      }),
    } satisfies CoverMac;
  });
