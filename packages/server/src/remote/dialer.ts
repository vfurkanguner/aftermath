import { lookup } from "node:dns/promises";
import { isIP, type Socket, connect } from "node:net";
import type { Duplex } from "node:stream";
import { REMOTE_DIAL_TIMEOUT_MS } from "@aftermath/contracts";
import { Context, Data, Effect, Exit, Layer, Scope } from "effect";

/*
 * The client's dial seam (remote-access spec, "The relay seam and its encryption rule"):
 *
 *   renderer ⇄ client server (proxy, signs) ⇄ HTTP/WS ⇄ [encryption: none on LAN v1] ⇄ RemoteDialer ⇄ … ⇄ RemoteAcceptor ⇄ host
 *
 * Two route kinds, both a plain TCP dial: `lan` (owner: "Yerel ağda şifresiz bağlantı olur.") and
 * `tailnet` (Tailscale spec: a tailnet literal or MagicDNS name, encrypted by WireGuard, by the
 * network, not by Aftermath). The kind drives the dial order and the window's chip.
 * A later `relay` route (`{ kind: "relay", url, hostId }`) must wrap its duplex in end-to-end
 * encryption between the paired keys; its dial result is `EncryptedDuplex`, a branded type no v1
 * code can construct, so plaintext over a relay does not compile:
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
export type RemoteRoute = LanRoute | TailnetRoute;

declare const encrypted: unique symbol;
/** The only duplex a relay route may return (relay phase): constructed by its encryption layer alone. */
export type EncryptedDuplex = Duplex & { readonly [encrypted]: true };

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
export const dialLan = async (route: RemoteRoute): Promise<Socket> => {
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

/** The dialer: plain TCP, on the LAN or the tailnet. */
export const LanTcpDialer: RemoteDialerShape = {
  dial: (route) =>
    Effect.acquireRelease(
      Effect.tryPromise({
        try: () => dialLan(route),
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
