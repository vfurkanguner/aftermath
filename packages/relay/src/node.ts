import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { type WebSocket, WebSocketServer } from "ws";
import { RELAY_CLOSE, RELAY_CONNECTS_PER_ACCOUNT_PER_MINUTE, RELAY_KEY, RELAY_MAX_MESSAGE, RELAY_PATH_PREFIX, RELAY_SID, relayHostIdOf } from "./protocol.ts";
import { type Admission, type Attachment, emptyCounters, makeRoom, type RelayCounters, type RelaySocket, type Room } from "./room.ts";
import { ticketClaims } from "./ticket.ts";

/*
 * The relay as a small standalone Node service (our own VPS, or the e2e tests): the same room logic
 * as the Durable Object, one room per host id in memory. Tickets are checked against the auth
 * Worker's public keys (`main.ts` fetches `/jwks`). Per account: at most
 * `RELAY_CONNECTS_PER_ACCOUNT_PER_MINUTE` ticketed connects a minute. Plain HTTP: put TLS in front
 * (Caddy, as on the cloud hosts), or pass `tls` to `startRelayServer`'s caller-made server.
 *
 * `GET /healthz` answers 200; `GET /stats` the counters and presence, when `statsToken` is given
 * and sent as a bearer.
 */

export interface RelayServerOptions {
  readonly host?: string;
  readonly port: number;
  /** A ticket's signature check: its payload, or null (`jwksVerifier`). */
  readonly verify: (token: string) => Promise<Record<string, unknown> | null>;
  readonly now?: () => number;
  readonly statsToken?: string | undefined;
  readonly limits?: { readonly maxSessions?: number; readonly byteCap?: number; readonly pairTimeoutMs?: number; readonly connectsPerMinute?: number };
}

export interface RelayServer {
  readonly port: number;
  readonly counters: RelayCounters;
  readonly rooms: Map<string, Room>;
  close(): Promise<void>;
}

const ATTACHMENT = Symbol("relay-attachment");
type Tagged = WebSocket & { [ATTACHMENT]?: Attachment };

