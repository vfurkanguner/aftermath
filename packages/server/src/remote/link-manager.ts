import { createPrivateKey, createPublicKey, type KeyObject, randomBytes, sign, verify } from "node:crypto";
import { Agent, type ClientRequestArgs, request as httpRequest } from "node:http";
import type { Duplex } from "node:stream";
import {
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_SIG,
  HEADER_TS,
  HELLO_CHALLENGE_PARAM,
  HELLO_PATH,
  NotFound,
  RECONNECT_BACKOFF_MS,
  REMOTE_CLOSE,
  REMOTE_DIAL_TIMEOUT_MS,
  REMOTE_DISCOVERY_MS,
  REMOTE_HOST_ID_PATTERN,
  REMOTE_HTTP_SOCKETS_MAX,
  REMOTE_LINK_FINAL_STATES,
  REMOTE_LINK_LINGER_MS,
  REMOTE_NONCE_BITS,
  REMOTE_TS_SKEW_MS,
  type RemoteLink,
  type RemoteLinkState,
  RPC_PATH,
} from "@aftermath/contracts";
import { Context, Effect, Layer, Queue, Stream } from "effect";
import { SqlClient } from "effect/sql";
import WebSocket from "ws";
import type { Sealer } from "../auth/sealed.js";
import { DialError, dialDetached, type LanRoute, type RemoteDialerShape } from "./dialer.js";
import { canonicalRequest, hostProofPayload } from "./signing.js";

/*
 * The client's link to each paired host (remote-access spec, "The client: proxy, windows and UI").
 * One link per host, alive while something uses it (a window's `WatchRemoteLink`, a proxied socket)
 * and `REMOTE_LINK_LINGER_MS` after. It:
 *
 * - dials the host (`RemoteDialer`, its last addresses first, then what discovery sees);
 * - makes the host prove its pinned key **before** any signed request, on every connection it opens
 *   (`GET /hello?c=` on a connection of its own: an unsigned answer closes its connection), and
 *   checks the host's clock from that answer's `Date` against `REMOTE_TS_SKEW_MS`;
 * - opens one signed control socket (`/rpc`) and compares `GetAppInfo`'s version with its own;
 * - publishes `RemoteLinkState`.
 *
 * The device key is opened from `paired_hosts` with the data key and stays in this server: the
 * renderer and Electron main never see it or the pin. The proxy (`proxy-route.ts`) asks the link
 * for verified sockets and signed headers and relays bytes; nothing here parses a renderer's frames.
 */

const B64URL = "base64url";
const NONCE_BYTES = REMOTE_NONCE_BITS / 8;
const CHALLENGE_BYTES = 32;
const HTTP_OK = 200;
const HTTP_UNAUTHORIZED = 401;
/** A `/hello` answer is a small JSON object; anything bigger is not a host's. */
const HELLO_MAX_BYTES = 4 * 1024;
/** Two signed upgrades refused in a row (each after a good host proof and clock): the pairing is gone. */
const UNAUTHORIZED_TO_REMOVED = 2;
/** Discovery is asked at most this often while the last addresses fail. */
const DISCOVERY_EVERY_MS = 30 * 1000;
const APP_INFO_REQUEST_ID = "1";
const NORMAL_CLOSE = 1000;

export class LinkFinal extends Error {
  constructor(readonly state: RemoteLinkState) {
    super(state);
  }
}

interface PairingRow {
  readonly hostId: string;
  readonly name: string;
  readonly hostPub: string;
  readonly deviceId: string;
  readonly sealed: string;
  readonly routes: readonly LanRoute[];
}

/** `last_addresses`: `[{address, port}]` (a pairing stores where it reached the host). */
const routesOf = (text: string): LanRoute[] => {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((x): LanRoute[] => {
      const r = x as { address?: unknown; port?: unknown };
      return typeof r.address === "string" && typeof r.port === "number" && Number.isInteger(r.port) ? [{ kind: "lan", address: r.address, port: r.port }] : [];
    });
  } catch {
    return [];
  }
};

const sameRoute = (a: LanRoute, b: LanRoute): boolean => a.address === b.address && a.port === b.port;

