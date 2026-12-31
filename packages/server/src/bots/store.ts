import { randomUUID } from "node:crypto";
import { BOT_ASKS_DEFAULT, BOT_COVER_NEEDS, type Bot, BotAsks, type BotCan, type BotCandidate, type BotCause, type BotLook, type BotMemory, BotSetup, type BotStart, type BotUsageDay, botEventWords } from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { tasksOfBot, type TaskRow } from "../scheduled/store.js";
import { taskWords } from "../scheduled/scheduler.js";
import { keysOfBot, listKeys } from "./keys.js";

/* The bots' rows (`db/bots-schema.ts`). Times are epoch ms. */

/** How many lines of what it did are kept. */
const LOG_MAX = 200;
const DAY_MS = 86_400_000;
export const USAGE_DAYS = 31;

export const NEW_SETUP: BotSetup = { step: "name", wishes: [], tried: null, backlog: 0, problem: null };
const setupOf = Schema.decodeUnknownOption(BotSetup);
const asksOf = Schema.decodeUnknownOption(BotAsks);
const json = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

interface Row {
  readonly id: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly name: string;
  readonly role: string;
  readonly shape: string;
  readonly hue: number;
  readonly job: string;
  readonly personality: string;
  readonly asks: string;
  readonly isOn: number;
  readonly github: number;
  readonly keyWish: string | null;
  readonly macOff: number;
  readonly coverNeeds: string | null;
  readonly cover: string | null;
  readonly setup: string;
  readonly timezone: string;
  readonly createdAt: number;
}
/** A key it asked for, and what it goes on with once it has it. */
export interface StoredWish {
  readonly name: string;
  readonly host: string;
  readonly why: string;
  readonly task: string;
}
/** On a cloud host: whose copy the bot is (`cover.ts`), and which of the Mac's starts each of its tasks is. */
export interface CoverOf {
  readonly macId: string;
  readonly botId: string;
  readonly starts: Readonly<Record<string, string>>;
}
/** A bot as stored: without what starts it, what it remembers and what it did. */
export type BotRow = Omit<Bot, "starts" | "memory" | "last" | "lastAt" | "people" | "owner" | "keys" | "keyWish"> & { readonly timezone: string; readonly keyWish: StoredWish | null; readonly cover: CoverOf | null };
const COLUMNS = `id, project_id AS projectId, thread_id AS threadId, name, role, shape, hue, job, personality, asks, is_on AS isOn, github, key_wish AS keyWish, mac_off AS macOff, cover_needs AS coverNeeds, cover, setup, timezone, created_at AS createdAt`;
const toRow = ({ shape, hue, asks, isOn, github, keyWish, macOff, coverNeeds, cover, setup, ...r }: Row): BotRow => ({
  ...r,
  look: { shape, hue } as BotLook,
  asks: Option.getOrElse(asksOf(json(asks)), () => BOT_ASKS_DEFAULT),
  on: isOn === 1,
  github: github === 1,
  keyWish: keyWish === null ? null : (json(keyWish) as StoredWish | null),
  macOff: { works: macOff === 1, needs: macOff === 1 ? (BOT_COVER_NEEDS.find((n) => n === coverNeeds) ?? null) : null },
  cover: cover === null ? null : (json(cover) as CoverOf | null),
  // One written by a version this one cannot read is set up already.
  setup: Option.getOrElse(setupOf(json(setup)), (): BotSetup => ({ ...NEW_SETUP, step: "done" })),
});

const rows = (where: string, params: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql.unsafe<Row>(`SELECT ${COLUMNS} FROM bots ${where} ORDER BY created_at, id`, [...params])).map(toRow);
  }).pipe(Effect.orDie);
export const list = () => rows("", []);
export const get = (id: string) => rows("WHERE id = ?", [id]).pipe(Effect.map((r) => r[0] ?? null));
export const ofThread = (threadId: string) => rows("WHERE thread_id = ?", [threadId]).pipe(Effect.map((r) => r[0] ?? null));

