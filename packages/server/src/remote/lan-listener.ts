import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  HELLO_CHALLENGE_MAX,
  HELLO_CHALLENGE_PARAM,
  HELLO_PATH,
  HELLO_RATE_PER_SECOND,
  LAN_HEADER_TIMEOUT_MS,
  LAN_PREAUTH_CONNECTIONS_MAX,
  LAN_REQUEST_TIMEOUT_MS,
  LAN_SOCKETS_PER_DEVICE,
  LAN_UNAUTH_IN_FLIGHT_MAX,
  DEVICE_PATH,
  FILES_PATH,
  HEADER_REFUSAL,
  PAIR_PATH,
  REFUSAL_UNPAIRED,
  RPC_PATH,
  TEST_REPORT_PATH,
} from "@aftermath/contracts";
import { NodeHttpServer, NodeHttpServerRequest } from "@effect/platform-node";
import { Context, Duration, Effect, Layer, type Scope, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { RemoteAcceptor } from "./acceptor.js";
import { Caller, remoteCallerOf } from "./caller.js";
import type { HostIdentity } from "./identity.js";
import { hostProofPayload, type RemoteCaller, type Verifier } from "./signing.js";

/*
 * The LAN app (remote-access spec, "What the LAN app serves"): a separate HTTP app on the
 * connections a `RemoteAcceptor` hands it, never the loopback app. The guard runs first on every
 * request and upgrade: `/hello` (the host proof) and `/pair` while the owner holds the window open
 * are the only unsigned routes; everything else must carry a valid device signature (`verifyRequest`)
 * and is then routed with its `RemoteCaller`. Every refusal is a bare 401: no body, no reason. The
 * token guard does not apply here, and `/api/auth/*`, `/auth/*` and the loopback routes are not
 * mounted. Routes beyond `/hello` are added by later tasks.
 *
 * Caps (spec), so a peer without a key can never hold what a paired device needs:
 * - 16 unauthenticated requests in flight (headers in, answer not yet sent); one more is refused;
 * - every unsigned answer (`/hello`, any 401) closes its connection: no keep-alive before auth, and
 *   a refused request's body is never waited for;
 * - a request's headers within 5 s, the whole request within `LAN_REQUEST_TIMEOUT_MS` (Node's own
 *   timeouts, checked every `CONNECTION_CHECK_MS`);
 * - at most 16 idle connections that have not yet carried an authenticated request: a new one evicts
 *   one (never a connection with a request in flight; the oldest of the address holding the most),
 *   so idle, slow-header or churned sockets cannot lock a paired device out;
 * - `/hello` answers at most `HELLO_RATE_PER_SECOND` (each costs a signature);
 * - 8 sockets per device.
 */

/** The caller of a signed request, for the routes behind the guard. */
export class CurrentRemoteCaller extends Context.Service<CurrentRemoteCaller, RemoteCaller>()("aftermath/CurrentRemoteCaller") {}

const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
/** The capability routes: until Task 12 checks each request against the caller's grants, only the owner's devices are served. */
const CAP_PATHS = new Set<string>([FILES_PATH, DEVICE_PATH, TEST_REPORT_PATH]);
/** How often Node checks the header and request timeouts (its default, 30 s, is far too coarse). */
const CONNECTION_CHECK_MS = 250;
/** Upgraded sockets get this long to close before the listener's scope cuts them. */
const SHUTDOWN_GRACE_MS = 100;
const MS_PER_SECOND = 1000;
const CHALLENGE = /^[A-Za-z0-9_-]+$/;
/** Unsigned answers end their connection. */
const CLOSE = { connection: "close" } as const;
const NO_STORE_CLOSE = { "cache-control": "no-store", ...CLOSE } as const;

/** The raw request target's path, before any normalisation. */
const rawPathname = (url: string): string => {
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
};

const unauthorized = () => HttpServerResponse.empty({ status: HTTP_UNAUTHORIZED, headers: CLOSE });

/** Which connections and requests are authenticated, and the caps on the ones that are not. */
interface ConnectionTracker {
  readonly onConnection: (socket: Duplex) => void;
  readonly onRequest: (req: IncomingMessage, res: ServerResponse) => void;
  /** The request arrived with 16 unauthenticated requests already in flight. */
  readonly overCap: (req: IncomingMessage) => boolean;
  /**
   * Binds the request's socket to `deviceId`; false when the socket is another device's or that
   * device already holds its cap of sockets.
   */
  readonly authenticate: (req: IncomingMessage, deviceId: string) => boolean;
  readonly destroyAll: () => void;
}

/**
 * The eviction victim when `LAN_PREAUTH_CONNECTIONS_MAX` idle pre-auth connections exist: never one
 * with a request in flight (its headers are in, it may be mid-verification), and among the rest, the
 * oldest of the source address that holds the most. A flooding host evicts its own connections first.
 */
const victimOf = (idle: ReadonlyArray<Duplex>, addressOf: (s: Duplex) => string): Duplex | undefined => {
  const byAddress = new Map<string, Duplex[]>();
  for (const socket of idle) {
    const address = addressOf(socket);
    const list = byAddress.get(address) ?? [];
    list.push(socket);
    byAddress.set(address, list);
  }
  let worst: Duplex[] | undefined;
  for (const list of byAddress.values()) if (worst === undefined || list.length > worst.length) worst = list;
  return worst?.[0];
};

const makeTracker = (): ConnectionTracker => {
  /** Connections with no authenticated request yet, oldest first. */
  const preAuth = new Set<Duplex>();
  /** Unauthenticated requests in flight on each connection. */
  const busy = new Map<Duplex, number>();
  const deviceOf = new Map<Duplex, string>();
  const perDevice = new Map<string, number>();
  const all = new Set<Duplex>();
  const authed = new WeakSet<IncomingMessage>();
  const refused = new WeakSet<IncomingMessage>();
  let inFlight = 0;
  const addressOf = (socket: Duplex): string => (socket as Socket).remoteAddress ?? "";
  return {
    onConnection: (socket) => {
      const idle = [...preAuth].filter((s) => (busy.get(s) ?? 0) === 0);
      if (idle.length >= LAN_PREAUTH_CONNECTIONS_MAX) {
        const victim = victimOf(idle, addressOf);
        if (victim !== undefined) {
          preAuth.delete(victim);
          victim.destroy();
        }
      }
      preAuth.add(socket);
      all.add(socket);
      socket.once("close", () => {
        all.delete(socket);
        preAuth.delete(socket);
        busy.delete(socket);
        const device = deviceOf.get(socket);
        deviceOf.delete(socket);
        if (device !== undefined) perDevice.set(device, (perDevice.get(device) ?? 1) - 1);
      });
    },
    onRequest: (req, res) => {
      const socket = req.socket;
      inFlight += 1;
      busy.set(socket, (busy.get(socket) ?? 0) + 1);
      if (inFlight > LAN_UNAUTH_IN_FLIGHT_MAX) refused.add(req);
      let counted = true;
      const release = () => {
        if (!counted) return;
        counted = false;
        inFlight -= 1;
        const n = (busy.get(socket) ?? 1) - 1;
        if (n > 0) busy.set(socket, n);
        else busy.delete(socket);
      };
      // An unauthenticated request's connection ends with its answer: flushed first when the answer
      // was sent, at once when it never was.
      res.once("finish", () => {
        if (!authed.has(req)) (socket as Socket).destroySoon();
      });
      res.once("close", () => {
        release();
        if (!authed.has(req) && !res.writableFinished) socket.destroy();
      });
      // Authenticated: no longer an unauthenticated request in flight.
      req.once("aftermath-authenticated", release);
    },
    overCap: (req) => refused.has(req),
    authenticate: (req, deviceId) => {
      const socket = req.socket;
      const current = deviceOf.get(socket);
      if (current === undefined) {
        const held = perDevice.get(deviceId) ?? 0;
        if (held >= LAN_SOCKETS_PER_DEVICE) return false;
        perDevice.set(deviceId, held + 1);
        deviceOf.set(socket, deviceId);
        preAuth.delete(socket);
        // A socket is one device's for its life: another device's request on it is refused.
      } else if (current !== deviceId) return false;
      authed.add(req);
      req.emit("aftermath-authenticated");
      return true;
    },
    destroyAll: () => {
      for (const socket of all) socket.destroy();
    },
  };
};

/** A token bucket: `/hello` answers at most `HELLO_RATE_PER_SECOND`, across all peers. */
const makeHelloBucket = (now: () => number) => {
  let tokens: number = HELLO_RATE_PER_SECOND;
  let at = now();
  return (): boolean => {
    const t = now();
    tokens = Math.min(HELLO_RATE_PER_SECOND, tokens + ((t - at) * HELLO_RATE_PER_SECOND) / MS_PER_SECOND);
    at = t;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
};

/**
 * A Node HTTP server that never listens itself: the acceptor's connections are handed to it.
 * `listen` (called by the Effect adapter) only marks it listening, which also starts Node's
 * connection checks (the header timeout); `address` reports the acceptor's bound port.
 */
const acceptorServer = (address: { readonly host: string; readonly port: number }): Server => {
  const server = createServer({
    headersTimeout: LAN_HEADER_TIMEOUT_MS,
    requestTimeout: LAN_REQUEST_TIMEOUT_MS,
    connectionsCheckingInterval: CONNECTION_CHECK_MS,
  });
  let listening = false;
  const close = server.close.bind(server);
  Object.defineProperty(server, "listening", { get: () => listening });
  server.listen = ((...args: unknown[]) => {
    const done = args.find((a): a is () => void => typeof a === "function");
    listening = true;
    process.nextTick(() => {
      server.emit("listening");
      done?.();
    });
    return server;
  }) as Server["listen"];
  server.address = () => ({ address: address.host, family: "IPv4", port: address.port });
  server.close = ((done?: (error?: Error) => void) => {
    listening = false;
    // Node's own close stops the connection checks and closes idle connections; with no handle it
    // has nothing to unbind, so its callback would report "not running": answered here instead.
    close();
    done?.();
    return server;
  }) as Server["close"];
  return server;
};

const helloRoute = (identity: HostIdentity) =>
  HttpRouter.use((router) =>
    router.add(
      "GET",
      HELLO_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const c = new URL(request.url, "http://lan").searchParams.get(HELLO_CHALLENGE_PARAM);
        if (c === null || c.length === 0 || c.length > HELLO_CHALLENGE_MAX || !CHALLENGE.test(c)) return unauthorized();
        const sig = identity.sign(hostProofPayload(identity.hostId, c)).toString("base64url");
        return HttpServerResponse.jsonUnsafe({ hostId: identity.hostId, sig }, { status: HTTP_OK, headers: NO_STORE_CLOSE });
      }),
    ),
  );

