import {
  type Admission,
  type Attachment,
  emptyCounters,
  makeRoom,
  RELAY_AUDIENCE_PREFIX,
  RELAY_HOST_ID,
  RELAY_KEY,
  RELAY_SID,
  relayHostIdOf,
  RELAY_TICKET_TTL_S,
  RELAY_TICKET_TYP,
  type RelayCounters,
  type RelaySocket,
  type Room,
  ticketClaims,
} from "../../../packages/relay/src/index.ts";
import { DESKTOP_CLIENT } from "./clients.js";
import type { Ctx } from "./context.js";
import { MAC_STALE_S, relayUrlOf } from "./directory.js";
import type { Env } from "./env.js";
import { clientIp, json, notFound } from "./http.js";
import { signJwt, verifyJwt } from "./jose.js";
import { bearer, unauthorized } from "./oidc.js";

/*
 * The relay on the auth Worker (AFT-546): the first host of the shared relay protocol
 * (`packages/relay`), one Durable Object per host Mac.
 *
 * - `POST /relay/ticket` `{ hostId, role }` with an access token: a ticket for one minute.
 *   `host`: the desktop app of the account that owns the Mac's directory row. `client`: that same
 *   account, or one the Mac listed in its row's `relayAccess` (paired devices, invited guests).
 *   Anyone else: 403, and the room never hears of them. Per account: `RELAY_LIMITER`.
 * - `GET /relay/<hostId>?ticket=…` (or `?sid=&key=`, the Mac's data socket): the WebSocket upgrade.
 *   A ticket is checked here, before the Durable Object is touched, so strangers cost no object
 *   request; the object gets the verified claims only. A data socket carries no ticket: its sid and
 *   key must have their shapes, its IP is limited (`RELAY_LIMITER`, `relay-data:<ip>`), and the host
 *   id must have a live directory row, so no object is ever made for an id nobody wrote.
 * - `GET /relay/<hostId>/stats` with the owner's access token: the room's counters and presence.
 *
 * The object uses the WebSocket Hibernation API: the Mac's idle control socket bills no duration.
 * All room state sits in the sockets' attachments (`serializeAttachment`), each forwarding socket's
 * message and byte counts included; when a socket closes its counts are added to the object's
 * stored totals, and each admission is added as it happens (a refused socket writes nothing; refusals
 * are counted in memory only). Nothing else is stored: the
 * bytes are Noise ciphertext and pass straight through.
 */

const ROOM = /^\/relay\/([^/]+)$/;
const STATS = /^\/relay\/([^/]+)\/stats$/;
const ADMISSION_HEADER = "x-aftermath-relay-admission";

interface MacAccess {
  account_id: string;
  relay_access_json: string;
}

const relayUnavailable = (): Response => json(503, { error: "temporarily_unavailable", error_description: "the relay is not set up here" });

export const mintTicket = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const limiter = ctx.env.RELAY_LIMITER;
  if (limiter !== undefined && !(await limiter.limit({ key: `relay:${who.sub}` })).success) {
    return json(429, { error: "temporarily_unavailable", error_description: "too many relay tickets" }, { "retry-after": "60" });
  }
  const body = (await ctx.request.json().catch(() => null)) as { hostId?: unknown; role?: unknown } | null;
  const hostId = body?.hostId;
  const role = body?.role;
  if (typeof hostId !== "string" || !RELAY_HOST_ID.test(hostId) || (role !== "host" && role !== "client")) {
    return json(400, { error: "invalid_request", error_description: "send { hostId, role: host | client }" });
  }
  const mac = await ctx.env.DB.prepare("SELECT account_id, relay_access_json FROM macs WHERE host_id = ? AND updated_at > ?")
    .bind(hostId, ctx.nowS - 30 * 24 * 60 * 60)
    .first<MacAccess>();
  const owner = mac !== null && mac.account_id === who.sub;
  const listed = mac !== null && (JSON.parse(mac.relay_access_json) as string[]).includes(who.sub);
  const allowed = role === "host" ? owner && who.clientId === DESKTOP_CLIENT : owner || listed;
  // One answer for "no such Mac" and "not yours": nothing tells a stranger which host ids exist.
  if (!allowed) return json(403, { error: "forbidden", error_description: "this account may not reach that Mac" });
  const ticket = await signJwt(ctx.keys, RELAY_TICKET_TYP, {
    iss: ctx.issuer,
    aud: `${RELAY_AUDIENCE_PREFIX}${hostId}`,
    sub: who.sub,
    role,
    iat: ctx.nowS,
    exp: ctx.nowS + RELAY_TICKET_TTL_S,
  });
  return json(200, { ticket, expiresIn: RELAY_TICKET_TTL_S, url: relayUrlOf(ctx) });
};