export interface HostLink {
  readonly hostId: string;
  readonly hostName: string;
  readonly current: () => RemoteLinkState;
  /** Resolves with the state once it is `online` or final, or after `ms` with whatever it is. */
  readonly settled: (ms: number) => Promise<RemoteLinkState>;
  /** A new connection to the host that has proven the pinned key; the caller signs what it sends. */
  readonly verifiedSocket: () => Promise<{ readonly socket: Duplex; readonly route: LanRoute }>;
  /** The four `Aftermath-*` headers for one request, signed with this Mac's device key. */
  readonly signedHeaders: (method: string, pathAndQuery: string) => Record<string, string>;
  /** Keep-alive HTTP connections to the host, each proven before use. */
  readonly agent: Agent;
  /** Keeps the link up until the returned release runs. */
  readonly acquire: () => () => void;
  readonly subscribe: (listener: (link: RemoteLink) => void) => () => void;
}

export interface LinkManagerShape {
  /** The link to a paired host (made on first use); `NotFound` when this Mac holds no pairing with it. */
  readonly link: (hostId: string) => Effect.Effect<HostLink, NotFound>;
  readonly watch: (hostId: string) => Stream.Stream<RemoteLink, NotFound>;
  /** Ends a host's link (its pairing was forgotten). */
  readonly forget: (hostId: string) => Effect.Effect<void>;
}
export class LinkManager extends Context.Service<LinkManager, LinkManagerShape>()("aftermath/LinkManager") {}

export interface LinkManagerConfig {
  readonly sealer: Sealer | undefined;
  readonly dialer: RemoteDialerShape;
  /** This server's own version, compared with the host's `GetAppInfo`. */
  readonly appVersion: string;
  /** The routes discovery sees for a host now (empty when it is not advertising). */
  readonly discover: (hostId: string) => Promise<readonly LanRoute[]>;
  readonly now?: () => number;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** One GET over an already-dialed socket: status, `Date` and a bounded body. */
const getOver = (socket: Duplex, route: LanRoute, path: string): Promise<{ status: number; date: string | undefined; body: string }> =>
  new Promise((resolve, reject) => {
    const req = httpRequest({
      method: "GET",
      host: route.address,
      port: route.port,
      path,
      createConnection: (() => socket) as unknown as ClientRequestArgs["createConnection"],
      timeout: REMOTE_DIAL_TIMEOUT_MS,
    });
    req.once("timeout", () => req.destroy(new DialError({ reason: "timeout" })));
    req.once("error", reject);
    req.once("response", (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > HELLO_MAX_BYTES) req.destroy(new DialError({ reason: "refused" }));
        else chunks.push(c);
      });
      res.once("end", () => resolve({ status: res.statusCode ?? 0, date: res.headers.date, body: Buffer.concat(chunks).toString("utf8") }));
      res.once("error", reject);
    });
    req.end();
  });