const lanGuard = (verifier: Verifier, tracker: ConnectionTracker, pairingOpen: () => boolean, helloAllowed: () => boolean) =>
  HttpRouter.middleware(
    (effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const incoming = NodeHttpServerRequest.toIncomingMessage(request) as IncomingMessage;
        if (tracker.overCap(incoming)) return unauthorized();
        const path = rawPathname(request.url);
        if (path === HELLO_PATH && request.method === "GET") return helloAllowed() ? yield* effect : unauthorized();
        if (path === PAIR_PATH && pairingOpen()) return yield* effect;
        const caller = yield* verifier.verifyRequest(request.headers, request.method, request.url).pipe(
          Effect.map((c): RemoteCaller | "unpaired" | null => c),
          Effect.catchTag("Unauthorized", (e) => Effect.succeed(e.unpaired === true ? ("unpaired" as const) : null)),
          // A database failure while looking the device up is a refusal too, never a 500 with a body.
          Effect.catchDefect(() => Effect.succeed(null)),
        );
        // An ended device that signed with its own key is told it is unpaired; every other refusal is bare.
        if (caller === "unpaired") return HttpServerResponse.empty({ status: HTTP_UNAUTHORIZED, headers: { ...CLOSE, [HEADER_REFUSAL.toLowerCase()]: REFUSAL_UNPAIRED } });
        if (caller === null) return unauthorized();
        if (!tracker.authenticate(incoming, caller.deviceId)) return unauthorized();
        if (CAP_PATHS.has(path) && !caller.isOwner) return HttpServerResponse.empty({ status: HTTP_NOT_FOUND });
        // `Caller` is what the RPC access guard reads (Task 9): this device's account, never `Local`.
        return yield* effect.pipe(Effect.provideService(CurrentRemoteCaller, caller), Effect.provideService(Caller, remoteCallerOf(caller)));
      }),
    { global: true },
  );