export const startRelayServer = async (o: RelayServerOptions): Promise<RelayServer> => {
  const now = o.now ?? Date.now;
  const counters = emptyCounters();
  const sockets = new Map<string, Set<Tagged>>();
  const rooms = new Map<string, Room>();
  const connects = new Map<string, number[]>();

  const wrap = (ws: Tagged): RelaySocket => ({
    send: (data) => {
      if (ws.readyState === ws.OPEN) ws.send(data);
    },
    close: (code, reason) => {
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) ws.close(code, reason);
    },
    attachment: () => ws[ATTACHMENT] ?? null,
    setAttachment: (value) => {
      ws[ATTACHMENT] = value;
    },
  });
  const wrapped = new WeakMap<Tagged, RelaySocket>();
  const socketOf = (ws: Tagged) => {
    let s = wrapped.get(ws);
    if (s === undefined) {
      s = wrap(ws);
      wrapped.set(ws, s);
    }
    return s;
  };

  const roomOf = (hostId: string): Room => {
    let room = rooms.get(hostId);
    if (room === undefined) {
      const set = new Set<Tagged>();
      sockets.set(hostId, set);
      room = makeRoom({ sockets: () => [...set].map(socketOf), now, counters, limits: o.limits });
      rooms.set(hostId, room);
    }
    return room;
  };

  const allowConnect = (sub: string): boolean => {
    const t = now();
    const recent = (connects.get(sub) ?? []).filter((at) => t - at < 60_000);
    if (recent.length >= (o.limits?.connectsPerMinute ?? RELAY_CONNECTS_PER_ACCOUNT_PER_MINUTE)) {
      connects.set(sub, recent);
      return false;
    }
    recent.push(t);
    connects.set(sub, recent);
    return true;
  };

  const hasPendingSid = (hostId: string, sid: string): boolean => {
    const set = sockets.get(hostId);
    if (set === undefined) return false;
    for (const ws of set) {
      const a = ws[ATTACHMENT];
      if (a?.kind === "client" && !a.paired && a.sid === sid) return true;
    }
    return false;
  };

  const admissionOf = async (url: URL, hostId: string): Promise<Admission | "busy"> => {
    const ticket = url.searchParams.get("ticket");
    if (ticket !== null) {
      const claims = ticketClaims(await o.verify(ticket), hostId, Math.floor(now() / 1000));
      if (claims === null) return { kind: "none" };
      return allowConnect(claims.sub) ? { kind: "ticket", ticket: claims } : "busy";
    }
    const sid = url.searchParams.get("sid");
    const key = url.searchParams.get("key");
    // AFT-554: reject unknown data-socket sids before upgrading or allocating a room.
    return sid !== null && key !== null && RELAY_SID.test(sid) && RELAY_KEY.test(key) && hasPendingSid(hostId, sid) ? { kind: "data", sid, key } : { kind: "none" };
  };

  const wss = new WebSocketServer({ noServer: true, maxPayload: RELAY_MAX_MESSAGE, perMessageDeflate: false });
  const server: Server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
      return;
    }
    if (req.method === "GET" && req.url === "/stats" && o.statsToken !== undefined && req.headers.authorization === `Bearer ${o.statsToken}`) {
      const presence = [...rooms.values()].map((r) => r.presence());
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          ...counters,
          rooms: presence.length,
          hostsOnline: presence.filter((p) => p.hostOnline).length,
          devicesConnected: presence.reduce((n, p) => n + p.paired + p.waiting, 0),
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Anything malformed (a bad escape, a bad URL) is dropped here: nothing an anonymous request
    // sends may throw out of this handler and take the process down.
    let url: URL;
    let hostId: string | null;
    try {
      url = new URL(req.url ?? "/", "http://relay");
      hostId = url.pathname.startsWith(RELAY_PATH_PREFIX) ? relayHostIdOf(url.pathname.slice(RELAY_PATH_PREFIX.length)) : null;
    } catch {
      hostId = null;
      url = new URL("http://relay/");
    }
    if (req.method !== "GET" || hostId === null) {
      socket.destroy();
      return;
    }
    const room = hostId;
    socket.on("error", () => socket.destroy());
    void admissionOf(url, room)
      .catch((): Admission => ({ kind: "none" }))
      .then((admission) => {
        const hostId = room;
        // Not admitted: refused before the upgrade, as the Worker refuses it (no room is made).
        if (admission !== "busy" && admission.kind === "none") {
          counters.refused += 1;
          socket.end("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
          return;
        }
      wss.handleUpgrade(req, socket, head, (raw) => {
        const ws = raw as Tagged;
        if (admission === "busy") {
          counters.refused += 1;
          ws.close(RELAY_CLOSE.busy, "too many connects");
          return;
        }
        const room = roomOf(hostId);
        const set = sockets.get(hostId)!;
        set.add(ws);
        const s = socketOf(ws);
        ws.on("message", (data, isBinary) => {
          const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
          room.message(s, isBinary ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes.toString("utf8"));
        });
        ws.on("error", () => ws.terminate());
        ws.once("close", () => {
          room.close(s);
          set.delete(ws);
          if (set.size === 0) {
            sockets.delete(hostId);
            rooms.delete(hostId);
          }
        });
        room.connect(s, admission);
      });
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port: o.port, host: o.host ?? "0.0.0.0" }, () => {
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : o.port);
    });
  });
  const sweep = setInterval(() => {
    for (const room of rooms.values()) room.sweep();
  }, 5_000);
  sweep.unref();

  return {
    port,
    counters,
    rooms,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(sweep);
        for (const set of sockets.values()) for (const ws of set) ws.terminate();
        wss.close();
        server.close(() => resolve());
      }),
  };
};
