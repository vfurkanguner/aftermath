import { hostAddresses } from "./cloud/setup.js";
import type { Ctx } from "./context.js";
import { json } from "./http.js";
import { DESKTOP_CLIENT } from "./clients.js";
import { bearer, unauthorized } from "./oidc.js";

/*
 * The account directory (spec: "Directory"): which Macs belong to an account, with their public
 * Noise key and routes. Public keys and routes only; a Mac writes only its own row.
 *
 * - `GET /directory/macs`: the account's Macs refreshed in the last 30 days.
 * - `PUT /directory/macs/<hostId>`: `{ name, noisePub, routes }`. The first write binds `hostId` to
 *   the token's account; another account cannot overwrite it (403) until the row has gone 30 days
 *   unrefreshed (then it is out of every list and free again; the daily cleanup deletes it).
 * - `DELETE /directory/macs/<hostId>`: the account's own row only (404 otherwise).
 *
 * Relay (AFT-546): a Mac may add `relayAccess`, the account ids (besides its own) its relay room
 * admits: its paired devices' and invited guests' verified accounts. Each listed Mac carries
 * `relay: { url }`, where devices reach its room (`RELAY_URL`, else this Worker), so moving the
 * relay elsewhere changes no app.
 *
 * Aftermath Cloud hosts are listed too, for their owner and for the members of their team: they
 * write no row (they sign in to no account), the control plane knows their address and the key they
 * reported (`cloud/hosts.ts`).
 */

export const MAC_STALE_S = 30 * 24 * 60 * 60;
export const MACS_PER_ACCOUNT = 50;
const HOST_ID = /^[A-Za-z0-9_-]{8,128}$/;
export const NOISE_PUB = /^[A-Za-z0-9+/_-]{40,100}={0,2}$/;
const NAME_MAX = 100;
const ROUTES_JSON_MAX = 8192;
const ROUTES_MAX = 32;
const BODY_MAX = 16384;
export const RELAY_ACCESS_MAX = 200;
const ACCOUNT_ID = /^[A-Za-z0-9_.:@-]{1,200}$/;

interface MacRow {
  host_id: string;
  name: string;
  noise_pub: string;
  routes_json: string;
  updated_at: number;
}

const view = (row: MacRow, relayUrl: string) => ({
  hostId: row.host_id,
  name: row.name,
  noisePub: row.noise_pub,
  routes: JSON.parse(row.routes_json) as unknown,
  updatedAt: row.updated_at,
  relay: { url: relayUrl },
});

/** Where devices reach relay rooms: `RELAY_URL` (our own relay service), else this Worker. */
export const relayUrlOf = (ctx: Ctx): string => (ctx.env.RELAY_URL?.trim() ? ctx.env.RELAY_URL.trim().replace(/\/+$/, "") : ctx.issuer);

export const listMacs = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const { results } = await ctx.env.DB.prepare(
    "SELECT host_id, name, noise_pub, routes_json, updated_at FROM macs WHERE account_id = ? AND updated_at > ? ORDER BY updated_at DESC",
  )
    .bind(who.sub, ctx.nowS - MAC_STALE_S)
    .all<MacRow>();
  const relayUrl = relayUrlOf(ctx);
  const cloud = await ctx.env.DB.prepare(
    `SELECT h.id AS host_id, h.name, h.noise_pub, h.public_host, COALESCE(h.last_seen_at, h.created_at) AS updated_at FROM cloud_hosts h
     LEFT JOIN team_members m ON h.owner_kind = 'team' AND m.team_id = h.owner_id AND m.account_id = ?
     WHERE ((h.owner_kind = 'account' AND h.owner_id = ?) OR m.account_id IS NOT NULL)
       AND h.noise_pub IS NOT NULL AND h.public_host IS NOT NULL AND h.state NOT IN ('failed', 'removing') ORDER BY h.created_at`,
  )
    .bind(who.sub, who.sub)
    .all<Omit<MacRow, "routes_json"> & { public_host: string }>();
  const hosts = cloud.results.map((row) => ({ ...row, routes_json: JSON.stringify(hostAddresses(ctx.env, row.public_host).map((address) => `wss://${address}/noise?kind=cloud`)) }));
  return json(200, { macs: [...results, ...hosts].map((row) => view(row, relayUrl)) });
};

