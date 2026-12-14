import { createHash } from "node:crypto";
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
  HEADER_REFUSAL,
  NOISE_KEY_BODY_MAX,
  NOISE_KEY_PATH,
  PAIR_PATH,
  REFUSAL_UNPAIRED,
  RPC_PATH,
  RPC_ONCE_BODY_MAX,
  RPC_ONCE_DIGEST_PARAM,
  RPC_ONCE_PATH,
  REMOTE_CLOSE,
  UNPAIR_PATH,
  contractVersionText,
} from "@aftermath/contracts";
import { NodeHttpServer, NodeHttpServerRequest } from "@effect/platform-node";
import { Context, Duration, Effect, Layer, type Scope, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import type { RemoteAcceptor } from "./acceptor.js";
import { Caller, remoteCallerOf } from "./caller.js";
import { isGuestPath } from "./guest-route.js";
import type { HostIdentity } from "./identity.js";
import { noiseDeviceOf } from "./noise-duplex.js";
import type { NoiseBinding } from "./noise-keys.js";
import { recordSignatureCheck } from "./remote-stats.js";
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

/**
 * Presence (Task 10): a device's first authenticated socket opening (`up`, with its address) and its
 * last one closing (`down`). The caller debounces.
 */
export interface LanPresence {
  /** `local`: the address the socket arrived on (a tailnet one, or not: Tailscale spec). */
  readonly up: (deviceId: string, address: string, local: string) => void;
  readonly down: (deviceId: string) => void;
}

/**
 * The listener's live sockets, by device (Task 10): a revoke, a sign-out or an identity reset ends
 * them at once. An upgraded socket (a WebSocket) gets a close frame with `code` first, so the client
 * can tell why (`REMOTE_CLOSE`); a plain HTTP socket is destroyed.
 */
export interface LanControl {
  readonly closeDevice: (deviceId: string, code: number, except?: Duplex) => void;
  readonly closeAll: (code: number) => void;
}

/** A closed WebSocket gets this long to flush its close frame before the socket is destroyed. */
const CLOSE_FLUSH_MS = 250;
/** A server-sent WebSocket close frame: FIN + opcode 8, unmasked, a 2-byte payload (the code). */
const WS_CLOSE_OPCODE = 0x88;
const WS_CLOSE_PAYLOAD_BYTES = 2;
/** An upgrade's success answer starts with this. */
const HTTP_101 = "HTTP/1.1 101";
/** A close asked for mid-upgrade waits at most this long for the `101`. */
const UPGRADE_CLOSE_WAIT_MS = 1000;
const IPV4_MAPPED = /^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/;

/** Which connections and requests are authenticated, and the caps on the ones that are not. */
interface ConnectionTracker extends LanControl {
  /** The caller an authenticated request was verified as (`/unpair` reads it). */
  readonly callerOf: WeakMap<IncomingMessage, RemoteCaller>;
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

const makeTracker = (presence: LanPresence | undefined, heard?: (deviceId: string) => void): ConnectionTracker => {
  /** Connections with no authenticated request yet, oldest first. */
  const preAuth = new Set<Duplex>();
  /** Unauthenticated requests in flight on each connection. */
  const busy = new Map<Duplex, number>();
  const deviceOf = new Map<Duplex, string>();
  const perDevice = new Map<string, number>();
  const all = new Set<Duplex>();
  const authed = new WeakSet<IncomingMessage>();
  /** Each device's authenticated sockets. */
  const socketsOf = new Map<string, Set<Duplex>>();
  /** Sockets that carried an authenticated WebSocket upgrade (they get a close frame). */
  const upgraded = new WeakSet<Duplex>();
  /** Sockets being closed with a code: left to flush, never destroyed early by `destroyAll`. */
  const closing = new Set<Duplex>();
  /**
   * Devices ended on this listener (fix round 1, M1): a request verified against the database just
   * before the revoke, whose socket registers just after the close sweep, is refused here instead of
   * living on. `allEnded`: every device (a sign-out; a reset replaces the listener).
   */
  const ended = new Set<string>();
  let allEnded = false;
  /** Upgraded sockets whose `101` went out (only then may a close frame follow it). */
  const handshook = new WeakSet<Duplex>();
  /** A close asked for before the `101` (fix round 1, M2): its code, sent right after the `101`. */
  const closeAfterHandshake = new Map<Duplex, number>();
  const refused = new WeakSet<IncomingMessage>();
  let inFlight = 0;
  const addressOf = (socket: Duplex): string => (socket as Socket).remoteAddress ?? "";
  return {
    callerOf: new WeakMap<IncomingMessage, RemoteCaller>(),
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
        closing.delete(socket);
        const device = deviceOf.get(socket);
        deviceOf.delete(socket);
        if (device !== undefined) {
          const left = (perDevice.get(device) ?? 1) - 1;
          perDevice.set(device, left);
          const set = socketsOf.get(device);
          set?.delete(socket);
          if (left <= 0) {
            perDevice.delete(device);
            socketsOf.delete(device);
            presence?.down(device);
          }
        }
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
      if (allEnded || ended.has(deviceId)) return false;
      const current = deviceOf.get(socket);
      if (current === undefined) {
        const held = perDevice.get(deviceId) ?? 0;
        if (held >= LAN_SOCKETS_PER_DEVICE) return false;
        perDevice.set(deviceId, held + 1);
        deviceOf.set(socket, deviceId);
        preAuth.delete(socket);
        const set = socketsOf.get(deviceId) ?? new Set<Duplex>();
        set.add(socket);
        socketsOf.set(deviceId, set);
        if (held === 0)
          presence?.up(deviceId, ((socket as Socket).remoteAddress ?? "").replace(IPV4_MAPPED, ""), ((socket as Socket).localAddress ?? "").replace(IPV4_MAPPED, ""));
        // iPhone M4: every byte the device sends (its RPC pings every 5 s) says it is still awake; a
        // suspended phone's socket stays open but silent, so the notifier stops counting it as watching.
        if (heard !== undefined) socket.on("data", () => heard(deviceId));
        // A socket is one device's for its life: another device's request on it is refused.
      } else if (current !== deviceId) return false;
      heard?.(deviceId);
      authed.add(req);
      if (String(req.headers.upgrade ?? "").toLowerCase() === "websocket" && !upgraded.has(socket)) {
        upgraded.add(socket);
        watchHandshake(socket as Socket);
      }
      req.emit("aftermath-authenticated");
      return true;
    },
    destroyAll: () => {
      for (const socket of all) if (!closing.has(socket)) socket.destroy();
    },
    closeDevice: (deviceId, code, except) => {
      ended.add(deviceId);
      for (const socket of [...(socketsOf.get(deviceId) ?? [])]) if (socket !== except) closeWith(socket, code);
    },
    closeAll: (code) => {
      allEnded = true;
      for (const socket of [...deviceOf.keys()]) closeWith(socket, code);
    },
  };

  /** A function declaration (hoisted): it sits after the tracker's `return`, where a `const` would never initialise. */
  function closeFrame(code: number): Buffer {
    return Buffer.from([WS_CLOSE_OPCODE, WS_CLOSE_PAYLOAD_BYTES, (code >> 8) & 0xff, code & 0xff]);
  }

  /**
   * Watches an upgrading socket's first write: the `101` marks it handshook, and a close asked for
   * before it is sent right after it (the client then reads the code, never a broken handshake).
   * Any other first answer (a refusal) ends a socket whose close was asked for.
   */
  function watchHandshake(socket: Socket): void {
    const write = socket.write.bind(socket) as (...args: unknown[]) => boolean;
    socket.write = ((...args: unknown[]) => {
      socket.write = write as Socket["write"];
      const chunk = args[0];
      const head = typeof chunk === "string" ? chunk.slice(0, HTTP_101.length) : Buffer.isBuffer(chunk) ? chunk.toString("latin1", 0, HTTP_101.length) : "";
      const result = write(...args);
      if (head === HTTP_101) handshook.add(socket);
      const code = closeAfterHandshake.get(socket);
      if (code !== undefined) {
        closeAfterHandshake.delete(socket);
        if (head === HTTP_101) write(closeFrame(code));
        socket.end();
      }
      return result;
    }) as Socket["write"];
  }

  /** A WebSocket gets a close frame with `code`, then its FIN; a plain socket goes at once. */
  function closeWith(socket: Duplex, code: number): void {
    if (closing.has(socket) || socket.destroyed) return;
    if (!upgraded.has(socket)) {
      socket.destroy();
      return;
    }
    closing.add(socket);
    if (!handshook.has(socket)) {
      // Mid-upgrade: the code follows the `101` (bounded: a handshake that never comes is cut).
      closeAfterHandshake.set(socket, code);
      setTimeout(() => socket.destroy(), UPGRADE_CLOSE_WAIT_MS).unref();
      return;
    }
    // A close frame written behind whatever frame the server is sending (one write each).
    socket.write(closeFrame(code));
    socket.end();
    setTimeout(() => socket.destroy(), CLOSE_FLUSH_MS).unref();
  }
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

/**
 * `/hello`: the host proof. Its `Date` header is the clock the signature check reads (`now`), so a
 * client compares its own clock with the one that will judge its timestamps (the same as Node's own
 * `Date` in production; an E2E clock offset moves both).
 */
const helloRoute = (identity: HostIdentity, now: () => number) =>
  HttpRouter.use((router) =>
    router.add(
      "GET",
      HELLO_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const c = new URL(request.url, "http://lan").searchParams.get(HELLO_CHALLENGE_PARAM);
        if (c === null || c.length === 0 || c.length > HELLO_CHALLENGE_MAX || !CHALLENGE.test(c)) return unauthorized();
        const sig = identity.sign(hostProofPayload(identity.hostId, c)).toString("base64url");
        return HttpServerResponse.jsonUnsafe({ hostId: identity.hostId, sig, contract: contractVersionText() }, { status: HTTP_OK, headers: { ...NO_STORE_CLOSE, date: new Date(now()).toUTCString() } });
      }),
    ),
  );

