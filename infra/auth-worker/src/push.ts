import { membersOf } from "./cloud/access.js";
import { DESKTOP_CLIENT, IOS_CLIENT } from "./clients.js";
import type { Ctx } from "./context.js";
import { MAC_STALE_S } from "./directory.js";
import { json } from "./http.js";
import { apnsProviderToken, randomToken, sameString, sha256b64url, sha256Hex } from "./jose.js";
import { bearer, unauthorized } from "./oidc.js";
import { contentFree, liveContentFree } from "./push-payload.js";

/*
 * Push through the Worker (AFT-552). The Worker holds the one APNs key (`APNS_PRIVATE_KEY`,
 * `APNS_KEY_ID`, `APNS_TEAM_ID`); no Mac ever holds or sees it.
 *
 * - `POST /push/devices` (the iPhone app's token): `{ token, hostIds }` registers the phone's APNs
 *   device token under the account, with the host ids it is paired to. A later call replaces them.
 *   A new row is unconfirmed: the Worker pushes a one-time code to the token (silent,
 *   `aftermath-push-challenge`), and answers `{ registered, verified }`.
 * - `POST /push/devices/verify` (the iPhone app's token): `{ token, code }` confirms the row, when the
 *   code is the one pushed for this same account's row and is under 10 minutes old. Only the phone
 *   holding the token receives the code, so a token learned elsewhere confirms nothing.
 * - `DELETE /push/devices` (the iPhone app's token): `{ token }` removes the account's own row.
 * - `POST /push/send` (a Mac's token): `{ hostId, token, priority, collapseId?, payload }`. Sent only
 *   when the device belongs to the same account, or lists `hostId` among its paired hosts and that
 *   host is the sending account's own Mac. Anything else is 403, an unknown token included (whether
 *   a token is registered is never told). The payload must be the Mac's APNs body and nothing else:
 *   the fixed placeholder alert and an envelope sealed to the phone's own push key (`contentFree`),
 *   so neither Apple nor the Worker reads it, and no sender can put its own words on a phone.
 *   Only confirmed rows count. Rows are per (token, account): an account that learned a token
 *   (every paired Mac holds it) and registers it gets its own row, which stays unconfirmed (the
 *   code goes to the phone, not to it); it never evicts the phone's own account. The Worker signs,
 *   sends to APNs production with `apns-topic` `co.getaftermath.ios`, and
 *   answers Apple's status and reason. A dead token (410, `BadDeviceToken`, `Unregistered`) is
 *   deleted here.
 *   With `live`, a Live Activity's token of that phone, the push goes there instead (topic
 *   `<bundle>.push-type.liveactivity`), its content sealed the same way (`liveContentFree`). `token`
 *   still says whose phone it is, and is what the checks and limits go by. The phone gives its live
 *   tokens to the computers it is paired to only, never to the Worker.
 *
 * A managed cloud host sends too, with its control token in place of a Mac's: only as itself
 * (`hostId` is its own id), and only to confirmed phones of the accounts it admits (its owner, or its
 * team's members). The same payload rule holds, so a host can put no words of its own on a phone.
 *
 * Rate limits per account (`PUSH_ACCOUNT_LIMITER`) and per device (`PUSH_DEVICE_LIMITER`). Nothing is
 * logged: no token, no payload.
 */

export const APNS_PRODUCTION = "https://api.push.apple.com";
export const APNS_TOPIC_DEFAULT = "co.getaftermath.ios";
/** Apple refuses a provider token refreshed more often than every 20 minutes; it lasts an hour. */
const PROVIDER_TOKEN_TTL_S = 40 * 60;
/** Devices not registered again for this long are deleted by the daily cleanup. */
export const PUSH_DEVICE_STALE_S = 90 * 24 * 60 * 60;
export const PUSH_PAYLOAD_MAX = 4096;
const DEVICES_PER_ACCOUNT = 50;
const HOST_IDS_MAX = 64;
const BODY_MAX = 16384;
const TOKEN = /^[0-9a-fA-F]{64,200}$/;
const LIVE_TOKEN = /^[0-9a-fA-F]{64,512}$/;
const HOST_ID = /^[A-Za-z0-9_-]{8,128}$/;
const COLLAPSE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** APNs answers that mean the token will never work again. */
const GONE_REASONS = new Set(["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"]);
/** A registration's one-time code is good for this long after it was pushed. */
export const CHALLENGE_TTL_S = 10 * 60;
/** A row's code is pushed again only after this long (a re-registration in between reuses it). */
export const CHALLENGE_RESEND_S = 60;
/** The silent push's key for the code (the app answers `POST /push/devices/verify`). */
export const CHALLENGE_KEY = "aftermath-push-challenge";
const CODE = /^[A-Za-z0-9_-]{16,64}$/;