type Parsed = { ok: true; name: string; noisePub: string; routesJson: string; relayAccessJson: string } | { ok: false; message: string };

const parseMac = (body: unknown): Parsed => {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, message: "send a JSON object" };
  const { name, noisePub, routes, relayAccess } = body as Record<string, unknown>;
  if (typeof name !== "string" || name.trim() === "" || name.length > NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) return { ok: false, message: "name is required (up to 100 characters)" };
  if (typeof noisePub !== "string" || !NOISE_PUB.test(noisePub)) return { ok: false, message: "noisePub must be a base64 public key" };
  if (!Array.isArray(routes) || routes.length > ROUTES_MAX) return { ok: false, message: "routes must be a list (up to 32)" };
  const routesJson = JSON.stringify(routes);
  if (routesJson.length > ROUTES_JSON_MAX) return { ok: false, message: "routes are too long" };
  const access = relayAccess ?? [];
  if (!Array.isArray(access) || access.length > RELAY_ACCESS_MAX || !access.every((a) => typeof a === "string" && ACCOUNT_ID.test(a))) {
    return { ok: false, message: "relayAccess must be a list of account ids (up to 200)" };
  }
  return { ok: true, name: name.trim(), noisePub, routesJson, relayAccessJson: JSON.stringify([...new Set(access as string[])].sort()) };
};

/** Only a Mac writes the directory: a phone's token reads it, and never replaces a Mac's key or routes. */
const notAMac = (): Response => json(403, { error: "forbidden", error_description: "only the desktop app writes the directory" });

export const putMac = async (ctx: Ctx, hostId: string): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  if (who.clientId !== DESKTOP_CLIENT) return notAMac();
  if (!HOST_ID.test(hostId)) return json(400, { error: "invalid_request", error_description: "hostId is malformed" });
  const text = await ctx.request.text().catch(() => "");
  if (text.length > BODY_MAX) return json(413, { error: "invalid_request", error_description: "body too large" });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  const mac = parseMac(body);
  if (!mac.ok) return json(400, { error: "invalid_request", error_description: mac.message });

  const db = ctx.env.DB;
  const staleBefore = ctx.nowS - MAC_STALE_S;
  const owned = await db.prepare("SELECT account_id, updated_at FROM macs WHERE host_id = ?").bind(hostId).first<{ account_id: string; updated_at: number }>();
  if (owned === null || owned.account_id !== who.sub) {
    const count = await db.prepare("SELECT COUNT(*) AS n FROM macs WHERE account_id = ? AND updated_at > ?").bind(who.sub, staleBefore).first<{ n: number }>();
    if ((count?.n ?? 0) >= MACS_PER_ACCOUNT) return json(409, { error: "too_many_macs" });
  }
  const written = await db
    .prepare(
      `INSERT INTO macs (host_id, account_id, name, noise_pub, routes_json, relay_access_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (host_id) DO UPDATE SET account_id = excluded.account_id, name = excluded.name, noise_pub = excluded.noise_pub,
         routes_json = excluded.routes_json, relay_access_json = excluded.relay_access_json, updated_at = excluded.updated_at
       WHERE macs.account_id = excluded.account_id OR macs.updated_at <= ?`,
    )
    .bind(hostId, who.sub, mac.name, mac.noisePub, mac.routesJson, mac.relayAccessJson, ctx.nowS, staleBefore)
    .run();
  if (written.meta.changes !== 1) return json(403, { error: "forbidden", error_description: "this Mac belongs to another account" });
  return json(200, { mac: { hostId, name: mac.name, noisePub: mac.noisePub, routes: JSON.parse(mac.routesJson) as unknown, updatedAt: ctx.nowS, relay: { url: relayUrlOf(ctx) } } });
};

export const deleteMac = async (ctx: Ctx, hostId: string): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  if (who.clientId !== DESKTOP_CLIENT) return notAMac();
  if (!HOST_ID.test(hostId)) return json(404, { error: "not_found" });
  const removed = await ctx.env.DB.prepare("DELETE FROM macs WHERE host_id = ? AND account_id = ?").bind(hostId, who.sub).run();
  return removed.meta.changes === 1 ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } }) : json(404, { error: "not_found" });
};
