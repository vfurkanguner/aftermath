import { DESKTOP_CLIENT, IOS_CLIENT } from "./clients.js";
import type { Ctx } from "./context.js";
import { MAC_STALE_S } from "./directory.js";
import { json } from "./http.js";
import { apnsProviderToken, sha256Hex } from "./jose.js";
import { bearer, unauthorized } from "./oidc.js";

/*
 * Push through the Worker (AFT-552). The Worker holds the one APNs key (`APNS_PRIVATE_KEY`,
 * `APNS_KEY_ID`, `APNS_TEAM_ID`); no Mac ever holds or sees it.
 *
 * - `POST /push/devices` (the iPhone app's token): `{ token, hostIds }` registers the phone's APNs
 *   device token under the account, with the host ids it is paired to. A later call replaces them.
 * - `DELETE /push/devices` (the iPhone app's token): `{ token }` removes the account's own row.
 * - `POST /push/send` (a Mac's token): `{ hostId, token, priority, collapseId?, payload }`. Sent only
 *   when the device belongs to the same account, or lists `hostId` among its paired hosts and that
 *   host is the sending account's own Mac. Anything else is 403, an unknown token included (whether
 *   a token is registered is never told). The payload must be the Mac's APNs body and nothing else:
 *   the fixed placeholder alert and an envelope sealed to the phone's own push key (`contentFree`),
 *   so neither Apple nor the Worker reads it, and no sender can put its own words on a phone.
 *   Rows are per (token, account): an account that learned a token (every paired Mac holds it) and
 *   registers it gets its own row; it never evicts the phone's own account. The Worker signs, sends to APNs production with `apns-topic` `co.getaftermath.ios`, and
 *   answers Apple's status and reason. A dead token (410, `BadDeviceToken`, `Unregistered`) is
 *   deleted here.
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
const HOST_ID = /^[A-Za-z0-9_-]{8,128}$/;
const COLLAPSE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** APNs answers that mean the token will never work again. */
const GONE_REASONS = new Set(["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"]);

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
  return json(200, { registered: true });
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

/**
 * What Apple shows before the phone opens the envelope (contracts `PUSH_COPY.placeholderTitle`,
 * `placeholderBody`, `answered`; `PUSH_CATEGORY`): the only alert the Worker relays, so a push it
 * signs never carries words of the sender's (a token is no secret: every paired Mac holds it).
 */
export const PLACEHOLDER_TITLE = "Aftermath";
export const PLACEHOLDER_BODIES: readonly string[] = ["New activity", "Answered"];
export const PUSH_CATEGORIES: readonly string[] = ["APPROVAL", "TURN"];
const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ENVELOPE = /^[A-Za-z0-9+/_=-]{1,4000}$/;

/** `{ aps: { alert: placeholder, mutable-content: 1, category, thread-id?, interruption-level? }, e: <sealed> }` and nothing else. */
export const contentFree = (payload: string): boolean => {
  let body: unknown;
  try {
    body = JSON.parse(payload);
  } catch {
    return false;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const { aps, e, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof e !== "string" || !ENVELOPE.test(e)) return false;
  if (typeof aps !== "object" || aps === null || Array.isArray(aps)) return false;
  const { alert, "mutable-content": mutable, category, "thread-id": threadId, "interruption-level": level, ...apsRest } = aps as Record<string, unknown>;
  if (Object.keys(apsRest).length > 0 || mutable !== 1) return false;
  if (typeof category !== "string" || !PUSH_CATEGORIES.includes(category)) return false;
  if (threadId !== undefined && (typeof threadId !== "string" || !THREAD_ID.test(threadId))) return false;
  if (level !== undefined && level !== "time-sensitive") return false;
  if (typeof alert !== "object" || alert === null || Array.isArray(alert)) return false;
  const { title, body: text, ...alertRest } = alert as Record<string, unknown>;
  return Object.keys(alertRest).length === 0 && title === PLACEHOLDER_TITLE && typeof text === "string" && PLACEHOLDER_BODIES.includes(text);
};

export const sendPush = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  if (who.clientId !== DESKTOP_CLIENT) return forbidden("only a Mac sends pushes");
  const { APNS_PRIVATE_KEY: privateKey, APNS_KEY_ID: keyId, APNS_TEAM_ID: teamId } = ctx.env;
  if (privateKey === undefined || privateKey.trim() === "" || keyId === undefined || keyId.trim() === "" || teamId === undefined || teamId.trim() === "") {
    return json(503, { error: "push_unavailable" });
  }
  const body = await bodyOf(ctx);
  if (body instanceof Response) return body;
  const { hostId, token, priority, collapseId, payload } = body;
  if (typeof hostId !== "string" || !HOST_ID.test(hostId)) return bad("hostId is malformed");
  if (typeof token !== "string" || !TOKEN.test(token)) return bad("token must be the APNs device token (hex)");
  if (priority !== undefined && priority !== 5 && priority !== 10) return bad("priority is 5 or 10");
  if (collapseId !== undefined && (typeof collapseId !== "string" || !COLLAPSE_ID.test(collapseId))) return bad("collapseId is malformed");
  if (typeof payload !== "string" || new TextEncoder().encode(payload).byteLength > PUSH_PAYLOAD_MAX) return bad("payload must be a JSON string of up to 4096 bytes");
  if (!contentFree(payload)) return bad("payload must be Aftermath's placeholder alert and a sealed envelope");

  if (await limited(ctx.env.PUSH_ACCOUNT_LIMITER, `push:${who.sub}`)) return tooMany();
  const hash = await tokenHash(token);
  const { results: rows } = await ctx.env.DB.prepare("SELECT token_hash, token, account_id, host_ids_json FROM push_devices WHERE token_hash = ?").bind(hash).all<DeviceRow>();
  let device: DeviceRow | undefined;
  for (const row of rows) if (device === undefined && (await mayNotify(ctx, who.sub, hostId, row))) device = row;
  if (device === undefined) return forbidden("this device is not this account's");
  if (await limited(ctx.env.PUSH_DEVICE_LIMITER, `push-device:${hash}`)) return tooMany();

  const apns = { teamId: teamId.trim(), keyId: keyId.trim(), privateKey };
  let auth: string;
  try {
    auth = await providerToken(apns, ctx.nowS);
  } catch {
    return json(503, { error: "push_unavailable" });
  }
  let status = 0;
  let reason: string | undefined;
  try {
    const answer = await ctx.fetch(`${APNS_PRODUCTION}/3/device/${device.token}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${auth}`,
        "content-type": "application/json",
        "apns-topic": ctx.env.APNS_TOPIC?.trim() || APNS_TOPIC_DEFAULT,
        "apns-push-type": "alert",
        "apns-priority": String(priority ?? 10),
        ...(typeof collapseId === "string" ? { "apns-collapse-id": collapseId } : {}),
      },
      body: payload,
    });
    status = answer.status;
    const parsed = (await answer.json().catch(() => null)) as { reason?: unknown } | null;
    reason = typeof parsed?.reason === "string" ? parsed.reason : undefined;
  } catch {
    return json(502, { error: "apns_unreachable" });
  }
  if (status === 403 && reason === "ExpiredProviderToken") provider = undefined;
  const gone = status === 410 || (status === 400 && GONE_REASONS.has(reason ?? ""));
  // Dead for Apple is dead for every account that registered it.
  if (gone) await ctx.env.DB.prepare("DELETE FROM push_devices WHERE token_hash = ?").bind(hash).run();
  return json(200, { status: gone ? 410 : status, ...(reason === undefined ? {} : { reason }) });
};