const bad = (message: string): Response => json(400, { error: "invalid_request", error_description: message });
const forbidden = (message: string): Response => json(403, { error: "forbidden", error_description: message });
const tooMany = (): Response => json(429, { error: "rate_limited" }, { "retry-after": "60" });

const bodyOf = async (ctx: Ctx): Promise<Record<string, unknown> | Response> => {
  const text = await ctx.request.text().catch(() => "");
  if (text.length > BODY_MAX) return json(413, { error: "invalid_request", error_description: "body too large" });
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // falls through
  }
  return bad("send a JSON object");
};

const limited = async (limiter: { limit(o: { key: string }): Promise<{ success: boolean }> } | undefined, key: string): Promise<boolean> =>
  limiter !== undefined && !(await limiter.limit({ key })).success;

const tokenHash = (token: string): Promise<string> => sha256Hex(token.toLowerCase());

export const registerDevice = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  if (who.clientId !== IOS_CLIENT) return forbidden("only the iPhone app registers a device");
  if (await limited(ctx.env.PUSH_ACCOUNT_LIMITER, `push-register:${who.sub}`)) return tooMany();
  const body = await bodyOf(ctx);
  if (body instanceof Response) return body;
  const { token, hostIds } = body;
  if (typeof token !== "string" || !TOKEN.test(token)) return bad("token must be the APNs device token (hex)");
  const hosts = hostIds ?? [];
  if (!Array.isArray(hosts) || hosts.length > HOST_IDS_MAX || !hosts.every((h): h is string => typeof h === "string" && HOST_ID.test(h))) {
    return bad("hostIds must be a list of host ids (up to 64)");
  }
  const hash = await tokenHash(token);
  const db = ctx.env.DB;
  const mine = await db.prepare("SELECT 1 AS ok FROM push_devices WHERE token_hash = ? AND account_id = ?").bind(hash, who.sub).first();
  if (mine === null) {
    const count = await db.prepare("SELECT COUNT(*) AS n FROM push_devices WHERE account_id = ?").bind(who.sub).first<{ n: number }>();
    if ((count?.n ?? 0) >= DEVICES_PER_ACCOUNT) return json(409, { error: "too_many_devices" });
  }
  // One row per (token, account): the token is no secret (every paired Mac holds it), so another
  // account registering it adds its own row and never takes the phone's own account's.
  await db
    .prepare(
      `INSERT INTO push_devices (token_hash, token, account_id, host_ids_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (token_hash, account_id) DO UPDATE SET host_ids_json = excluded.host_ids_json, updated_at = excluded.updated_at`,
    )
    .bind(hash, token.toLowerCase(), who.sub, JSON.stringify([...new Set(hosts)]), ctx.nowS, ctx.nowS)
    .run();
  const row = await db
    .prepare("SELECT verified_at, challenge_sent_at FROM push_devices WHERE token_hash = ? AND account_id = ?")
    .bind(hash, who.sub)
    .first<{ verified_at: number | null; challenge_sent_at: number | null }>();
  if (row?.verified_at != null) return json(200, { registered: true, verified: true });
  // Not proven yet: a one-time code goes to the token by silent push; only the phone that holds the
  // token gets it, and the row counts once this same account posts it back (`/push/devices/verify`).
  // A token learned elsewhere (every paired Mac holds it) therefore never lets another account push.
  if (row?.challenge_sent_at != null && ctx.nowS - row.challenge_sent_at < CHALLENGE_RESEND_S) return json(200, { registered: true, verified: false });
  // AFT-553: key per-device rate limit by (token, account) so another account cannot burn the owner's budget.
  if (await limited(ctx.env.PUSH_DEVICE_LIMITER, `push-device:${hash}:${who.sub}`)) return tooMany();
  if (!apnsConfigured(ctx)) return json(200, { registered: true, verified: false });
  const code = randomToken(24);
  const codeHash = await sha256Hex(code);
  // AFT-553: store the challenge hash before delivering the silent push so a fast phone
  // `/push/devices/verify` callback cannot race ahead of the DB update and receive 403.
  await db
    .prepare("UPDATE push_devices SET challenge_hash = ?, challenge_sent_at = ? WHERE token_hash = ? AND account_id = ?")
    .bind(codeHash, ctx.nowS, hash, who.sub)
    .run();
  const clearChallenge = () =>
    db
      .prepare("UPDATE push_devices SET challenge_hash = NULL, challenge_sent_at = NULL WHERE token_hash = ? AND account_id = ? AND challenge_hash = ?")
      .bind(hash, who.sub, codeHash)
      .run();
  const sent = await deliver(ctx, token.toLowerCase(), { pushType: "background", priority: 5 }, JSON.stringify({ aps: { "content-available": 1 }, [CHALLENGE_KEY]: code }));
  if (sent === "unavailable") {
    await clearChallenge();
    return json(200, { registered: true, verified: false });
  }
  if (sent === "unreachable") {
    await clearChallenge();
    return json(502, { error: "apns_unreachable" });
  }
  if (sent.gone) {
    await db.prepare("DELETE FROM push_devices WHERE token_hash = ?").bind(hash).run();
    return json(410, { error: "token_gone" });
  }
  if (sent.status >= 400) {
    await clearChallenge();
    return json(502, { error: "apns_rejected", ...(sent.reason === undefined ? {} : { reason: sent.reason }) });
  }
  return json(200, { registered: true, verified: false });
};