export interface LanListenerConfig {
  readonly acceptor: RemoteAcceptor;
  /** What `address()` reports (the bind host). */
  readonly host: string;
  readonly identity: HostIdentity;
  readonly verifier: Verifier;
  /** `/pair` passes unsigned only while this holds (the owner's pairing window, Task 5). */
  readonly pairingOpen: () => boolean;
  /** The RPC server's WebSocket route; served at `/rpc` for signed devices (absent: no `/rpc`). */
  readonly rpc?: LanRpcRoute | undefined;
  /** The capability routes (`/files`, `/device`, `/test-report`), as the loopback app mounts them (Task 7). */
  readonly capRoutes?: LanCapRoutes | undefined;
  /** The pairing WebSocket (Task 5), served at `/pair`; the guard lets it through only while `pairingOpen()`. */
  readonly pair?: LanRpcRoute | undefined;
}

/** The RPC server's WebSocket upgrade, as `RpcServer.makeProtocolWithHttpEffectWebsocket` makes it. */
/** Route layers registering the capability routes on the LAN app's router. */
export type LanCapRoutes = Layer.Layer<never, never, HttpRouter.HttpRouter>;

export type LanRpcRoute = Effect.Effect<HttpServerResponse.HttpServerResponse, never, Scope.Scope | HttpServerRequest.HttpServerRequest>;