export const insert = (b: { readonly projectId: string; readonly threadId: string; readonly look: BotLook; readonly job?: string; readonly timezone: string }, nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = randomUUID();
    yield* sql`INSERT INTO bots (id, project_id, thread_id, shape, hue, job, asks, setup, timezone, created_at)
      VALUES (${id}, ${b.projectId}, ${b.threadId}, ${b.look.shape}, ${b.look.hue}, ${b.job ?? ""}, ${JSON.stringify(BOT_ASKS_DEFAULT)}, ${JSON.stringify(NEW_SETUP)}, ${b.timezone}, ${nowMs})`;
    return id;
  }).pipe(Effect.orDie);

export type BotPatch = Partial<Pick<BotRow, "name" | "role" | "look" | "job" | "personality" | "asks" | "on" | "github" | "keyWish" | "macOff" | "cover" | "setup">>;
export const patch = (id: string, p: BotPatch) =>
  Effect.gen(function* () {
    const sets: Array<readonly [string, string | number | null]> = [
      ...(p.name === undefined ? [] : [["name", p.name] as const]),
      ...(p.role === undefined ? [] : [["role", p.role] as const]),
      ...(p.look === undefined ? [] : [["shape", p.look.shape] as const, ["hue", p.look.hue] as const]),
      ...(p.job === undefined ? [] : [["job", p.job] as const]),
      ...(p.personality === undefined ? [] : [["personality", p.personality] as const]),
      ...(p.asks === undefined ? [] : [["asks", JSON.stringify(p.asks)] as const]),
      ...(p.on === undefined ? [] : [["is_on", p.on ? 1 : 0] as const]),
      ...(p.github === undefined ? [] : [["github", p.github ? 1 : 0] as const]),
      ...(p.keyWish === undefined ? [] : [["key_wish", p.keyWish === null ? null : JSON.stringify(p.keyWish)] as const]),
      ...(p.macOff === undefined ? [] : [["mac_off", p.macOff.works ? 1 : 0] as const, ["cover_needs", p.macOff.needs] as const]),
      ...(p.cover === undefined ? [] : [["cover", p.cover === null ? null : JSON.stringify(p.cover)] as const]),
      ...(p.setup === undefined ? [] : [["setup", JSON.stringify(p.setup)] as const]),
    ];
    if (sets.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(`UPDATE bots SET ${sets.map(([c]) => `${c} = ?`).join(", ")} WHERE id = ?`, [...sets.map(([, v]) => v), id]);
  }).pipe(Effect.orDie);

// ── Who else has it ──────────────────────────────────────────────────────────────────────

/** Everyone who has the bot's project, and what they may have it do; those it is shared with first. */
export const candidates = (bot: Pick<BotRow, "id" | "projectId">) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<BotCandidate>`
      SELECT a.id AS accountId, a.name, a.email, bp.can FROM remote_accounts a
      JOIN remote_grants g ON g.account_id = a.id AND g.project_id = ${bot.projectId}
      LEFT JOIN bot_people bp ON bp.account_id = a.id AND bp.bot_id = ${bot.id}
      WHERE a.kind = 'person' AND a.revoked_at IS NULL ORDER BY bp.can IS NULL, bp.added_at, a.name, a.id`;
  }).pipe(Effect.orDie);

export const setPerson = (botId: string, accountId: string, can: BotCan | null, nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* can === null
      ? sql`DELETE FROM bot_people WHERE bot_id = ${botId} AND account_id = ${accountId}`
      : sql`INSERT INTO bot_people (bot_id, account_id, can, added_at) VALUES (${botId}, ${accountId}, ${can}, ${nowMs}) ON CONFLICT (bot_id, account_id) DO UPDATE SET can = excluded.can`;
  }).pipe(Effect.orDie);

/** This machine's owner by name, where they signed in; empty otherwise. */
export const ownerName = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ name: string }>`SELECT name FROM remote_accounts WHERE kind = 'owner' AND revoked_at IS NULL ORDER BY google_sub IS NULL, created_at LIMIT 1`;
  return rows[0]?.name ?? "";
}).pipe(Effect.orDie);

// ── What it remembers ─────────────────────────────────────────────────────────────────────