/**
 * Noise spec, "Transport policy": over Noise the signer must be the session's device; over plaintext a
 * signed request passes only for `/noise-key`, or when `plaintextAllowed` says so (a phone with no
 * registered static). Absent `plaintextAllowed`: no policy (tests of the layers below).
 */
const transportAllows = (incoming: IncomingMessage, path: string, deviceId: string, plaintextAllowed: ((deviceId: string) => Effect.Effect<boolean>) | undefined) => {
  const session = noiseDeviceOf(incoming.socket);
  if (session !== undefined) return Effect.succeed(session === deviceId);
  if (path === NOISE_KEY_PATH || plaintextAllowed === undefined) return Effect.succeed(true);
  return plaintextAllowed(deviceId).pipe(Effect.catchDefect(() => Effect.succeed(false)));
};

const lanGuard = (
  verifier: Verifier,
  tracker: ConnectionTracker,
  pairingOpen: () => boolean,
  helloAllowed: () => boolean,
  plaintextAllowed: ((deviceId: string) => Effect.Effect<boolean>) | undefined,
) =>
  HttpRouter.middleware(
    (effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const incoming = NodeHttpServerRequest.toIncomingMessage(request) as IncomingMessage;
        if (tracker.overCap(incoming)) return unauthorized();
        const path = rawPathname(request.url);
        if (path === HELLO_PATH && request.method === "GET") return helloAllowed() ? yield* effect : unauthorized();
        if (path === PAIR_PATH && pairingOpen()) return yield* effect;
        // Cloud 4c: a guest link's browser has no device key; its routes prove themselves (token, then cookie).
        if (isGuestPath(path)) return yield* effect;
        const checkStartedAt = performance.now();
        const caller = yield* verifier.verifyRequest(request.headers, request.method, request.url).pipe(
          // Task 13 (perf): each signed request's check, refusals included.
          Effect.ensuring(Effect.sync(() => recordSignatureCheck(performance.now() - checkStartedAt))),
          Effect.map((c): RemoteCaller | "unpaired" | null => c),
          Effect.catchTag("Unauthorized", (e) => Effect.succeed(e.unpaired === true ? ("unpaired" as const) : null)),
          // A database failure while looking the device up is a refusal too, never a 500 with a body.
          Effect.catchDefect(() => Effect.succeed(null)),
        );
        // An ended device that signed with its own key is told it is unpaired; every other refusal is bare.
        if (caller === "unpaired") return HttpServerResponse.empty({ status: HTTP_UNAUTHORIZED, headers: { ...CLOSE, [HEADER_REFUSAL.toLowerCase()]: REFUSAL_UNPAIRED } });
        if (caller === null) return unauthorized();
        if (!(yield* transportAllows(incoming, path, caller.deviceId, plaintextAllowed))) return unauthorized();
        if (!tracker.authenticate(incoming, caller.deviceId)) return unauthorized();
        tracker.callerOf.set(incoming, caller);
        // The capability routes (`/files`, `/device`, `/test-report`) check each cap against this
        // caller's grants themselves (Task 12, `CapAccess`), with the `Caller` provided here.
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
  /** The clock the signature check reads; `/hello`'s `Date` header follows it. `Date.now` when absent. */
  readonly now?: (() => number) | undefined;
  /** A device's first socket opened, its last one closed (Task 10). */
  readonly presence?: LanPresence | undefined;
  /**
   * A signed `POST /unpair` (the client signed out, Task 10): ends that device. The listener answers
   * `204`, then closes the device's other sockets with `REMOTE_CLOSE.unpaired`.
   */
  readonly unpair?: ((caller: RemoteCaller) => Effect.Effect<void>) | undefined;
  /**
   * Noise spec: a signed `POST /noise-key` registers the caller's static (its body, `{ pub, sig }`);
   * answers the host's binding, `"bad"` (400: a malformed or unverified binding) or `"taken"` (409).
   */
  readonly noiseKey?: ((caller: RemoteCaller, body: { pub?: unknown; sig?: unknown }) => Effect.Effect<NoiseBinding | "bad" | "taken">) | undefined;
  /** Noise spec: whether this device may send signed requests in plaintext (see `transportAllows`). */
  readonly plaintextAllowed?: ((deviceId: string) => Effect.Effect<boolean>) | undefined;
  /**
   * iPhone M4: a signed `POST /rpc-once` (a notification's Approve / Deny), its JSON body at most
   * `RPC_ONCE_BODY_MAX`; answers the handler's status and JSON. Absent: no `/rpc-once`.
   */
  readonly rpcOnce?: ((caller: RemoteCaller, body: unknown) => Effect.Effect<{ readonly status: number; readonly body: unknown }>) | undefined;
  /** iPhone M4: a device's authenticated socket carried bytes (the watchers' liveness clock). */
  readonly heard?: ((deviceId: string) => void) | undefined;
}

/** The RPC server's WebSocket upgrade, as `RpcServer.makeProtocolWithHttpEffectWebsocket` makes it. */
/** Route layers registering the capability routes on the LAN app's router. */
export type LanCapRoutes = Layer.Layer<never, never, HttpRouter.HttpRouter>;

export type LanRpcRoute = Effect.Effect<HttpServerResponse.HttpServerResponse, never, Scope.Scope | HttpServerRequest.HttpServerRequest>;

const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;

/** Reads a bounded body; undefined when it is larger than `max` or ends early. */
const boundedBody = (incoming: IncomingMessage, max: number): Promise<Buffer | undefined> =>
  new Promise((resolve) => {
    const parts: Buffer[] = [];
    let size = 0;
    incoming.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
        resolve(undefined);
        incoming.destroy();
      } else parts.push(c);
    });
    incoming.once("end", () => resolve(Buffer.concat(parts)));
    incoming.once("error", () => resolve(undefined));
    incoming.once("aborted", () => resolve(undefined));
  });