const makeLink = (
  row: PairingRow,
  config: LinkManagerConfig,
  persistRoute: (hostId: string, routes: readonly LanRoute[]) => void,
  onStop: () => void,
): HostLink & { readonly stop: () => void } => {
  const now = config.now ?? Date.now;
  const sealer = config.sealer;
  if (sealer === undefined) throw new Error("no data key");
  const der = Buffer.from(sealer.open(row.sealed));
  const deviceKey: KeyObject = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  der.fill(0);
  const pin = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: row.hostPub }, format: "jwk" });
  let routes: LanRoute[] = [...row.routes];
  let lastDiscovery = 0;

  let state: RemoteLinkState = "connecting";
  const listeners = new Set<(l: RemoteLink) => void>();
  const view = (): RemoteLink => ({ hostId: row.hostId, hostName: row.name, state });
  const setState = (next: RemoteLinkState) => {
    if (next === state) return;
    state = next;
    const v = view();
    for (const l of listeners) l(v);
  };

  let stopped = false;
  let control: WebSocket | undefined;
  let users = 0;
  let linger: ReturnType<typeof setTimeout> | undefined;
  let running = false;

  /** The host proves the pin on its own connection; false when the answer is not the pinned host's. */
  const prove = async (route: LanRoute): Promise<"ok" | "mismatch"> => {
    const socket = await dialDetached(config.dialer, route);
    const c = randomBytes(CHALLENGE_BYTES).toString(B64URL);
    try {
      const answer = await getOver(socket, route, `${HELLO_PATH}?${HELLO_CHALLENGE_PARAM}=${c}`);
      if (answer.status !== HTTP_OK) return "mismatch";
      const json = JSON.parse(answer.body) as { hostId?: unknown; sig?: unknown };
      if (json.hostId !== row.hostId || typeof json.sig !== "string") return "mismatch";
      if (!verify(null, hostProofPayload(row.hostId, c), pin, Buffer.from(json.sig, B64URL))) return "mismatch";
      // The host's clock, from its own answer: a signed request is refused beyond the skew.
      const hostNow = answer.date === undefined ? Number.NaN : Date.parse(answer.date);
      if (Number.isFinite(hostNow) && Math.abs(hostNow - now()) > REMOTE_TS_SKEW_MS) throw new LinkFinal("clock-skew");
      return "ok";
    } catch (e) {
      if (e instanceof LinkFinal) throw e;
      if (e instanceof SyntaxError) return "mismatch";
      throw e;
    } finally {
      socket.destroy();
    }
  };

  const candidates = async (): Promise<LanRoute[]> => {
    const list = [...routes];
    if (now() - lastDiscovery >= DISCOVERY_EVERY_MS || list.length === 0) {
      lastDiscovery = now();
      for (const r of await config.discover(row.hostId).catch(() => [])) if (!list.some((x) => sameRoute(x, r))) list.push(r);
    }
    return list;
  };

  const verifiedSocket: HostLink["verifiedSocket"] = async () => {
    let mismatched = false;
    let failure: unknown = new DialError({ reason: "unresolved" });
    for (const route of await candidates()) {
      try {
        if ((await prove(route)) === "mismatch") {
          // Not the pinned host at this address: skipped, nothing signed is sent to it.
          mismatched = true;
          continue;
        }
        const socket = await dialDetached(config.dialer, route);
        if (!routes.some((r) => sameRoute(r, route)) || !sameRoute(routes[0]!, route)) {
          routes = [route, ...routes.filter((r) => !sameRoute(r, route))];
          persistRoute(row.hostId, routes);
        }
        return { socket, route };
      } catch (e) {
        if (e instanceof LinkFinal) throw e;
        failure = e;
      }
    }
    if (mismatched) throw new LinkFinal("identity-changed");
    throw failure;
  };

  const signedHeaders: HostLink["signedHeaders"] = (method, pathAndQuery) => {
    const ts = String(now());
    const nonce = randomBytes(NONCE_BYTES).toString(B64URL);
    const sig = sign(null, canonicalRequest({ hostId: row.hostId, method, pathAndQuery, ts, nonce }), deviceKey).toString(B64URL);
    return { [HEADER_DEVICE]: row.deviceId, [HEADER_TS]: ts, [HEADER_NONCE]: nonce, [HEADER_SIG]: sig };
  };

  class VerifiedAgent extends Agent {
    override createConnection(_options: ClientRequestArgs, callback?: (err: Error | null, stream: Duplex) => void): undefined {
      verifiedSocket().then(
        ({ socket }) => callback?.(null, socket),
        (e: unknown) => callback?.(e instanceof Error ? e : new Error(String(e)), undefined as never),
      );
      return undefined;
    }
  }
  const agent = new VerifiedAgent({ keepAlive: true, maxSockets: REMOTE_HTTP_SOCKETS_MAX });

  type Outcome = { readonly kind: "final"; readonly state: RemoteLinkState } | { readonly kind: "down"; readonly unauthorized: boolean; readonly wasOnline: boolean };

  /** One control socket: proof, signed upgrade, `GetAppInfo`, then held until it closes. */
  const controlOnce = async (): Promise<Outcome> => {
    let verified: { socket: Duplex; route: LanRoute };
    try {
      verified = await verifiedSocket();
    } catch (e) {
      if (e instanceof LinkFinal) return e.state === "clock-skew" ? (setState("clock-skew"), { kind: "down", unauthorized: false, wasOnline: false }) : { kind: "final", state: e.state };
      return { kind: "down", unauthorized: false, wasOnline: false };
    }
    if (stopped) {
      verified.socket.destroy();
      return { kind: "down", unauthorized: false, wasOnline: false };
    }
    return new Promise<Outcome>((resolve) => {
      const { socket, route } = verified;
      const ws = new WebSocket(`ws://${route.address.includes(":") ? `[${route.address}]` : route.address}:${route.port}${RPC_PATH}`, {
        createConnection: (() => socket) as never,
        headers: signedHeaders("GET", RPC_PATH),
        perMessageDeflate: false,
        handshakeTimeout: REMOTE_DIAL_TIMEOUT_MS,
      });
      control = ws;
      let online = false;
      let settled = false;
      const finish = (o: Outcome) => {
        if (settled) return;
        settled = true;
        if (control === ws) control = undefined;
        resolve(o);
      };
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        socket.destroy();
        finish({ kind: "down", unauthorized: res.statusCode === HTTP_UNAUTHORIZED, wasOnline: false });
      });
      ws.once("error", () => finish({ kind: "down", unauthorized: false, wasOnline: online }));
      ws.once("open", () => {
        ws.send(JSON.stringify({ _tag: "Request", id: APP_INFO_REQUEST_ID, tag: "GetAppInfo", payload: {}, headers: [] }));
      });
      ws.on("message", (data) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(data));
        } catch {
          return;
        }
        for (const raw of Array.isArray(parsed) ? parsed : [parsed]) {
          const m = raw as { _tag?: string; requestId?: string; exit?: { _tag?: string; value?: { version?: unknown } } };
          if (m._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
          if (m._tag !== "Exit" || m.requestId !== APP_INFO_REQUEST_ID || online) continue;
          if (m.exit?._tag === "Success" && m.exit.value?.version === config.appVersion) {
            online = true;
            setState("online");
          } else {
            ws.close(NORMAL_CLOSE);
            finish({ kind: "final", state: "version-mismatch" });
          }
        }
      });
      ws.once("close", (code) => {
        if (code === REMOTE_CLOSE.revoked || code === REMOTE_CLOSE.unpaired) return finish({ kind: "final", state: "removed" });
        if (code === REMOTE_CLOSE.hostSignedOut) return finish({ kind: "final", state: "host-signed-out" });
        if (code === REMOTE_CLOSE.identityReset) return finish({ kind: "final", state: "identity-changed" });
        finish({ kind: "down", unauthorized: false, wasOnline: online });
      });
    });
  };

  const loop = async () => {
    running = true;
    let attempt = 0;
    let unauthorized = 0;
    while (!stopped) {
      const outcome = await controlOnce();
      if (stopped) break;
      if (outcome.kind === "final") {
        setState(outcome.state);
        break;
      }
      unauthorized = outcome.unauthorized ? unauthorized + 1 : 0;
      if (unauthorized >= UNAUTHORIZED_TO_REMOVED) {
        setState("removed");
        break;
      }
      if (outcome.wasOnline) attempt = 0;
      if (state !== "clock-skew") setState(state === "connecting" && !outcome.wasOnline ? "connecting" : "reconnecting");
      await sleep(RECONNECT_BACKOFF_MS[Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1)]!);
      attempt += 1;
    }
    running = false;
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    control?.close(NORMAL_CLOSE);
    agent.destroy();
    onStop();
  };

  const acquire = () => {
    users += 1;
    if (linger !== undefined) {
      clearTimeout(linger);
      linger = undefined;
    }
    if (!running && !stopped && !REMOTE_LINK_FINAL_STATES.has(state)) void loop();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      users -= 1;
      if (users === 0) linger = setTimeout(stop, REMOTE_LINK_LINGER_MS);
    };
  };

  const settledState: HostLink["settled"] = (ms) =>
    new Promise((resolve) => {
      const done = (s: RemoteLinkState) => s === "online" || REMOTE_LINK_FINAL_STATES.has(s);
      if (done(state)) return resolve(state);
      const timer = setTimeout(() => {
        listeners.delete(listener);
        resolve(state);
      }, ms);
      const listener = (l: RemoteLink) => {
        if (!done(l.state)) return;
        clearTimeout(timer);
        listeners.delete(listener);
        resolve(l.state);
      };
      listeners.add(listener);
    });

  return {
    hostId: row.hostId,
    hostName: row.name,
    current: () => state,
    settled: settledState,
    verifiedSocket,
    signedHeaders,
    agent,
    acquire,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop,
  };
};

