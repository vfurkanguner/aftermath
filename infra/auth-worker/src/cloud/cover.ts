import { DESKTOP_CLIENT } from "../clients.js";
import type { Ctx } from "../context.js";
import { NOISE_PUB } from "../directory.js";
import type { D1Database, Env } from "../env.js";
import { hookCallsWaiting, ownHooks, pullHooks, readText, replyToHook } from "../hooks.js";
import { json, notFound } from "../http.js";
import { sha256b64url } from "../jose.js";
import { bearer, unauthorized } from "../oidc.js";
import { badRequest } from "./access.js";
import type { HostRow } from "./hosts.js";

/*
 * Bots that go on while their Mac is off. The Mac says every couple of minutes that it is there, and
 * leaves what its owner's cloud host needs for them, sealed to that host: nothing here can read it.
 * Once the Mac is quiet (or said it goes to sleep) the host has the bots, and is woken when one of them
 * is due. What they did waits here, sealed to the Mac, until it has it.
 *
 * The Mac (desktop app token): `PUT /cloud/cover`, `DELETE /cloud/cover/<macId>`.
 * The host (control token): `GET|POST /cloud/host/cover/<macId>`, `POST /cloud/host/hooks/pull`,
 * `POST /cloud/host/hooks/<id>/reply`; its heartbeat's answer lists its covers.
 */

/** A Mac not heard of for this long is off. */
export const COVER_OFF_S = 5 * 60;
/** With a bot that waits for something on GitHub, a sleeping host is woken this often to look: each time is an hour of the package. */
export const COVER_LOOK_S = 3 * 60 * 60;
/** A Mac that never comes back does not keep the host working. */
export const COVER_ENDS_S = 14 * 24 * 60 * 60;
/** A host that is up reports each minute; one this quiet has nothing any more. */
const HOST_QUIET_S = 3 * 60;
const BUNDLE_MAX = 1_000_000;
const RESULT_MAX = 1_500_000;
const RESULTS_KEPT = 500;
const RESULTS_AT_ONCE = 4;
const HOOKS_MAX = 100;
const MAC_ID = /^[A-Za-z0-9_-]{8,64}$/;
const HOOK_ID = /^[A-Za-z0-9_-]{22}$/;
const KEY = /^[A-Za-z0-9_-]{1,64}$/;
const SEALED = /^[A-Za-z0-9+/_=-]+$/;
const HOST_COVER = /^\/cloud\/host\/cover\/([A-Za-z0-9_-]{8,64})$/;
const HOST_HOOK = /^\/cloud\/host\/hooks\/(?:pull|([A-Za-z0-9_-]{22})\/reply)$/;

interface CoverRow {
  account_id: string;
  mac_id: string;
  host_id: string;
  mac_pub: string;
  bundle: string | null;
  version: number;
  seen_at: number;
  off: number;
  due_at: number | null;
  watches: number;
  hooks: string;
  taken_at: number | null;
}

const isOff = (c: Pick<CoverRow, "off" | "seen_at">, nowS: number): boolean => (c.off === 1 || c.seen_at <= nowS - COVER_OFF_S) && c.seen_at > nowS - COVER_ENDS_S;
const hooksOf = (c: Pick<CoverRow, "hooks">): string[] => JSON.parse(c.hooks) as string[];

const bodyOf = async (ctx: Ctx, max: number): Promise<Record<string, unknown> | Response> => {
  const text = await readText(ctx.request, max);
  if (text === null) return json(413, { error: "too_large" });
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Falls through.
  }
  return badRequest("send a JSON object");
};

const coverOf = (db: D1Database, account: string, macId: string) => db.prepare("SELECT * FROM bot_covers WHERE account_id = ? AND mac_id = ?").bind(account, macId).first<CoverRow>();

/** The account's own host that has (or would have) this Mac's bots: the one it had, else its first. Never a team's. */
const hostFor = (db: D1Database, account: string, had: string | null) =>
  db
    .prepare("SELECT * FROM cloud_hosts WHERE owner_kind = 'account' AND owner_id = ? AND state NOT IN ('failed', 'removing') ORDER BY id = ? DESC, created_at, id LIMIT 1")
    .bind(account, had ?? "")
    .first<HostRow>();