/** `POST /noise-key` (Noise spec, "Keys"): the caller's static registered, the host's binding answered. */
const noiseKeyRoute = (noiseKey: NonNullable<LanListenerConfig["noiseKey"]>, tracker: ConnectionTracker) =>
  HttpRouter.use((router) =>
    router.add(
      "POST",
      NOISE_KEY_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const incoming = NodeHttpServerRequest.toIncomingMessage(request) as IncomingMessage;
        const caller = tracker.callerOf.get(incoming);
        if (caller === undefined) return unauthorized();
        const raw = yield* Effect.promise(() => boundedBody(incoming, NOISE_KEY_BODY_MAX));
        let body: { pub?: unknown; sig?: unknown } = {};
        try {
          const parsed: unknown = raw === undefined ? undefined : JSON.parse(raw.toString("utf8"));
          if (typeof parsed === "object" && parsed !== null) body = parsed as typeof body;
        } catch {
          // a malformed body is a bad binding
        }
        const answer = yield* noiseKey(caller, body);
        if (answer === "bad") return HttpServerResponse.empty({ status: HTTP_BAD_REQUEST, headers: CLOSE });
        if (answer === "taken") return HttpServerResponse.empty({ status: HTTP_CONFLICT, headers: CLOSE });
        return HttpServerResponse.jsonUnsafe(answer, { status: HTTP_OK, headers: { "cache-control": "no-store" } });
      }),
    ),
  );