/** `POST /push/devices/verify` (the iPhone app's token): `{ token, code }`, the code its silent push carried. */
export const verifyDevice = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  if (who.clientId !== IOS_CLIENT) return forbidden("only the iPhone app confirms a device");
  if (await limited(ctx.env.PUSH_ACCOUNT_LIMITER, `push-register:${who.sub}`)) return tooMany();
  const body = await bodyOf(ctx);
  if (body instanceof Response) return body;
  const { token, code } = body;
  if (typeof token !== "string" || !TOKEN.test(token)) return bad("token must be the APNs device token (hex)");
  if (typeof code !== "string" || !CODE.test(code)) return bad("code is malformed");
  const hash = await tokenHash(token);
  const row = await ctx.env.DB.prepare("SELECT verified_at, challenge_hash, challenge_sent_at FROM push_devices WHERE token_hash = ? AND account_id = ?")
    .bind(hash, who.sub)
    .first<{ verified_at: number | null; challenge_hash: string | null; challenge_sent_at: number | null }>();
  if (row?.verified_at != null) return json(200, { verified: true });
  const fresh = row?.challenge_sent_at != null && ctx.nowS - row.challenge_sent_at <= CHALLENGE_TTL_S;
  if (row === null || row.challenge_hash === null || !fresh || !sameString(row.challenge_hash, await sha256Hex(code))) return forbidden("this code does not confirm this account's device");
  await ctx.env.DB.prepare("UPDATE push_devices SET verified_at = ?, challenge_hash = NULL, challenge_sent_at = NULL WHERE token_hash = ? AND account_id = ?")
    .bind(ctx.nowS, hash, who.sub)
    .run();
  return json(200, { verified: true });
};

export const unregisterDevice = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  if (who.clientId !== IOS_CLIENT) return forbidden("only the iPhone app removes a device");
  const body = await bodyOf(ctx);
  if (body instanceof Response) return body;
  if (typeof body.token !== "string" || !TOKEN.test(body.token)) return bad("token must be the APNs device token (hex)");
  const removed = await ctx.env.DB.prepare("DELETE FROM push_devices WHERE token_hash = ? AND account_id = ?").bind(await tokenHash(body.token), who.sub).run();
  return removed.meta.changes === 1 ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } }) : json(404, { error: "not_found" });
};

