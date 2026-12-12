import { lookup } from "node:dns/promises";
import { isIP, type Socket, connect } from "node:net";
import type { Duplex } from "node:stream";
import { DIRECT_NOISE_PATH, DIRECT_WS_MAX_PAYLOAD, REMOTE_DIAL_TIMEOUT_MS } from "@aftermath/contracts";
import WebSocket, { createWebSocketStream } from "ws";
import { Context, Data, Effect, Exit, Layer, Scope } from "effect";

/*
 * The client's dial seam (remote-access spec, "The relay seam and its encryption rule"):
 *
 *   renderer ⇄ client server (proxy, signs) ⇄ HTTP/WS ⇄ [encryption: none on LAN v1] ⇄ RemoteDialer ⇄ … ⇄ RemoteAcceptor ⇄ host
 *
 * Two route kinds, both a plain TCP dial: `lan` and `tailnet` (Tailscale spec: a tailnet literal or
 * MagicDNS name, also encrypted by WireGuard). The kind drives the dial order and the window's chip.
 * Noise spec (2026-12-07): the link wraps every dialed socket in Noise IK (`noise-duplex.ts`
 * `initiate`) before any HTTP, on both kinds; the dialer itself stays plain TCP.
 * A later `relay` route (`{ kind: "relay", url, hostId }`) must return `EncryptedDuplex`, whose only
 * constructor is `initiate`, so plaintext over a relay does not compile:
 *
 *   type RemoteRoute = LanRoute | { kind: "relay"; url: string; hostId: string }  // relay: later
 *   dial(route: RelayRoute): Effect<EncryptedDuplex, DialError, Scope>
 *
 * The LAN listener binds IPv4 only (`0.0.0.0`), while a host's mDNS name also resolves to IPv6
 * (Task 4 note M13): a name is resolved to every address, IPv4 first, and each is tried in turn.
 */

export interface LanRoute {
  readonly kind: "lan";
  /** An IPv4/IPv6 literal or a host name (resolved, IPv4 first). */
  readonly address: string;
  readonly port: number;
}
/** Tailscale spec: a 100.x / fd7a: literal or a MagicDNS name, learned from the host or paired over. */
export interface TailnetRoute {
  readonly kind: "tailnet";
  readonly address: string;
  readonly port: number;
}
/**
 * Cloud 2: a cloud host's or own server's public endpoint (`wss://address:port/noise`; plain `ws` to
 * a loopback address only, for the local fake host). The WebSocket is transport only: the link runs
 * Noise IK over it with the host's pinned static, as on the other kinds.
 */
export interface DirectRoute {
  readonly kind: "direct";
  readonly address: string;
  readonly port: number;
}
export type RemoteRoute = LanRoute | TailnetRoute | DirectRoute;

/** The only duplex a relay route may return (relay phase): made by `noise-duplex.ts` `initiate` alone. */
export type { EncryptedDuplex } from "./noise-duplex.js";

export class DialError extends Data.TaggedError("DialError")<{ readonly reason: "unresolved" | "refused" | "timeout" }> {}

export interface RemoteDialerShape {
  /** A connected duplex to the route; destroyed when the scope closes. */
  readonly dial: (route: RemoteRoute) => Effect.Effect<Duplex, DialError, Scope.Scope>;
}
export class RemoteDialer extends Context.Service<RemoteDialer, RemoteDialerShape>()("aftermath/RemoteDialer") {}

const IPV4 = 4;

/** Every address to try for `address`, IPv4 first (a literal is itself). */
const candidates = async (address: string): Promise<string[]> => {
  if (isIP(address) !== 0) return [address];
  const all = await lookup(address, { all: true }).catch(() => []);
  const v4 = all.filter((a) => a.family === IPV4).map((a) => a.address);
  const v6 = all.filter((a) => a.family !== IPV4).map((a) => a.address);
  return [...new Set([...v4, ...v6])];
};