/** `POST /rpc-once` (iPhone M4): one bounded JSON body, one answer; an over-long or broken body is a 400. */
const rpcOnceRoute = (rpcOnce: NonNullable<LanListenerConfig["rpcOnce"]>, tracker: ConnectionTracker) =>
  HttpRouter.use((router) =>
    router.add(
      "POST",
      RPC_ONCE_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const incoming = NodeHttpServerRequest.toIncomingMessage(request) as IncomingMessage;
        const caller = tracker.callerOf.get(incoming);
        if (caller === undefined) return unauthorized();
        const raw = yield* Effect.promise(() => boundedBody(incoming, RPC_ONCE_BODY_MAX));
        if (raw === undefined) return HttpServerResponse.empty({ status: HTTP_BAD_REQUEST, headers: CLOSE });
        // The signature covers the path and query, not the body: the body's SHA-256 rides in the
        // signed query (`?b=`), so nobody on the path can turn a lock-screen Deny into an Approve.
        const digest = new URL(request.url, "http://lan").searchParams.get(RPC_ONCE_DIGEST_PARAM);
        if (digest === null || digest !== createHash("sha256").update(raw).digest("base64url")) {
          return HttpServerResponse.empty({ status: HTTP_BAD_REQUEST, headers: CLOSE });
        }
        let body: unknown;
        try {
          body = JSON.parse(raw.toString("utf8"));
        } catch {
          return HttpServerResponse.empty({ status: HTTP_BAD_REQUEST, headers: CLOSE });
        }
        const answer = yield* rpcOnce(caller, body);
        return HttpServerResponse.jsonUnsafe(answer.body, { status: answer.status, headers: { "cache-control": "no-store" } });
      }),
    ),
  );