/** The provider token, reused for `PROVIDER_TOKEN_TTL_S` within this isolate. */
let provider: { readonly for: string; readonly token: string; readonly at: number } | undefined;
const providerToken = async (apns: { teamId: string; keyId: string; privateKey: string }, nowS: number): Promise<string> => {
  const id = `${apns.teamId}\u0000${apns.keyId}\u0000${apns.privateKey}`;
  if (provider !== undefined && provider.for === id && nowS - provider.at < PROVIDER_TOKEN_TTL_S) return provider.token;
  const token = await apnsProviderToken(apns, nowS);
  provider = { for: id, token, at: nowS };
  return token;
};

type Delivered = { status: number; reason: string | undefined; gone: boolean } | "unavailable" | "unreachable";

/** One request to APNs production, signed with the Worker's key. "unavailable": no key set up. */
const deliver = async (
  ctx: Ctx,
  token: string,
  opts: { pushType: "alert" | "background" | "liveactivity"; priority: 5 | 10; collapseId?: string | undefined },
  payload: string,
): Promise<Delivered> => {
  const { APNS_PRIVATE_KEY: privateKey, APNS_KEY_ID: keyId, APNS_TEAM_ID: teamId } = ctx.env;
  if (!apnsConfigured(ctx)) return "unavailable";
  let auth: string;
  try {
    auth = await providerToken({ teamId: teamId!.trim(), keyId: keyId!.trim(), privateKey: privateKey! }, ctx.nowS);
  } catch {
    return "unavailable";
  }
  let status = 0;
  let reason: string | undefined;
  try {
    const answer = await ctx.fetch(`${APNS_PRODUCTION}/3/device/${token}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${auth}`,
        "content-type": "application/json",
        "apns-topic": `${ctx.env.APNS_TOPIC?.trim() || APNS_TOPIC_DEFAULT}${opts.pushType === "liveactivity" ? ".push-type.liveactivity" : ""}`,
        "apns-push-type": opts.pushType,
        "apns-priority": String(opts.priority),
        ...(opts.collapseId === undefined ? {} : { "apns-collapse-id": opts.collapseId }),
      },
      body: payload,
    });
    status = answer.status;
    const parsed = (await answer.json().catch(() => null)) as { reason?: unknown } | null;
    reason = typeof parsed?.reason === "string" ? parsed.reason : undefined;
  } catch {
    return "unreachable";
  }
  if (status === 403 && reason === "ExpiredProviderToken") provider = undefined;
  return { status, reason, gone: status === 410 || (status === 400 && GONE_REASONS.has(reason ?? "")) };
};

const apnsConfigured = (ctx: Ctx): boolean => {
  const { APNS_PRIVATE_KEY: privateKey, APNS_KEY_ID: keyId, APNS_TEAM_ID: teamId } = ctx.env;
  return [privateKey, keyId, teamId].every((v) => v !== undefined && v.trim() !== "");
};

interface DeviceRow {
  token_hash: string;
  token: string;
  account_id: string;
  host_ids_json: string;
}

const mayNotify = async (ctx: Ctx, accountId: string, hostId: string, device: DeviceRow): Promise<boolean> => {
  if (device.account_id === accountId) return true;
  let hosts: unknown;
  try {
    hosts = JSON.parse(device.host_ids_json);
  } catch {
    return false;
  }
  if (!Array.isArray(hosts) || !hosts.includes(hostId)) return false;
  // Paired to this host, and the host is the sending account's own Mac.
  const mac = await ctx.env.DB.prepare("SELECT 1 AS ok FROM macs WHERE host_id = ? AND account_id = ? AND updated_at > ?").bind(hostId, accountId, ctx.nowS - MAC_STALE_S).first();
  return mac !== null;
};

/** Who sends: a Mac by its account, or a managed cloud host by its control token. */
interface Sender {
  /** The rate limits' key. */
  readonly key: string;
  readonly may: (hostId: string, device: DeviceRow) => Promise<boolean>;
}

const CONTROL_TOKEN = /^Bearer ([A-Za-z0-9_-]{20,100})$/;