export const memory = (botId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const found = yield* sql<Omit<BotMemory, "proposed" | "replaces"> & { readonly state: string; readonly replaces: string }>`
      SELECT id, text, who, at, state, replaces FROM bot_memory WHERE bot_id = ${botId} ORDER BY at, rowid`;
    return found.map(({ state, replaces, ...m }): BotMemory => {
      const ids = json(replaces);
      return { ...m, proposed: state === "proposed", replaces: Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [] };
    });
  }).pipe(Effect.orDie);

export const addMemory = (botId: string, m: Pick<BotMemory, "text" | "who" | "at" | "proposed" | "replaces"> & { readonly id?: string }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO bot_memory (id, bot_id, text, who, at, state, replaces)
      VALUES (${m.id ?? randomUUID()}, ${botId}, ${m.text}, ${m.who}, ${m.at}, ${m.proposed ? "proposed" : "saved"}, ${JSON.stringify(m.replaces)}) ON CONFLICT DO NOTHING`;
  }).pipe(Effect.orDie);

export const removeMemory = (botId: string, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const id of ids) yield* sql`DELETE FROM bot_memory WHERE bot_id = ${botId} AND id = ${id}`;
  }).pipe(Effect.orDie);

/** The owner's yes: it is remembered, and takes the place of what it said it would. */
export const keepMemory = (botId: string, m: BotMemory) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const id of m.replaces) yield* sql`DELETE FROM bot_memory WHERE bot_id = ${botId} AND id = ${id}`;
        yield* sql`UPDATE bot_memory SET state = 'saved', replaces = '[]' WHERE bot_id = ${botId} AND id = ${m.id}`;
      }),
    );
  }).pipe(Effect.orDie);

// ── What it did ───────────────────────────────────────────────────────────────────────────

export interface LogLine {
  readonly at: number;
  /** What it was about. */
  readonly about: string;
  /** What it did, in a few words. */
  readonly line: string;
  readonly said: string;
}
export const addLog = (botId: string, l: LogLine) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO bot_log (id, bot_id, at, about, line, said) VALUES (${randomUUID()}, ${botId}, ${l.at}, ${l.about}, ${l.line}, ${l.said})`;
    yield* sql`DELETE FROM bot_log WHERE bot_id = ${botId} AND rowid NOT IN (SELECT rowid FROM bot_log WHERE bot_id = ${botId} ORDER BY at DESC, rowid DESC LIMIT ${LOG_MAX})`;
  }).pipe(Effect.orDie);
export const clearLog = (botId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM bot_log WHERE bot_id = ${botId}`;
  }).pipe(Effect.orDie);
/** The newest `max`, oldest first. */
export const log = (botId: string, max: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql<LogLine>`SELECT at, about, line, said FROM bot_log WHERE bot_id = ${botId} ORDER BY at DESC, rowid DESC LIMIT ${max}`).toReversed();
  }).pipe(Effect.orDie);

// ── What waits for it ─────────────────────────────────────────────────────────────────────

export interface Waiting {
  readonly id: string;
  readonly cause: BotCause;
  readonly prompt: string;
  readonly chain: ReadonlyArray<string>;
}
export const addWaiting = (botId: string, { id = randomUUID(), ...w }: Omit<Waiting, "id"> & { readonly id?: string }, nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO bot_inbox (id, bot_id, at, cause, prompt, chain) VALUES (${id}, ${botId}, ${nowMs}, ${JSON.stringify(w.cause)}, ${w.prompt}, ${JSON.stringify(w.chain)}) ON CONFLICT DO NOTHING`;
  }).pipe(Effect.orDie);
export const firstWaiting = (botId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const row = (yield* sql<{ readonly id: string; readonly cause: string; readonly prompt: string; readonly chain: string }>`SELECT id, cause, prompt, chain FROM bot_inbox WHERE bot_id = ${botId} ORDER BY at, rowid LIMIT 1`)[0];
    return row === undefined ? null : ({ ...row, cause: json(row.cause) as BotCause, chain: json(row.chain) as ReadonlyArray<string> } satisfies Waiting);
  }).pipe(Effect.orDie);
export const allWaiting = (botId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly id: string; readonly cause: string; readonly prompt: string; readonly chain: string }>`SELECT id, cause, prompt, chain FROM bot_inbox WHERE bot_id = ${botId} ORDER BY at, rowid`;
    return rows.map((r): Waiting => ({ ...r, cause: json(r.cause) as BotCause, chain: json(r.chain) as ReadonlyArray<string> }));
  }).pipe(Effect.orDie);