const decodeHostId = relayHostIdOf;

/** A Mac with a live directory row: no room (no Durable Object) is ever made for an id nobody wrote. */
const liveMac = async (ctx: Ctx, hostId: string): Promise<boolean> =>
  (await ctx.env.DB.prepare("SELECT 1 AS ok FROM macs WHERE host_id = ? AND updated_at > ?").bind(hostId, ctx.nowS - MAC_STALE_S).first<{ ok: number }>()) !== null;

const roomStub = (env: Env, hostId: string) => env.RELAY!.get(env.RELAY!.idFromName(hostId));

export const relayRoute = async (ctx: Ctx): Promise<Response | null> => {
  const { pathname } = ctx.url;
  const method = ctx.request.method;
  if (pathname === "/relay/ticket" && method === "POST") return ctx.env.RELAY === undefined ? relayUnavailable() : mintTicket(ctx);
  const stats = STATS.exec(pathname);
  if (stats !== null && method === "GET") {
    const hostId = decodeHostId(stats[1]!);
    const who = await bearer(ctx);
    if (who === null) return unauthorized();
    if (hostId === null) return notFound();
    const mac = await ctx.env.DB.prepare("SELECT account_id FROM macs WHERE host_id = ?").bind(hostId).first<{ account_id: string }>();
    if (mac === null || mac.account_id !== who.sub) return notFound();
    if (ctx.env.RELAY === undefined) return relayUnavailable();
    return roomStub(ctx.env, hostId).fetch(new Request(`https://relay.internal/stats`));
  }
  const room = ROOM.exec(pathname);
  if (room === null || pathname === "/relay/ticket") return null;
  if (method !== "GET" || ctx.request.headers.get("upgrade")?.toLowerCase() !== "websocket") return json(426, { error: "upgrade_required" });
  const hostId = decodeHostId(room[1]!);
  if (hostId === null) return notFound();
  if (ctx.env.RELAY === undefined) return relayUnavailable();
  const token = ctx.url.searchParams.get("ticket");
  let admission: Admission;
  if (token !== null) {
    const claims = ticketClaims(await verifyJwt(ctx.keys, token, RELAY_TICKET_TYP, ctx.nowS), hostId, ctx.nowS);
    // A stranger never reaches the object (a ticket is only minted for a live Mac's room).
    if (claims === null) return unauthorized();
    // AFT-554: bound connects per account on upgrade too so one 60 s ticket cannot churn sessions.
    const limiter = ctx.env.RELAY_LIMITER;
    if (limiter !== undefined && !(await limiter.limit({ key: `relay-connect:${claims.sub}` })).success) {
      return json(429, { error: "temporarily_unavailable" }, { "retry-after": "60" });
    }
    admission = { kind: "ticket", ticket: claims };
  } else {
    // The Mac's data socket carries no ticket (its one-time key came over its admitted control
    // socket), so before the object is asked: the key's shape, a per-IP limit, and a live Mac.
    const sid = ctx.url.searchParams.get("sid");
    const key = ctx.url.searchParams.get("key");
    if (sid === null || key === null || !RELAY_SID.test(sid) || !RELAY_KEY.test(key)) return unauthorized();
    const limiter = ctx.env.RELAY_LIMITER;
    if (limiter !== undefined && !(await limiter.limit({ key: `relay-data:${clientIp(ctx.request)}` })).success) {
      return json(429, { error: "temporarily_unavailable" }, { "retry-after": "60" });
    }
    if (!(await liveMac(ctx, hostId))) return unauthorized();
    admission = { kind: "data", sid, key };
  }
  const headers = new Headers(ctx.request.headers);
  headers.set(ADMISSION_HEADER, JSON.stringify(admission));
  return roomStub(ctx.env, hostId).fetch(new Request(`https://relay.internal/room`, { method: "GET", headers }));
};

// ---- the Durable Object ---------------------------------------------------------------------

