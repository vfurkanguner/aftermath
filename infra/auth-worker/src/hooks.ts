import { DESKTOP_CLIENT } from "./clients.js";
import type { Ctx } from "./context.js";
import type { D1Database, Env } from "./env.js";
import { json, notFound } from "./http.js";
import { randomToken, sameString, sha256Hex } from "./jose.js";
import { bearer, unauthorized } from "./oidc.js";
import { connectSlack, replyInSlack, slackChannels, slackIsOff } from "./slack.js";

/*
 * What starts work from outside. A hook is a webhook address or a Slack channel of one account; what
 * comes in waits here until the Mac whose automation it is asks for it, so nothing is lost while
 * that Mac sleeps, and nothing outside ever reaches the Mac itself.
 *
 * The owner's side (desktop app token only):
 * - `POST /hooks`: makes one; a webhook's secret is told this once.
 * - `PATCH /hooks/<id>`: turns a paused one on, gives a new secret, or changes the Slack channel.
 * - `DELETE /hooks/<id>`: ends it with its calls.
 * - `POST /hooks/pull`: deletes the calls the Mac has, and answers with the next ones.
 * - `/hooks/slack…`: the account's Slack workspace (`slack.ts`).
 *
 * Anyone's: `POST /w/<id>` with the secret.
 */

const HOOKS_PER_ACCOUNT = 100;
export const CALL_BYTES_MAX = 64 * 1024;
export const CALLS_A_MINUTE = 60;
const CALLS_WAITING_MAX = 500;
const PULL_MAX = 50;
export const CALL_KEPT_S = 7 * 24 * 60 * 60;
const HOOK_ID = /^[A-Za-z0-9_-]{22}$/;
const SLACK_ID = /^[A-Z0-9]{2,32}$/;
const MINUTE_S = 60;

const refused = (status: number, error: string, description: string): Response => json(status, { error, error_description: description });

/** The text of a body, or null once it passes `max` bytes (whatever its length header says). */
export const readText = async (request: Request, max: number): Promise<string | null> => {
  const reader = request.body?.getReader();
  if (reader === undefined) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
};