/** The Mac is there (`off`: it goes to sleep). The answer: who has its bots, and what they did. */
const put = async (ctx: Ctx, account: string): Promise<Response> => {
  const body = await bodyOf(ctx, BUNDLE_MAX + 64 * 1024);
  if (body instanceof Response) return body;
  const { macId, pub, off, dueAt, watches, hooks, bundle, bundleFor, done } = body;
  if (typeof macId !== "string" || !MAC_ID.test(macId) || typeof pub !== "string" || !NOISE_PUB.test(pub)) return badRequest("macId or pub is malformed");
  if (typeof off !== "boolean" || typeof watches !== "boolean") return badRequest("off and watches are required");
  if (dueAt !== null && !Number.isSafeInteger(dueAt)) return badRequest("dueAt is a Unix time or null");
  if (!Array.isArray(hooks) || hooks.length > HOOKS_MAX || !hooks.every((h) => typeof h === "string" && HOOK_ID.test(h))) return badRequest("hooks is malformed");
  if (!Array.isArray(done) || done.length > RESULTS_KEPT || !done.every(Number.isSafeInteger)) return badRequest("done is malformed");
  if (bundle !== undefined && (typeof bundle !== "string" || bundle.length > BUNDLE_MAX || !SEALED.test(bundle) || typeof bundleFor !== "string")) return badRequest("bundle is malformed");
  const db = ctx.env.DB;
  const had = await coverOf(db, account, macId);
  const host = await hostFor(db, account, had?.host_id ?? null);
  if (host === null) {
    await forget(db, account, macId);
    return json(404, { error: "no_host" });
  }
  const moved = had !== null && (had.host_id !== host.id || had.mac_pub !== pub);
  // Sealed to the key the Mac was told: another host, or one with a new key, cannot open it.
  const fresh = bundle !== undefined && bundleFor === host.noise_pub ? (bundle as string) : null;
  // Whether the host has them is read as this is written: its heartbeat may take them meanwhile.
  const working = !moved && host.state === "running" && (host.last_seen_at ?? 0) > ctx.nowS - HOST_QUIET_S;
  const now = await db
    .prepare(
      `INSERT INTO bot_covers (account_id, mac_id, host_id, mac_pub, bundle, version, seen_at, off, due_at, watches, hooks) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
       ON CONFLICT (account_id, mac_id) DO UPDATE SET host_id = ?3, mac_pub = ?4, bundle = CASE WHEN ?5 IS NOT NULL THEN ?5 WHEN ?12 THEN NULL ELSE bundle END,
         version = CASE WHEN ?5 IS NOT NULL THEN version + 1 ELSE version END, seen_at = ?7, off = ?8, due_at = ?9, watches = ?10, hooks = ?11,
         taken_at = CASE WHEN ?13 THEN taken_at ELSE NULL END
       RETURNING taken_at`,
    )
    .bind(account, macId, host.id, pub, fresh, fresh === null ? 0 : 1, ctx.nowS, off ? 1 : 0, dueAt, watches ? 1 : 0, JSON.stringify(await ownHooks(db, account, hooks as string[])), moved ? 1 : 0, working ? 1 : 0)
    .first<{ taken_at: number | null }>();
  if (done.length > 0) await db.prepare(`DELETE FROM bot_cover_results WHERE account_id = ? AND mac_id = ? AND id IN (SELECT value FROM json_each(?))`).bind(account, macId, JSON.stringify(done)).run();
  const { results } = await db.prepare(`SELECT id, body FROM bot_cover_results WHERE account_id = ? AND mac_id = ? ORDER BY id LIMIT ${RESULTS_AT_ONCE + 1}`).bind(account, macId).all<{ id: number; body: string }>();
  return json(200, {
    hostId: host.id,
    hostPub: host.noise_pub,
    has: fresh !== null || (!moved && had?.bundle != null),
    taken: now?.taken_at != null,
    results: results.slice(0, RESULTS_AT_ONCE),
    more: results.length > RESULTS_AT_ONCE,
  });
};