/** The Hibernation API surface the object uses (`DurableObjectState`, `WebSocket`): no workers-types needed. */
export interface HibernatingSocket {
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}
export interface RelayObjectState {
  acceptWebSocket(ws: HibernatingSocket, tags?: string[]): void;
  getWebSockets(tag?: string): HibernatingSocket[];
  storage: { get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void> };
}

// AFT-554: memoize wrappers per underlying HibernatingSocket so room.close() compares true
// socket identity even while the closing socket is still listed in state.getWebSockets().
const wrappedSockets = new WeakMap<HibernatingSocket, RelaySocket>();

const asSocket = (ws: HibernatingSocket): RelaySocket => {
  let socket = wrappedSockets.get(ws);
  if (socket !== undefined) return socket;
  socket = {
    send: (data) => {
      try {
        ws.send(data);
      } catch {
        // Closed under us: its close event follows.
      }
    },
    close: (code, reason) => {
      try {
        ws.close(code, reason);
      } catch {
        // Already closed.
      }
    },
    attachment: () => (ws.deserializeAttachment() as Attachment | null | undefined) ?? null,
    setAttachment: (value) => ws.serializeAttachment(value),
  };
  wrappedSockets.set(ws, socket);
  return socket;
};

export class RelayObject {
  /** Tests swap it: Node's `Response` refuses status 101. */
  static upgradeResponse = (client: unknown): Response => new Response(null, { status: 101, webSocket: client } as ResponseInit);
  /** Tests swap it for a fake pair; in the Worker, the runtime's `WebSocketPair`. */
  static newPair = (): [unknown, HibernatingSocket] => {
    const pair = new (globalThis as unknown as { WebSocketPair: new () => Record<0 | 1, unknown> }).WebSocketPair();
    return [pair[0], pair[1] as HibernatingSocket];
  };

  private readonly state: RelayObjectState;
  private readonly counters: RelayCounters = emptyCounters();
  private readonly room: Room;

  constructor(state: RelayObjectState, _env: unknown) {
    this.state = state;
    this.room = makeRoom({ sockets: () => this.state.getWebSockets().map(asSocket), now: () => Date.now(), counters: this.counters });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/stats") {
      const stored = (await this.state.storage.get<RelayCounters>("counters")) ?? emptyCounters();
      const live = this.room.live();
      const presence = this.room.presence();
      return json(200, {
        ...stored,
        messages: stored.messages + live.messages,
        bytes: stored.bytes + live.bytes,
        refused: stored.refused + this.counters.refused,
        ...presence,
        devicesConnected: presence.paired + presence.waiting,
      });
    }
    let admission: Admission = { kind: "none" };
    try {
      admission = JSON.parse(request.headers.get(ADMISSION_HEADER) ?? "") as Admission;
    } catch {
      // stays none
    }
    const [client, server] = RelayObject.newPair();
    this.state.acceptWebSocket(server);
    this.room.connect(asSocket(server), admission);
    // Only an admitted socket is written down: a refused one costs no storage write.
    if (asSocket(server).attachment() !== null) await this.add({ admitted: 1 });
    return RelayObject.upgradeResponse(client);
  }

  async webSocketMessage(ws: HibernatingSocket, message: string | ArrayBuffer): Promise<void> {
    this.room.message(asSocket(ws), message);
  }

  async webSocketClose(ws: HibernatingSocket): Promise<void> {
    const a = asSocket(ws).attachment();
    this.room.close(asSocket(ws));
    if (a?.kind === "client" || a?.kind === "data") await this.add({ messages: a.messages, bytes: a.bytes });
    // Counted once: the socket is gone from the live sums from here on.
    asSocket(ws).setAttachment({ kind: "data", sid: "", bytes: 0, messages: 0 });
  }

  async webSocketError(ws: HibernatingSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  /** Adds to the stored totals (one storage write per connect and per closed session). */
  private async add(delta: Partial<RelayCounters>): Promise<void> {
    // AFT-554: fold in-memory refusals into storage on the next write instead of discarding them.
    const pendingRefused = this.counters.refused;
    Object.assign(this.counters, emptyCounters());
    const stored = (await this.state.storage.get<RelayCounters>("counters")) ?? emptyCounters();
    await this.state.storage.put("counters", {
      messages: stored.messages + (delta.messages ?? 0),
      bytes: stored.bytes + (delta.bytes ?? 0),
      admitted: stored.admitted + (delta.admitted ?? 0),
      refused: stored.refused + pendingRefused + (delta.refused ?? 0),
    });
  }
}