const cloudSender = async (ctx: Ctx): Promise<Sender | null> => {
  const match = CONTROL_TOKEN.exec(ctx.request.headers.get("authorization") ?? "");
  if (match === null) return null;
  const db = ctx.env.DB;
  const row = await db
    .prepare("SELECT id, owner_kind, owner_id FROM cloud_hosts WHERE control_hash = ? AND state <> 'removing'")
    .bind(await sha256b64url(match[1]!))
    .first<{ id: string; owner_kind: "account" | "team"; owner_id: string }>();
  if (row === null) return null;
  return {
    key: `host:${row.id}`,
    may: async (hostId, device) => hostId === row.id && (await membersOf(db, { kind: row.owner_kind, id: row.owner_id })).some((m) => m.accountId === device.account_id),
  };
};

const senderOf = async (ctx: Ctx): Promise<Sender | Response> => {
  const host = await cloudSender(ctx);
  if (host !== null) return host;
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  if (who.clientId !== DESKTOP_CLIENT) return forbidden("only a Mac sends pushes");
  return { key: who.sub, may: (hostId, device) => mayNotify(ctx, who.sub, hostId, device) };
};

export const sendPush = async (ctx: Ctx): Promise<Response> => {
  const sender = await senderOf(ctx);
  if (sender instanceof Response) return sender;
  if (!apnsConfigured(ctx)) return json(503, { error: "push_unavailable" });
  const body = await bodyOf(ctx);
  if (body instanceof Response) return body;
  const { hostId, token, live, priority, collapseId, payload } = body;
  if (typeof hostId !== "string" || !HOST_ID.test(hostId)) return bad("hostId is malformed");
  if (typeof token !== "string" || !TOKEN.test(token)) return bad("token must be the APNs device token (hex)");
  if (live !== undefined && (typeof live !== "string" || !LIVE_TOKEN.test(live))) return bad("live must be a Live Activity's push token (hex)");
  if (priority !== undefined && priority !== 5 && priority !== 10) return bad("priority is 5 or 10");
  if (collapseId !== undefined && (typeof collapseId !== "string" || !COLLAPSE_ID.test(collapseId))) return bad("collapseId is malformed");
  if (typeof payload !== "string" || new TextEncoder().encode(payload).byteLength > PUSH_PAYLOAD_MAX) return bad("payload must be a JSON string of up to 4096 bytes");
  if (!(live === undefined ? contentFree : liveContentFree)(payload)) return bad("payload must be Aftermath's placeholder alert and a sealed envelope");

  if (await limited(ctx.env.PUSH_ACCOUNT_LIMITER, `push:${sender.key}`)) return tooMany();
  const hash = await tokenHash(token);
  // Only rows the phone proved it holds the token for (`verified_at`): a learned token is useless.
  const { results: rows } = await ctx.env.DB.prepare("SELECT token_hash, token, account_id, host_ids_json FROM push_devices WHERE token_hash = ? AND verified_at IS NOT NULL")
    .bind(hash)
    .all<DeviceRow>();
  let device: DeviceRow | undefined;
  for (const row of rows) if (device === undefined && (await sender.may(hostId, row))) device = row;
  if (device === undefined) return forbidden("this device is not this account's");
  // AFT-553: key per-device rate limit by (token, sender account) so one paired account cannot starve another.
  if (await limited(ctx.env.PUSH_DEVICE_LIMITER, `push-device:${hash}:${sender.key}`)) return tooMany();

  const sent = await deliver(
    ctx,
    live ?? device.token,
    { pushType: live === undefined ? "alert" : "liveactivity", priority: priority === 5 ? 5 : 10, collapseId: typeof collapseId === "string" ? collapseId : undefined },
    payload,
  );
  if (sent === "unavailable") return json(503, { error: "push_unavailable" });
  if (sent === "unreachable") return json(502, { error: "apns_unreachable" });
  // Dead for Apple is dead for every account that registered it. A Live Activity ends; its phone does not.
  if (sent.gone && live === undefined) await ctx.env.DB.prepare("DELETE FROM push_devices WHERE token_hash = ?").bind(hash).run();
  return json(200, { status: sent.gone ? 410 : sent.status, ...(sent.reason === undefined ? {} : { reason: sent.reason }) });
};