const forget = (db: D1Database, account: string, macId: string) =>
  db.batch([
    db.prepare("DELETE FROM bot_covers WHERE account_id = ? AND mac_id = ?").bind(account, macId),
    db.prepare("DELETE FROM bot_cover_results WHERE account_id = ? AND mac_id = ?").bind(account, macId),
  ]);

export const coverRoute = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null || who.clientId !== DESKTOP_CLIENT) return unauthorized();
  const { method } = ctx.request;
  if (ctx.url.pathname === "/cloud/cover" && method === "PUT") return put(ctx, who.sub);
  const macId = /^\/cloud\/cover\/([^/]+)$/.exec(ctx.url.pathname)?.[1];
  if (method !== "DELETE" || macId === undefined || !MAC_ID.test(macId)) return notFound();
  await forget(ctx.env.DB, who.sub, macId);
  return json(200, { ok: true });
};

// ── The host's side ───────────────────────────────────────────────────────────────────────

const ofHost = async (db: D1Database, hostId: string) => (await db.prepare("SELECT account_id, mac_id, host_id, mac_pub, version, seen_at, off, due_at, watches, hooks, taken_at FROM bot_covers WHERE host_id = ? AND bundle IS NOT NULL").bind(hostId).all<Omit<CoverRow, "bundle">>()).results;

/** For a host's heartbeat: whose bots it has. From this answer on, those of a Mac that is off are its own. */
export const coversFor = async (db: D1Database, hostId: string, nowS: number) => {
  let covers = await ofHost(db, hostId);
  if (covers.some((c) => c.taken_at === null && isOff(c, nowS))) {
    // The Mac may be back since this was read: only one still off is taken.
    await db
      .prepare("UPDATE bot_covers SET taken_at = ? WHERE host_id = ? AND bundle IS NOT NULL AND taken_at IS NULL AND (off = 1 OR seen_at <= ?) AND seen_at > ?")
      .bind(nowS, hostId, nowS - COVER_OFF_S, nowS - COVER_ENDS_S)
      .run();
    covers = await ofHost(db, hostId);
  }
  return covers.map((c) => ({ macId: c.mac_id, pub: c.mac_pub, version: c.version, off: c.taken_at !== null && isOff(c, nowS), seenAt: c.seen_at }));
};

const hostOf = async (ctx: Ctx): Promise<{ readonly id: string } | null> => {
  const token = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(ctx.request.headers.get("authorization") ?? "")?.[1];
  return token === undefined ? null : ctx.env.DB.prepare("SELECT id FROM cloud_hosts WHERE control_hash = ? AND state != 'removing'").bind(await sha256b64url(token)).first<{ id: string }>();
};

/** The bundle; or what the bots did (`release`: the host lets them go: their Mac is back). */
export const hostCoverRoute = async (ctx: Ctx): Promise<Response> => {
  const host = await hostOf(ctx);
  if (host === null) return unauthorized();
  const db = ctx.env.DB;
  const macId = HOST_COVER.exec(ctx.url.pathname)?.[1] ?? "";
  const row = await db.prepare("SELECT * FROM bot_covers WHERE host_id = ? AND mac_id = ?").bind(host.id, macId).first<CoverRow>();
  if (row === null) return notFound();
  if (ctx.request.method === "GET") return json(200, { version: row.version, bundle: row.bundle });
  if (ctx.request.method !== "POST") return notFound();
  const body = await bodyOf(ctx, RESULT_MAX + 1024);
  if (body instanceof Response) return body;
  if (body.key !== undefined || body.body !== undefined) {
    if (typeof body.key !== "string" || !KEY.test(body.key) || typeof body.body !== "string" || body.body.length > RESULT_MAX || !SEALED.test(body.body)) return badRequest("key or body is malformed");
    const kept = await db.prepare("SELECT COUNT(*) AS n FROM bot_cover_results WHERE account_id = ? AND mac_id = ?").bind(row.account_id, macId).first<{ n: number }>();
    if ((kept?.n ?? 0) >= RESULTS_KEPT) return json(429, { error: "full" });
    await db.prepare("INSERT INTO bot_cover_results (account_id, mac_id, key, body, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING").bind(row.account_id, macId, body.key, body.body, ctx.nowS).run();
  }
  if (body.release === true) await db.prepare("UPDATE bot_covers SET taken_at = NULL WHERE host_id = ? AND mac_id = ? AND off = 0 AND seen_at > ?").bind(host.id, macId, ctx.nowS - COVER_OFF_S).run();
  return json(200, { ok: true });
};