const bodyOf = async (request: Request): Promise<Record<string, unknown> | null> => {
  const text = await readText(request, CALL_BYTES_MAX);
  try {
    const value = JSON.parse(text ?? "") as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/**
 * Puts a call in its hook's queue. More than `CALLS_A_MINUTE` in one minute pauses the hook: a
 * service gone wrong never starts work without end.
 */
export const takeCall = async (env: Env, hookId: string, dedupe: string, body: string, nowS: number): Promise<"taken" | "paused" | "full"> => {
  const minute = Math.floor(nowS / MINUTE_S);
  const counted = await env.DB.prepare(
    "UPDATE hooks SET minute_calls = CASE WHEN minute = ? THEN minute_calls + 1 ELSE 1 END, minute = ? WHERE id = ? AND paused = 0 RETURNING minute_calls",
  )
    .bind(minute, minute, hookId)
    .first<{ minute_calls: number }>();
  if (counted === null) return "paused";
  if (counted.minute_calls > CALLS_A_MINUTE) {
    await env.DB.prepare("UPDATE hooks SET paused = 1 WHERE id = ?").bind(hookId).run();
    return "paused";
  }
  const waiting = await env.DB.prepare("SELECT COUNT(*) AS n FROM hook_calls WHERE hook_id = ?").bind(hookId).first<{ n: number }>();
  if ((waiting?.n ?? 0) >= CALLS_WAITING_MAX) return "full";
  await env.DB.prepare("INSERT INTO hook_calls (hook_id, dedupe, body, at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING").bind(hookId, dedupe, body, nowS).run();
  return "taken";
};

/** The secret as the services send one: a bearer token, a header of ours, or the password of `https://any:secret@…`. */
const secretOf = (request: Request): string | null => {
  const own = request.headers.get("x-aftermath-secret");
  if (own !== null) return own.trim();
  const [scheme, value] = (request.headers.get("authorization") ?? "").split(" ");
  if (value === undefined) return null;
  if (scheme!.toLowerCase() === "bearer") return value;
  if (scheme!.toLowerCase() !== "basic") return null;
  try {
    const pair = atob(value);
    return pair.slice(pair.indexOf(":") + 1);
  } catch {
    return null;
  }
};

/** `POST /w/<id>`. A wrong address and a wrong secret read the same. */
export const webhookCall = async (ctx: Ctx): Promise<Response> => {
  const id = ctx.url.pathname.slice("/w/".length);
  if (ctx.request.method !== "POST" || !HOOK_ID.test(id)) return notFound();
  const secret = secretOf(ctx.request);
  const hook = await ctx.env.DB.prepare("SELECT secret_hash FROM hooks WHERE id = ? AND kind = 'webhook'").bind(id).first<{ secret_hash: string }>();
  if (secret === null || hook === null || !sameString(hook.secret_hash, await sha256Hex(secret))) return refused(401, "unauthorized", "send this webhook's secret, as a bearer token or in x-aftermath-secret");
  const body = await readText(ctx.request, CALL_BYTES_MAX);
  if (body === null) return refused(413, "too_large", "a call may carry 64 KB");
  const taken = await takeCall(ctx.env, id, randomToken(16), body, ctx.nowS);
  if (taken !== "taken") return refused(429, "temporarily_unavailable", taken === "paused" ? "this webhook is paused" : "too many calls wait");
  return json(202, { ok: true });
};

/** Where webhooks are called: a host of their own when there is one. */
const hookOrigin = (ctx: Ctx): string => ctx.env.HOOK_URL?.trim() || ctx.issuer;

interface HookRow {
  id: string;
  account_id: string;
  kind: "webhook" | "slack";
  slack_channel: string | null;
}

const create = async (ctx: Ctx, account: string): Promise<Response> => {
  const body = await bodyOf(ctx.request);
  const held = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM hooks WHERE account_id = ?").bind(account).first<{ n: number }>();
  if ((held?.n ?? 0) >= HOOKS_PER_ACCOUNT) return refused(409, "full", "this account has as many as it may");
  const id = randomToken(16);
  if (body?.kind === "webhook") {
    const secret = randomToken(24);
    await ctx.env.DB.prepare("INSERT INTO hooks (id, account_id, kind, secret_hash, created_at) VALUES (?, ?, 'webhook', ?, ?)").bind(id, account, await sha256Hex(secret), ctx.nowS).run();
    return json(200, { id, url: `${hookOrigin(ctx)}/w/${id}`, secret });
  }
  if (body?.kind !== "slack" || typeof body.channel !== "string" || !SLACK_ID.test(body.channel)) return refused(400, "invalid_request", "kind or channel is malformed");
  const listed = await slackChannels(ctx, account);
  if (listed === null || !listed.channels.some((c) => c.id === body.channel)) return refused(409, "not_connected", "Aftermath is not in that channel");
  await ctx.env.DB.prepare("INSERT INTO hooks (id, account_id, kind, slack_team, slack_channel, slack_every, created_at) VALUES (?, ?, 'slack', ?, ?, ?, ?)")
    .bind(id, account, listed.teamId, body.channel, body.every === true ? 1 : 0, ctx.nowS)
    .run();
  return json(200, { id });
};

const change = async (ctx: Ctx, hook: HookRow): Promise<Response> => {
  const body = await bodyOf(ctx.request);
  if (body?.on === true) {
    await ctx.env.DB.prepare("UPDATE hooks SET paused = 0, minute_calls = 0 WHERE id = ?").bind(hook.id).run();
    return json(200, { ok: true });
  }
  if (body?.secret === true && hook.kind === "webhook") {
    const secret = randomToken(24);
    await ctx.env.DB.prepare("UPDATE hooks SET secret_hash = ? WHERE id = ?").bind(await sha256Hex(secret), hook.id).run();
    return json(200, { secret });
  }
  return refused(400, "invalid_request", "nothing to change");
};

const strings = (v: unknown, max: number): string[] | null => (Array.isArray(v) && v.length <= max && v.every((x) => typeof x === "string" && HOOK_ID.test(x)) ? (v as string[]) : null);
/** One bound JSON array: D1 takes at most 100 values in a query. */
const LISTED = "(SELECT value FROM json_each(?))";

/** The Mac's hooks and the calls it has now; the answer: what waits, and which hooks are paused or gone. `only`: those a cloud host may ask for (`cloud/cover.ts`). */
export const pullHooks = async (ctx: Ctx, account: string, only?: ReadonlySet<string>): Promise<Response> => {
  const body = await bodyOf(ctx.request);
  const asked = strings(body?.hooks, HOOKS_PER_ACCOUNT)?.filter((id) => only === undefined || only.has(id)) ?? null;
  const done = body?.done;
  if (asked === null || !Array.isArray(done) || done.length > PULL_MAX || !done.every(Number.isSafeInteger)) return refused(400, "invalid_request", "hooks or done is malformed");
  if (asked.length === 0) return json(200, { calls: [], paused: [], gone: [], slack: true });
  const own = (await ctx.env.DB.prepare(`SELECT id, kind, paused FROM hooks WHERE account_id = ? AND id IN ${LISTED}`).bind(account, JSON.stringify(asked)).all<{ id: string; kind: string; paused: number }>()).results;
  const ids = own.map((h) => h.id);
  const gone = asked.filter((id) => !ids.includes(id));
  if (ids.length === 0) return json(200, { calls: [], paused: [], gone, slack: true });
  if (done.length > 0) await ctx.env.DB.prepare(`DELETE FROM hook_calls WHERE id IN ${LISTED} AND hook_id IN ${LISTED}`).bind(JSON.stringify(done), JSON.stringify(ids)).run();
  const calls = (await ctx.env.DB.prepare(`SELECT id, dedupe AS key, hook_id AS hook, body, at FROM hook_calls WHERE hook_id IN ${LISTED} ORDER BY id LIMIT ${PULL_MAX}`).bind(JSON.stringify(ids)).all<{ id: number; key: string; hook: string; body: string; at: number }>()).results;
  const connected = !own.some((h) => h.kind === "slack") || (await ctx.env.DB.prepare("SELECT 1 AS n FROM slack_workspaces WHERE account_id = ?").bind(account).first()) !== null;
  return json(200, { calls, paused: own.filter((h) => h.paused === 1).map((h) => h.id), gone, slack: connected });
};

/** Whether one of `hooks` has a call that came after `sinceS`. */
export const hookCallsWaiting = async (env: Env, hooks: readonly string[], sinceS: number): Promise<boolean> =>
  hooks.length > 0 && (await env.DB.prepare(`SELECT 1 AS n FROM hook_calls WHERE hook_id IN ${LISTED} AND at > ? LIMIT 1`).bind(JSON.stringify(hooks), sinceS).first()) !== null;

/** Those of `hooks` that are the account's. */
export const ownHooks = async (db: D1Database, account: string, hooks: readonly string[]): Promise<string[]> =>
  hooks.length === 0 ? [] : (await db.prepare(`SELECT id FROM hooks WHERE account_id = ? AND id IN ${LISTED}`).bind(account, JSON.stringify(hooks)).all<{ id: string }>()).results.map((h) => h.id);

const hookOf = async (ctx: Ctx, account: string, id: string): Promise<HookRow | null> =>
  ctx.env.DB.prepare("SELECT id, account_id, kind, slack_channel FROM hooks WHERE id = ? AND account_id = ?").bind(id, account).first<HookRow>();

/** The answer to a Slack message, in its thread. */
export const replyToHook = async (ctx: Ctx, account: string, id: string): Promise<Response> => {
  const hook = await hookOf(ctx, account, id);
  if (ctx.request.method !== "POST" || hook === null || hook.slack_channel === null) return notFound();
  const body = await bodyOf(ctx.request);
  if (typeof body?.thread !== "string" || !/^\d+\.\d+$/.test(body.thread) || typeof body.text !== "string" || body.text.trim() === "") return refused(400, "invalid_request", "thread or text is malformed");
  return (await replyInSlack(ctx, account, hook.slack_channel, body.thread, body.text)) ? json(200, { ok: true }) : refused(502, "not_sent", "Slack did not take it");
};

export const hooksRoute = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null || who.clientId !== DESKTOP_CLIENT) return unauthorized();
  const { method } = ctx.request;
  const { pathname } = ctx.url;
  const limiter = ctx.env.HOOK_LIMITER;
  if (limiter !== undefined && !(await limiter.limit({ key: `hooks:${who.sub}` })).success) return refused(429, "temporarily_unavailable", "too many requests");
  if (pathname === "/hooks" && method === "POST") return create(ctx, who.sub);
  if (pathname === "/hooks/pull" && method === "POST") return pullHooks(ctx, who.sub);
  if (pathname === "/hooks/slack/connect" && method === "POST") return connectSlack(ctx, who.sub);
  if (pathname === "/hooks/slack" && method === "GET") {
    const listed = await slackChannels(ctx, who.sub);
    return json(200, listed === null ? { connected: false, ...(slackIsOff(ctx.env) ? { off: true } : {}) } : { connected: true, workspace: listed.workspace, channels: listed.channels });
  }
  const id = /^\/hooks\/([^/]+)(\/reply)?$/.exec(pathname);
  if (id === null || !HOOK_ID.test(id[1]!)) return notFound();
  if (id[2] !== undefined) return replyToHook(ctx, who.sub, id[1]!);
  const hook = await hookOf(ctx, who.sub, id[1]!);
  if (hook === null) return notFound();
  if (method === "PATCH") return change(ctx, hook);
  if (method !== "DELETE") return notFound();
  await ctx.env.DB.batch([ctx.env.DB.prepare("DELETE FROM hook_calls WHERE hook_id = ?").bind(hook.id), ctx.env.DB.prepare("DELETE FROM hooks WHERE id = ?").bind(hook.id)]);
  return json(200, { ok: true });
};
