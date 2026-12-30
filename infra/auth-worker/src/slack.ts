import type { Ctx } from "./context.js";
import type { Env } from "./env.js";
import { escapeHtml, formOf, json, notFound, page, redirect } from "./http.js";
import { readText, takeCall } from "./hooks.js";
import { b64url, b64urlDecode, signJwt, verifyJwt } from "./jose.js";
import { TYP } from "./oidc.js";

/*
 * Slack: an account connects its workspace, and messages in the channels Aftermath was added to are
 * told to the hooks that name them (`hooks.ts`). Set up with an app of one's own at Slack (README,
 * "Slack"); without its three secrets every route here answers 503.
 *
 * Slack sends the person back with a code, but nothing in it says which Aftermath account asked. So
 * the page they land on names that account and connects only when they say so: a link someone else
 * sent them never hands over their workspace unseen.
 */

const API = "https://slack.com/api/";
const SCOPES = "app_mentions:read,channels:history,channels:read,chat:write,groups:history,groups:read,users:read";
const STATE_TTL_S = 15 * 60;
const SIGNATURE_AGE_S = 5 * 60;
const EVENT_BYTES_MAX = 1024 * 1024;
const NAME_MS = 1500;
const REPLY_MAX = 3500;
const CHANNEL_PAGES = 5;

const enc = new TextEncoder();
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const set = (v: string | undefined): v is string => v !== undefined && v.trim() !== "";

const appOf = (env: Env): { id: string; secret: string; signing: string } | null =>
  set(env.SLACK_CLIENT_ID) && set(env.SLACK_CLIENT_SECRET) && set(env.SLACK_SIGNING_SECRET)
    ? { id: env.SLACK_CLIENT_ID.trim(), secret: env.SLACK_CLIENT_SECRET.trim(), signing: env.SLACK_SIGNING_SECRET.trim() }
    : null;
export const slackIsOff = (env: Env): boolean => appOf(env) === null;
const off = (): Response => json(503, { error: "unavailable", error_description: "Slack is not set up on this server" });

/* ---- The bot's token, encrypted where it is kept ---- */

const tokenKey = async (secret: string): Promise<CryptoKey> => {
  const from = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: enc.encode("aftermath slack bot token") }, from, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
};
/** `account` is bound in: one account's row moved to another opens nothing. */
const seal = async (secret: string, account: string, token: string): Promise<string> => {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(account) }, await tokenKey(secret), enc.encode(token));
  return `${b64url(iv)}.${b64url(sealed)}`;
};
const unseal = async (secret: string, account: string, stored: string): Promise<string | null> => {
  const [iv, sealed] = stored.split(".");
  try {
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64urlDecode(iv!), additionalData: enc.encode(account) }, await tokenKey(secret), b64urlDecode(sealed!)));
  } catch {
    return null;
  }
};

/* ---- Calls to Slack ---- */