/** The calls that start a bot, for the host that has it now: only while its Mac is off. */
export const hostHooksRoute = async (ctx: Ctx): Promise<Response> => {
  const host = await hostOf(ctx);
  if (host === null) return unauthorized();
  const match = HOST_HOOK.exec(ctx.url.pathname);
  if (match === null || ctx.request.method !== "POST") return notFound();
  const covers = (await ofHost(ctx.env.DB, host.id)).filter((c) => c.taken_at !== null && isOff(c, ctx.nowS));
  const account = covers[0]?.account_id;
  const hooks = new Set(covers.flatMap(hooksOf));
  if (account === undefined) return json(409, { error: "not_now" });
  if (match[1] === undefined) return pullHooks(ctx, account, hooks);
  return hooks.has(match[1]) ? replyToHook(ctx, account, match[1]) : notFound();
};

/**
 * The sleeping hosts to wake for a bot whose Mac is off: its time came, a call waits for it, or it is
 * time to look at GitHub. Only what came up after the host went to sleep counts, as with its own schedules.
 */
export const coversDue = async (env: Env, nowS: number): Promise<HostRow[]> => {
  const { results } = await env.DB
    .prepare(
      `SELECT c.*, h.state_at AS asleep_at FROM bot_covers c JOIN cloud_hosts h ON h.id = c.host_id
       WHERE h.state = 'asleep' AND c.bundle IS NOT NULL AND (c.off = 1 OR c.seen_at <= ?) AND c.seen_at > ?`,
    )
    .bind(nowS - COVER_OFF_S, nowS - COVER_ENDS_S)
    .all<CoverRow & { asleep_at: number }>();
  const due: string[] = [];
  for (const c of results) {
    if (due.includes(c.host_id)) continue;
    // Left while the host was up: it had its times then, and reports the next ones itself (`wake_at`).
    const untouched = c.taken_at === null;
    const timed = c.due_at !== null && c.due_at <= nowS && (untouched || c.due_at > c.asleep_at);
    const look = c.watches === 1 && Math.max(c.seen_at, untouched ? 0 : c.asleep_at) <= nowS - COVER_LOOK_S;
    const called = await hookCallsWaiting(env, hooksOf(c), untouched ? 0 : c.asleep_at).catch((error: unknown) => (console.error("cloud: a bot's calls were not looked for", error), false));
    if (timed || look || called) due.push(c.host_id);
  }
  const hosts: HostRow[] = [];
  for (const id of due) {
    const row = await env.DB.prepare("SELECT * FROM cloud_hosts WHERE id = ?").bind(id).first<HostRow>();
    if (row !== null) hosts.push(row);
  }
  return hosts;
};

/** The account's last Mac signed out: no host goes on with bots nobody can call back. */
export const forgetSignedOut = async (db: D1Database, account: string, nowS: number): Promise<void> => {
  const left = await db.prepare("SELECT 1 AS n FROM refresh_tokens WHERE account_id = ? AND client_id = ? AND revoked_at IS NULL AND used_at IS NULL AND expires_at > ? LIMIT 1").bind(account, DESKTOP_CLIENT, nowS).first();
  if (left !== null) return;
  await db.batch([db.prepare("DELETE FROM bot_covers WHERE account_id = ?").bind(account), db.prepare("DELETE FROM bot_cover_results WHERE account_id = ?").bind(account)]);
};

/** Covers whose host is gone, or whose Mac never came back. */
export const forgetCovers = (env: Env, nowS: number) =>
  env.DB.batch([
    env.DB.prepare("DELETE FROM bot_covers WHERE seen_at <= ? OR host_id NOT IN (SELECT id FROM cloud_hosts)").bind(nowS - 2 * COVER_ENDS_S),
    env.DB.prepare("DELETE FROM bot_cover_results WHERE NOT EXISTS (SELECT 1 FROM bot_covers c WHERE c.account_id = bot_cover_results.account_id AND c.mac_id = bot_cover_results.mac_id)"),
  ]);