export const dropWaiting = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM bot_inbox WHERE id = ${id}`;
  }).pipe(Effect.orDie);

/** A thread that does a bot's work. */
export interface Work {
  readonly threadId: string;
  readonly botId: string;
  readonly title: string;
  readonly chain: ReadonlyArray<string>;
}
export const addWork = (w: Work) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO bot_work (thread_id, bot_id, title, chain) VALUES (${w.threadId}, ${w.botId}, ${w.title}, ${JSON.stringify(w.chain)}) ON CONFLICT DO NOTHING`;
  }).pipe(Effect.orDie);
export const allWork = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly threadId: string; readonly botId: string; readonly title: string; readonly chain: string }>`SELECT thread_id AS "threadId", bot_id AS "botId", title, chain FROM bot_work`;
  return rows.map((r): Work => ({ ...r, chain: json(r.chain) as ReadonlyArray<string> }));
}).pipe(Effect.orDie);
export const dropWork = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM bot_work WHERE thread_id = ${threadId}`;
  }).pipe(Effect.orDie);

// ── The whole bot ─────────────────────────────────────────────────────────────────────────

const toStart = (t: TaskRow): BotStart => ({
  id: t.id,
  event: t.event,
  words: t.event === null ? taskWords(t) : botEventWords(t.event),
  nextRunAt: t.nextRunAt,
  problem: t.eventProblem,
});
export const whole = ({ timezone: _timezone, cover: _cover, keyWish, ...row }: BotRow) =>
  Effect.gen(function* () {
    const [starts, remembered, last] = [yield* tasksOfBot(row.id), yield* memory(row.id), (yield* log(row.id, 1))[0]];
    const people = (yield* candidates(row)).flatMap(({ accountId, name, can }) => (can === null ? [] : [{ accountId, name, can }]));
    const keys = (yield* keysOfBot(row.id)).map(({ id, name, host }) => ({ id, name, host }));
    const wish = keyWish === null ? null : { name: keyWish.name, host: keyWish.host, why: keyWish.why, keyId: (yield* listKeys()).find((k) => k.host === keyWish.host)?.id ?? null };
    return { ...row, keys, keyWish: wish, people, starts: starts.map(toStart), memory: remembered, last: last?.line ?? "", lastAt: last?.at ?? row.createdAt } satisfies Bot;
  });

/** Its turns of the last 31 days, a day at a time in the owner's time zone, days without any too. */
export const usage = (threadId: string, timezone: string, nowMs: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const found = yield* sql<{ readonly at: number; readonly tokens: number; readonly cost: number | null }>`
      SELECT at_ms AS at, input_tokens + output_tokens AS tokens, cost_usd AS cost FROM usage_turns WHERE thread_id = ${threadId} AND at_ms > ${nowMs - (USAGE_DAYS + 1) * DAY_MS}`;
    const format = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" });
    const days = new Map<string, { runs: number; tokens: number; costUsd: number | null }>();
    // From noon, a day at a time: a clock change never skips or doubles one.
    const [y, m, d] = format.format(nowMs).split("-").map(Number) as [number, number, number];
    for (let i = USAGE_DAYS - 1; i >= 0; i--) days.set(new Date(Date.UTC(y, m - 1, d - i, 12)).toISOString().slice(0, 10), { runs: 0, tokens: 0, costUsd: null });
    for (const t of found) {
      const day = days.get(format.format(t.at));
      if (day === undefined) continue;
      day.runs += 1;
      day.tokens += t.tokens;
      if (t.cost !== null) day.costUsd = (day.costUsd ?? 0) + t.cost;
    }
    return [...days].map(([day, u]): BotUsageDay => ({ day, ...u }));
  }).pipe(Effect.orDie);

/** What starts a bot that is gone. */
export const strays = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* sql<{ readonly id: string }>`SELECT id FROM scheduled_tasks WHERE bot_id IS NOT NULL AND bot_id NOT IN (SELECT id FROM bots)`).map((r) => r.id);
  }).pipe(Effect.orDie);