/** Serves the LAN app on the acceptor's connections until the scope closes; then every connection ends. */
export const serveLan = (config: LanListenerConfig): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const tracker = makeTracker();
    const server = acceptorServer({ host: config.host, port: config.acceptor.port });
    server.on("connection", (socket: Socket) => tracker.onConnection(socket));
    // Before the Effect adapter's own listener: every request is counted from its first moment.
    server.on("request", (req: IncomingMessage, res: ServerResponse) => tracker.onRequest(req, res));
    yield* Effect.addFinalizer(() => Effect.sync(() => tracker.destroyAll()));
    const helloAllowed = makeHelloBucket(Date.now);
    const rpc = config.rpc;
    const pair = config.pair;
    const withRpc =
      rpc === undefined
        ? helloRoute(config.identity)
        : Layer.merge(helloRoute(config.identity), HttpRouter.use((router) => router.add("GET", RPC_PATH, rpc)));
    const withPair = pair === undefined ? withRpc : Layer.merge(withRpc, HttpRouter.use((router) => router.add("GET", PAIR_PATH, pair)));
    const routes = config.capRoutes === undefined ? withPair : Layer.merge(withPair, config.capRoutes);
    const app = routes.pipe(Layer.provide(lanGuard(config.verifier, tracker, config.pairingOpen, helloAllowed)));
    const serverLayer = HttpRouter.serve(app, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.provideMerge(
        NodeHttpServer.layer(() => server, {
          port: config.acceptor.port,
          host: config.host,
          gracefulShutdownTimeout: Duration.millis(SHUTDOWN_GRACE_MS),
        }),
      ),
    );
    // A memo map of its own: built with the caller's, `HttpRouter.serve` would reuse the loopback
    // app's router (memoized there), and the LAN requests would be routed through the loopback app.
    yield* Layer.buildWithMemoMap(serverLayer, Layer.makeMemoMapUnsafe(), yield* Effect.scope).pipe(Effect.orDie);
    // Each accepted connection goes to the HTTP server, as a listening server's would.
    yield* Stream.runForEach(config.acceptor.accept, (socket) => Effect.sync(() => server.emit("connection", socket))).pipe(Effect.forkScoped);
  });