type Answer = Record<string, unknown> & { ok: boolean };
const slack = async (ctx: Ctx, method: string, params: Record<string, string>, token?: string, ms = 10_000): Promise<Answer> => {
  try {
    const r = await ctx.fetch(`${API}${method}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(ms),
    });
    const body = (await r.json()) as Answer;
    return body.ok === true ? body : { ...body, ok: false };
  } catch {
    return { ok: false };
  }
};

/** Slack's words for a token that no longer works. */
const ENDED = new Set(["invalid_auth", "token_revoked", "account_inactive", "token_expired", "not_authed"]);

interface Workspace {
  account_id: string;
  team_id: string;
  team_name: string;
  user_id: string;
  bot_token: string;
}

const workspaceOf = async (ctx: Ctx, account: string): Promise<{ row: Workspace; token: string } | null> => {
  const app = appOf(ctx.env);
  if (app === null) return null;
  const row = await ctx.env.DB.prepare("SELECT * FROM slack_workspaces WHERE account_id = ?").bind(account).first<Workspace>();
  const token = row === null ? null : await unseal(app.secret, account, row.bot_token);
  return row === null || token === null ? null : { row, token };
};
const forget = (ctx: Ctx, account: string): Promise<unknown> => ctx.env.DB.prepare("DELETE FROM slack_workspaces WHERE account_id = ?").bind(account).run();

interface Listed {
  channels: { id: string; name: string; secret: boolean }[];
  /** False: Slack did not say all of it. */
  whole: boolean;
  signedOut: boolean;
}
const conversations = async (ctx: Ctx, token: string, params: Record<string, string>): Promise<Listed> => {
  const channels: Listed["channels"] = [];
  let cursor = "";
  for (let n = 0; n < CHANNEL_PAGES; n++) {
    const r = await slack(ctx, "users.conversations", { ...params, exclude_archived: "true", limit: "200", ...(cursor === "" ? {} : { cursor }) }, token);
    if (!r.ok) return { channels, whole: false, signedOut: ENDED.has(text(r.error)) };
    for (const c of (r.channels as Record<string, unknown>[] | undefined) ?? []) channels.push({ id: text(c.id), name: text(c.name), secret: c.is_private === true });
    cursor = text((r.response_metadata as Record<string, unknown> | undefined)?.next_cursor);
    if (cursor === "") return { channels, whole: true, signedOut: false };
  }
  return { channels, whole: false, signedOut: false };
};

/**
 * The channels Aftermath was added to, a private one only while the person who connected is in it:
 * the app is one for the whole workspace, and somebody else may have added it there. Null: no
 * workspace, or Slack signed it out.
 */
export const slackChannels = async (ctx: Ctx, account: string): Promise<{ teamId: string; workspace: string; channels: { id: string; name: string }[]; whole: boolean } | null> => {
  const at = await workspaceOf(ctx, account);
  if (at === null) return null;
  const all = await conversations(ctx, at.token, { types: "public_channel,private_channel" });
  if (all.signedOut) {
    await forget(ctx, account);
    return null;
  }
  const own = !all.channels.some((c) => c.secret) || at.row.user_id === "" ? null : await conversations(ctx, at.token, { types: "private_channel", user: at.row.user_id });
  const mine = new Set(own?.channels.map((c) => c.id));
  const channels = all.channels.filter((c) => !c.secret || mine.has(c.id)).map(({ id, name }) => ({ id, name }));
  return { teamId: at.row.team_id, workspace: at.row.team_name, channels, whole: all.whole && own?.whole !== false };
};

/** Who may still read what is kept this long, per account and channel. */
const MAY_READ_S = 5 * 60;
const mayRead = new Map<string, { yes: boolean; until: number }>();
/** Whether the channel is still one the account may read; Slack not answering changes nothing. */
const stillReads = async (ctx: Ctx, account: string, channel: string): Promise<boolean> => {
  const key = `${account} ${channel}`;
  const kept = mayRead.get(key);
  if (kept !== undefined && ctx.nowS < kept.until) return kept.yes;
  const listed = await slackChannels(ctx, account);
  if (listed === null) return false;
  const yes = listed.channels.some((c) => c.id === channel);
  if (!yes && !listed.whole) return kept?.yes ?? false;
  if (mayRead.size > 5_000) mayRead.clear();
  mayRead.set(key, { yes, until: ctx.nowS + MAY_READ_S });
  return yes;
};

export const replyInSlack = async (ctx: Ctx, account: string, channel: string, thread: string, words: string): Promise<boolean> => {
  const at = await workspaceOf(ctx, account);
  if (at === null || !(await stillReads(ctx, account, channel))) return false;
  // Slack reads `<!channel>` and `<@U…>` as calls to people; an agent's words call nobody.
  const safe = words.trim().slice(0, REPLY_MAX).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const r = await slack(ctx, "chat.postMessage", { channel, thread_ts: thread, text: safe, unfurl_links: "false" }, at.token);
  if (ENDED.has(text(r.error))) await forget(ctx, account);
  return r.ok;
};

/* ---- Connecting ---- */

const callbackUrl = (ctx: Ctx): string => `${ctx.issuer}/slack/callback`;

/** `POST /hooks/slack/connect`: where the app sends the browser. */
export const connectSlack = async (ctx: Ctx, account: string): Promise<Response> => {
  const app = appOf(ctx.env);
  if (app === null) return off();
  const state = await signJwt(ctx.keys, TYP.slack, { iss: ctx.issuer, sub: account, exp: ctx.nowS + STATE_TTL_S });
  return json(200, { url: `https://slack.com/oauth/v2/authorize?${new URLSearchParams({ client_id: app.id, scope: SCOPES, redirect_uri: callbackUrl(ctx), state }).toString()}` });
};

const ended = (): Response => page(400, { title: "Slack is not connected", icon: "clock", lead: "This took too long, or was stopped.", next: "Go back to Aftermath and choose Connect again." });

/** `/slack/callback`: first names the account that asked; connects once the person says so. */
export const slackCallback = async (ctx: Ctx): Promise<Response> => {
  const app = appOf(ctx.env);
  if (app === null) return off();
  const post = ctx.request.method === "POST";
  const params = post ? await formOf(ctx.request) : ctx.url.searchParams;
  const code = params?.get("code") ?? "";
  const state = params?.get("state") ?? "";
  const asked = await verifyJwt(ctx.keys, state, TYP.slack, ctx.nowS);
  if (code === "" || asked === null || asked.iss !== ctx.issuer || typeof asked.sub !== "string") return ended();
  const account = asked.sub;
  if (!post) {
    const row = await ctx.env.DB.prepare("SELECT email FROM accounts WHERE id = ?").bind(account).first<{ email: string | null }>();
    if (row === null) return ended();
    const hidden = (name: string, value: string): string => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
    return page(200, {
      title: "Connect Slack?",
      icon: "mark",
      lead: `${row.email ?? "This Aftermath account"} will be able to read the channels Aftermath is added to, and answer in them.`,
      body: `<form method="post" action="/slack/callback">${hidden("code", code)}${hidden("state", state)}<button class="btn-solid" type="submit">Connect</button></form>`,
      note: "Not your Aftermath account? Close this page.",
    });
  }
  const r = await slack(ctx, "oauth.v2.access", { client_id: app.id, client_secret: app.secret, code, redirect_uri: callbackUrl(ctx) });
  const team = r.team as Record<string, unknown> | undefined;
  const user = r.authed_user as Record<string, unknown> | undefined;
  if (!r.ok || text(r.access_token) === "" || text(team?.id) === "") return ended();
  await ctx.env.DB.prepare(
    `INSERT INTO slack_workspaces (account_id, team_id, team_name, user_id, bot_token, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (account_id) DO UPDATE SET team_id = excluded.team_id, team_name = excluded.team_name, user_id = excluded.user_id, bot_token = excluded.bot_token, created_at = excluded.created_at`,
  )
    .bind(account, text(team?.id), text(team?.name), text(user?.id), await seal(app.secret, account, text(r.access_token)), ctx.nowS)
    .run();
  return redirect("/slack/done");
};

export const slackDone = (): Response =>
  page(200, { title: "Slack is connected", icon: "mark", lead: "Add Aftermath to a channel with /invite @Aftermath, then pick that channel.", next: "Go back to Aftermath." });

/* ---- What Slack tells ---- */

const signedBySlack = async (secret: string, request: Request, body: string, nowS: number): Promise<boolean> => {
  const at = request.headers.get("x-slack-request-timestamp") ?? "";
  const signature = /^v0=([0-9a-f]{64})$/.exec(request.headers.get("x-slack-signature") ?? "")?.[1];
  if (signature === undefined || !/^\d+$/.test(at) || Math.abs(nowS - Number(at)) > SIGNATURE_AGE_S) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, Uint8Array.from(signature.match(/../g)!, (h) => Number.parseInt(h, 16)), enc.encode(`v0:${at}:${body}`));
};

/** A message as people read it: the app's own mention left out, Slack's escapes undone. */
const plain = (message: string, bot: string): string =>
  message
    .replaceAll(`<@${bot}>`, "")
    .replace(/<([^>|]+)\|([^>]+)>/g, "$2")
    .replace(/<([^>]+)>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();

/** `POST /slack/events`. */
export const slackEvents = async (ctx: Ctx): Promise<Response> => {
  const app = appOf(ctx.env);
  if (app === null) return off();
  const body = await readText(ctx.request, EVENT_BYTES_MAX);
  if (body === null || !(await signedBySlack(app.signing, ctx.request, body, ctx.nowS))) return notFound();
  let told: Record<string, unknown>;
  try {
    told = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return notFound();
  }
  if (told.type === "url_verification") return json(200, { challenge: text(told.challenge) });
  const event = told.event as Record<string, unknown> | undefined;
  const team = text(told.team_id);
  if (told.type !== "event_callback" || event === undefined || team === "") return json(200, {});
  if (event.type === "app_uninstalled" || (event.type === "tokens_revoked" && ((event.tokens as { bot?: unknown[] } | undefined)?.bot?.length ?? 0) > 0)) {
    await ctx.env.DB.prepare("DELETE FROM slack_workspaces WHERE team_id = ?").bind(team).run();
    return json(200, {});
  }
  const mention = event.type === "app_mention";
  // People's own new messages: not a bot's (its own answers among them), not an edit, not a reply in a thread.
  const message = event.type === "message" && event.thread_ts === undefined;
  if ((!mention && !message) || event.bot_id !== undefined || (event.subtype !== undefined && event.subtype !== "file_share")) return json(200, {});
  const [channel, user, ts] = [text(event.channel), text(event.user), text(event.ts)];
  if (channel === "" || user === "" || ts === "") return json(200, {});
  const hooks = (
    await ctx.env.DB.prepare(
      `SELECT h.id, h.account_id AS account FROM hooks h JOIN slack_workspaces w ON w.account_id = h.account_id AND w.team_id = h.slack_team
       WHERE h.slack_team = ? AND h.slack_channel = ? AND (h.slack_every = 1 OR ? = 1)`,
    )
      .bind(team, channel, mention ? 1 : 0)
      .all<{ id: string; account: string }>()
  ).results;
  if (hooks.length === 0) return json(200, {});
  const bot = text((told.authorizations as { user_id?: unknown }[] | undefined)?.[0]?.user_id);
  // Slack waits 3 seconds for its answer, and tells it again without one.
  ctx.defer(async () => {
    for (const account of new Set(hooks.map((h) => h.account))) {
      if (!(await stillReads(ctx, account, channel))) continue;
      const at = await workspaceOf(ctx, account);
      const who = at === null ? null : await slack(ctx, "users.info", { user }, at.token, NAME_MS);
      const profile = (who?.user as Record<string, unknown> | undefined)?.profile as Record<string, unknown> | undefined;
      const call = JSON.stringify({
        user: text(profile?.display_name) || text(profile?.real_name) || "Someone",
        mine: at?.row.user_id === user,
        text: plain(text(event.text), bot),
        thread: text(event.thread_ts) || ts,
        url: `https://slack.com/archives/${channel}/p${ts.replace(".", "")}`,
      });
      for (const hook of hooks) if (hook.account === account) await takeCall(ctx.env, hook.id, `${channel}:${ts}`, call, ctx.nowS);
    }
  });
  return json(200, {});
};
