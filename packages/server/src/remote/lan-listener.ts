import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  HELLO_CHALLENGE_MAX,
  HELLO_CHALLENGE_PARAM,
  HELLO_PATH,
  LAN_HEADER_TIMEOUT_MS,
  LAN_SOCKETS_PER_DEVICE,
  LAN_UNAUTH_IN_FLIGHT_MAX,
  PAIR_PATH,
} from "@aftermath/contracts";
import { NodeHttpServer, NodeHttpServerRequest } from "@effect/platform-node";
import { Context, Duration, Effect, Layer, type Scope, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { RemoteAcceptor } from "./acceptor.js";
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
 * Caps (spec): 16 connections not yet authenticated at once (the 17th is closed at once), a request's
 * headers within 5 s (Node's own `headersTimeout`, checked every `CONNECTION_CHECK_MS`), 8 sockets per
 * device.
 */

/** The caller of a signed request, for the routes behind the guard. */
export class CurrentRemoteCaller extends Context.Service<CurrentRemoteCaller, RemoteCaller>()("aftermath/CurrentRemoteCaller") {}

const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
/** How often Node checks the header timeout (its default, 30 s, would let a slow header live 35 s). */
const CONNECTION_CHECK_MS = 250;
/** Upgraded sockets get this long to close before the listener's scope cuts them. */
const SHUTDOWN_GRACE_MS = 100;
const CHALLENGE = /^[A-Za-z0-9_-]+$/;
const NO_STORE = { "cache-control": "no-store" } as const;

/** The raw request target's path, before any normalisation. */
const rawPathname = (url: string): string => {
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
};

const unauthorized = () => HttpServerResponse.empty({ status: HTTP_UNAUTHORIZED });

/**
 * Which connections are authenticated and as which device. A connection counts as unauthenticated
 * until one of its requests passes the guard.
 */
interface ConnectionTracker {
  readonly onConnection: (socket: Duplex) => void;
  /** Binds `socket` to `deviceId`; false when that device already holds its cap of sockets. */
  readonly authenticate: (socket: Duplex, deviceId: string) => boolean;
  readonly destroyAll: () => void;
}

const makeTracker = (): ConnectionTracker => {
  const deviceOf = new Map<Duplex, string | null>();
  let unauthenticated = 0;
  const perDevice = new Map<string, number>();
  return {
    onConnection: (socket) => {
      if (unauthenticated >= LAN_UNAUTH_IN_FLIGHT_MAX) {
        socket.destroy();
        return;
      }
      unauthenticated += 1;
      deviceOf.set(socket, null);
      socket.once("close", () => {
        const device = deviceOf.get(socket);
        deviceOf.delete(socket);
        if (device === null) unauthenticated -= 1;
        else if (device !== undefined) perDevice.set(device, (perDevice.get(device) ?? 1) - 1);
      });
    },
    authenticate: (socket, deviceId) => {
      const current = deviceOf.get(socket);
      if (current === deviceId) return true;
      // A socket is one device's for its life: another device's request on it is refused.
      if (current !== null) return false;
      const held = perDevice.get(deviceId) ?? 0;
      if (held >= LAN_SOCKETS_PER_DEVICE) return false;
      perDevice.set(deviceId, held + 1);
      deviceOf.set(socket, deviceId);
      unauthenticated -= 1;
      return true;
    },
    destroyAll: () => {
      for (const socket of deviceOf.keys()) socket.destroy();
    },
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
    requestTimeout: 0,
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
        return HttpServerResponse.jsonUnsafe({ hostId: identity.hostId, sig }, { status: HTTP_OK, headers: NO_STORE });
      }),
    ),
  );

const lanGuard = (verifier: Verifier, tracker: ConnectionTracker, pairingOpen: () => boolean) =>
  HttpRouter.middleware(
    (effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const path = rawPathname(request.url);
        if (path === HELLO_PATH && request.method === "GET") return yield* effect;
        if (path === PAIR_PATH && pairingOpen()) return yield* effect;
        const caller = yield* verifier.verifyRequest(request.headers, request.method, request.url).pipe(
          Effect.map((c): RemoteCaller | null => c),
          Effect.catchTag("Unauthorized", () => Effect.succeed(null)),
          // A database failure while looking the device up is a refusal too, never a 500 with a body.
          Effect.catchDefect(() => Effect.succeed(null)),
        );
        if (caller === null) return unauthorized();
        const socket = (NodeHttpServerRequest.toIncomingMessage(request) as { socket?: Duplex | null }).socket;
        if (socket === null || socket === undefined || !tracker.authenticate(socket, caller.deviceId)) return unauthorized();
        return yield* effect.pipe(Effect.provideService(CurrentRemoteCaller, caller));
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
}

/** Serves the LAN app on the acceptor's connections until the scope closes; then every connection ends. */
export const serveLan = (config: LanListenerConfig): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const tracker = makeTracker();
    const server = acceptorServer({ host: config.host, port: config.acceptor.port });
    server.on("connection", (socket: Socket) => tracker.onConnection(socket));
    yield* Effect.addFinalizer(() => Effect.sync(() => tracker.destroyAll()));
    const app = helloRoute(config.identity).pipe(Layer.provide(lanGuard(config.verifier, tracker, config.pairingOpen)));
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