/** `POST /unpair`: the device ends (`config.unpair`), its other sockets close after the answer. */
const unpairRoute = (unpair: (caller: RemoteCaller) => Effect.Effect<void>, tracker: ConnectionTracker, code: number) =>
  HttpRouter.use((router) =>
    router.add(
      "POST",
      UNPAIR_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const incoming = NodeHttpServerRequest.toIncomingMessage(request) as IncomingMessage;
        const caller = tracker.callerOf.get(incoming);
        if (caller === undefined) return unauthorized();
        yield* unpair(caller);
        // Every other socket of the device ends now; this one ends with its answer (`connection: close`).
        tracker.closeDevice(caller.deviceId, code, incoming.socket);
        return HttpServerResponse.empty({ status: HTTP_NO_CONTENT, headers: CLOSE });
      }),
    ),
  );

/**
 * Serves the LAN app on the acceptor's connections until the scope closes; then every connection
 * ends. Returns the live sockets' control (revoke, sign-out, reset).
 */
export const serveLan = (config: LanListenerConfig): Effect.Effect<LanControl, never, Scope.Scope> =>
  Effect.gen(function* () {
    const tracker = makeTracker(config.presence, config.heard);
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
        ? helloRoute(config.identity, config.now ?? Date.now)
        : Layer.merge(helloRoute(config.identity, config.now ?? Date.now), HttpRouter.use((router) => router.add("GET", RPC_PATH, rpc)));
    const withPair = pair === undefined ? withRpc : Layer.merge(withRpc, HttpRouter.use((router) => router.add("GET", PAIR_PATH, pair)));
    const withCaps = config.capRoutes === undefined ? withPair : Layer.merge(withPair, config.capRoutes);
    const unpair = config.unpair;
    const withUnpair = unpair === undefined ? withCaps : Layer.merge(withCaps, unpairRoute(unpair, tracker, REMOTE_CLOSE.unpaired));
    const noiseKey = config.noiseKey;
    const withNoiseKey = noiseKey === undefined ? withUnpair : Layer.merge(withUnpair, noiseKeyRoute(noiseKey, tracker));
    const rpcOnce = config.rpcOnce;
    const routes = rpcOnce === undefined ? withNoiseKey : Layer.merge(withNoiseKey, rpcOnceRoute(rpcOnce, tracker));
    const app = routes.pipe(Layer.provide(lanGuard(config.verifier, tracker, config.pairingOpen, helloAllowed, config.plaintextAllowed)));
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
    return { closeDevice: tracker.closeDevice, closeAll: tracker.closeAll } satisfies LanControl;
  });