export const linkManagerLayer = (config: LinkManagerConfig) =>
  Layer.effect(
    LinkManager,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const links = new Map<string, HostLink & { readonly stop: () => void }>();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const l of [...links.values()]) l.stop();
        }),
      );

      const readRow = (hostId: string) =>
        sql<{ hostId: string; name: string; hostPub: string; deviceId: string; sealed: string; lastAddresses: string }>`
          SELECT host_id AS hostId, name, host_pub AS hostPub, device_id AS deviceId, device_key_sealed AS sealed, last_addresses AS lastAddresses
          FROM paired_hosts WHERE host_id = ${hostId}`.pipe(Effect.orDie);

      const persistRoute = (hostId: string, routes: readonly LanRoute[]) => {
        const text = JSON.stringify(routes.map((r) => ({ address: r.address, port: r.port })));
        Effect.runFork(sql`UPDATE paired_hosts SET last_addresses = ${text} WHERE host_id = ${hostId}`.pipe(Effect.ignore));
      };

      const link: LinkManagerShape["link"] = (hostId) =>
        Effect.gen(function* () {
          const notFound = new NotFound({ what: "paired-host", id: hostId });
          if (!REMOTE_HOST_ID_PATTERN.test(hostId) || config.sealer === undefined) return yield* Effect.fail(notFound);
          const existing = links.get(hostId);
          if (existing !== undefined) return existing;
          const [row] = yield* readRow(hostId);
          if (row === undefined) return yield* Effect.fail(notFound);
          const again = links.get(hostId);
          if (again !== undefined) return again;
          const made = yield* Effect.try({
            try: () =>
              makeLink({ hostId: row.hostId, name: row.name, hostPub: row.hostPub, deviceId: row.deviceId, sealed: row.sealed, routes: routesOf(row.lastAddresses) }, config, persistRoute, () => {
                if (links.get(hostId) === made) links.delete(hostId);
              }),
            // A device key the data key cannot open: as good as no pairing.
            catch: () => notFound,
          });
          links.set(hostId, made);
          return made;
        });

      const watch: LinkManagerShape["watch"] = (hostId) =>
        Stream.unwrap(
          Effect.map(link(hostId), (l) =>
            Stream.callback<RemoteLink>((queue) =>
              Effect.acquireRelease(
                Effect.sync(() => {
                  const release = l.acquire();
                  Queue.offerUnsafe(queue, { hostId: l.hostId, hostName: l.hostName, state: l.current() });
                  const unsubscribe = l.subscribe((v) => Queue.offerUnsafe(queue, v));
                  return () => {
                    unsubscribe();
                    release();
                  };
                }),
                (done) => Effect.sync(done),
              ),
            ),
          ),
        );

      return {
        link,
        watch,
        forget: (hostId) => Effect.sync(() => links.get(hostId)?.stop()),
      } satisfies LinkManagerShape;
    }),
  );

/** Discovery's routes for one host, from the first list that names it within `REMOTE_DISCOVERY_MS`. */
export const discoverRoutes =
  (discovered: Stream.Stream<readonly { hostId: string; addresses: readonly string[]; port: number }[]>) =>
  (hostId: string): Promise<readonly LanRoute[]> =>
    Effect.runPromise(
      discovered.pipe(
        Stream.map((hosts) => hosts.find((h) => h.hostId === hostId)),
        Stream.filter((h) => h !== undefined),
        Stream.take(1),
        Stream.runHead,
        Effect.timeoutOption(REMOTE_DISCOVERY_MS),
        Effect.map((found) => {
          const h = found._tag === "Some" && found.value._tag === "Some" ? found.value.value : undefined;
          return h === undefined ? [] : h!.addresses.map((address): LanRoute => ({ kind: "lan", address, port: h!.port }));
        }),
        Effect.catchCause(() => Effect.succeed([] as LanRoute[])),
      ),
    );