const connectOne = (host: string, port: number, deadline: number): Promise<Socket | undefined> =>
  new Promise((resolve) => {
    const socket = connect({ host, port });
    const left = Math.max(0, deadline - Date.now());
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(undefined);
    }, left);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(socket);
    });
    socket.once("error", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(undefined);
    });
  });

/** Dials `route` (each address in turn) within `REMOTE_DIAL_TIMEOUT_MS`; the promise form the proxy's sockets use. */
export const dialLan = async (route: LanRoute | TailnetRoute): Promise<Socket> => {
  const deadline = Date.now() + REMOTE_DIAL_TIMEOUT_MS;
  const hosts = await candidates(route.address);
  if (hosts.length === 0) throw new DialError({ reason: "unresolved" });
  for (const host of hosts) {
    if (Date.now() >= deadline) throw new DialError({ reason: "timeout" });
    const socket = await connectOne(host, route.port, deadline);
    if (socket !== undefined) return socket;
  }
  throw new DialError({ reason: Date.now() >= deadline ? "timeout" : "refused" });
};

const LOOPBACKS = new Set(["127.0.0.1", "::1", "localhost"]);
/** The URL a direct route dials: `wss`, or `ws` to a loopback address (the local fake cloud host). */
export const directUrl = (route: DirectRoute): string => {
  const host = route.address.includes(":") ? `[${route.address}]` : route.address;
  return `${LOOPBACKS.has(route.address) ? "ws" : "wss"}://${host}:${route.port}${DIRECT_NOISE_PATH}`;
};

const OS_REASONS: Record<string, DialError["reason"]> = { ENOTFOUND: "unresolved", EAI_AGAIN: "unresolved", ETIMEDOUT: "timeout" };

/** Opens the direct route's WebSocket within `REMOTE_DIAL_TIMEOUT_MS`; its duplex (binary frames). */
export const dialDirect = (route: DirectRoute): Promise<Duplex> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(directUrl(route), { handshakeTimeout: REMOTE_DIAL_TIMEOUT_MS, perMessageDeflate: false, maxPayload: DIRECT_WS_MAX_PAYLOAD });
    const fail = (reason: DialError["reason"]) => {
      ws.removeAllListeners();
      ws.on("error", () => undefined);
      ws.terminate();
      reject(new DialError({ reason }));
    };
    ws.once("error", (e: NodeJS.ErrnoException) => fail(OS_REASONS[e.code ?? ""] ?? (/timed out/i.test(e.message) ? "timeout" : "refused")));
    ws.once("unexpected-response", () => fail("refused"));
    ws.once("open", () => {
      ws.removeAllListeners("error");
      const duplex = createWebSocketStream(ws);
      duplex.on("error", () => duplex.destroy());
      resolve(duplex);
    });
  });

/** Dials any route kind: TCP for the LAN and the tailnet, a WebSocket for a direct route. */
export const dialRoute = (route: RemoteRoute): Promise<Duplex> => (route.kind === "direct" ? dialDirect(route) : dialLan(route));

/** The dialer: plain TCP on the LAN or the tailnet; a WebSocket to a direct route (Cloud 2). */
export const LanTcpDialer: RemoteDialerShape = {
  dial: (route) =>
    Effect.acquireRelease(
      Effect.tryPromise({
        try: () => dialRoute(route),
        catch: (e) => (e instanceof DialError ? e : new DialError({ reason: "refused" })),
      }),
      (socket) => Effect.sync(() => socket.destroy()),
    ),
};

export const lanTcpDialerLayer = Layer.succeed(RemoteDialer, LanTcpDialer);

/** A dialed duplex whose scope closes when the duplex does (for sockets Node's HTTP stack owns). */
export const dialDetached = (dialer: RemoteDialerShape, route: RemoteRoute): Promise<Duplex> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const exit = yield* Effect.exit(dialer.dial(route).pipe(Scope.provide(scope)));
      if (Exit.isFailure(exit)) {
        yield* Scope.close(scope, Exit.void);
        return yield* Effect.failCause(exit.cause);
      }
      const duplex = exit.value;
      duplex.once("close", () => Effect.runFork(Scope.close(scope, Exit.void)));
      return duplex;
    }),
  );
