import { createServer as createHttpServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  DIRECT_CONNECTS_PER_IP_PER_MINUTE,
  DIRECT_NOISE_PATH,
  DIRECT_SOCKETS_PER_IP,
  DIRECT_WS_MAX_PAYLOAD,
  LAN_HEADER_TIMEOUT_MS,
} from "@aftermath/contracts";
import { Effect, Queue, type Scope, Stream } from "effect";
import { createWebSocketStream, WebSocketServer } from "ws";
import { ListenFailed, type RemoteAcceptor } from "./acceptor.js";

/*
 * A cloud host's (or own server's) public endpoint (Cloud 2, spec "Connection"): one wss port, the
 * TLS only transport. It answers nothing but a WebSocket upgrade on `DIRECT_NOISE_PATH`; that socket
 * is handed on as a plain duplex, and the Noise responder (`secureAcceptor` with `noiseOnly`) runs
 * the IK handshake against it: a static it does not know is admitted only by an account token
 * (`account-admission.ts`), anything else is dropped. So nothing unauthenticated answers except the
 * handshake.
 *
 * Per IP: at most `DIRECT_CONNECTS_PER_IP_PER_MINUTE` new connections a minute and
 * `DIRECT_SOCKETS_PER_IP` open at once; past either the upgrade is dropped unanswered. Behind a
 * TLS-terminating proxy (`trustProxy`), the client address is the last `X-Forwarded-For` hop.
 */

export interface DirectEndpointOptions {
  readonly host: string;
  readonly port: number;
  /** PEM key and certificate: the endpoint terminates TLS itself; absent: plain (a proxy in front, or tests). */
  readonly tls?: { readonly key: string | Buffer; readonly cert: string | Buffer } | undefined;
  /** The proxy in front sets `X-Forwarded-For`; its last hop is the client. */
  readonly trustProxy?: boolean | undefined;
  readonly now?: (() => number) | undefined;
  /** Tests. */
  readonly pingMs?: number | undefined;
}

const MINUTE_MS = 60 * 1000;
/** A locked iPhone keeps its socket open and says nothing: one that leaves a ping unanswered is closed, or an open chat there would keep the host awake. */
const PING_MS = 30 * 1000;

/** A sliding one-minute window of connects per address, and the sockets each holds. */
export const makeIpLimiter = (now: () => number = Date.now) => {
  const connects = new Map<string, number[]>();
  const open = new Map<string, number>();
  return {
    /** True when `ip` may open one more connection now (and counts it). */
    take: (ip: string): boolean => {
      const t = now();
      const recent = (connects.get(ip) ?? []).filter((at) => t - at < MINUTE_MS);
      if (recent.length >= DIRECT_CONNECTS_PER_IP_PER_MINUTE || (open.get(ip) ?? 0) >= DIRECT_SOCKETS_PER_IP) {
        connects.set(ip, recent);
        return false;
      }
      recent.push(t);
      connects.set(ip, recent);
      open.set(ip, (open.get(ip) ?? 0) + 1);
      return true;
    },
    release: (ip: string): void => {
      const left = (open.get(ip) ?? 1) - 1;
      if (left <= 0) open.delete(ip);
      else open.set(ip, left);
      // Forget idle addresses, so a scan of many addresses leaves nothing behind.
      if (!open.has(ip) && (connects.get(ip) ?? []).every((at) => now() - at >= MINUTE_MS)) connects.delete(ip);
    },
  };
};

const clientIp = (req: IncomingMessage, trustProxy: boolean): string => {
  if (trustProxy) {
    const forwarded = req.headers["x-forwarded-for"];
    const text = Array.isArray(forwarded) ? forwarded.join(",") : forwarded;
    const last = text
      ?.split(",")
      .map((s) => s.trim())
      .filter((s) => s !== "")
      .pop();
    if (last !== undefined) return last;
  }
  return req.socket.remoteAddress ?? "";
};

const pathOf = (url: string | undefined): string => {
  const raw = url ?? "";
  const q = raw.indexOf("?");
  return q === -1 ? raw : raw.slice(0, q);
};

/** The endpoint as a `RemoteAcceptor`: each admitted WebSocket, as a duplex carrying the client's address. */
export const DirectAcceptor = (o: DirectEndpointOptions): Effect.Effect<RemoteAcceptor, ListenFailed, Scope.Scope> =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<Duplex>();
    const limiter = makeIpLimiter(o.now);
    const sockets = new Set<Socket>();
    const wss = new WebSocketServer({ noServer: true, maxPayload: DIRECT_WS_MAX_PAYLOAD, perMessageDeflate: false });
    const server: Server = o.tls === undefined ? createHttpServer() : createHttpsServer({ key: o.tls.key, cert: o.tls.cert });
    server.headersTimeout = LAN_HEADER_TIMEOUT_MS;
    server.requestTimeout = LAN_HEADER_TIMEOUT_MS;
    server.on("connection", (socket: Socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    // Plain requests: no answer at all (no status line, no server banner).
    server.on("request", (req: IncomingMessage) => req.socket.destroy());
    server.on("clientError", (_e, socket: Duplex) => socket.destroy());
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      const ip = clientIp(req, o.trustProxy === true);
      if (req.method !== "GET" || pathOf(req.url) !== DIRECT_NOISE_PATH || ip === "" || !limiter.take(ip)) {
        socket.destroy();
        return;
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        limiter.release(ip);
      };
      socket.once("close", release);
      wss.handleUpgrade(req, socket, head, (ws) => {
        let answered = true;
        // Anything it sends counts: on a slow line the answer waits behind an upload.
        ws.on("pong", () => (answered = true));
        ws.on("message", () => (answered = true));
        const pings = setInterval(() => {
          if (!answered) return ws.terminate();
          answered = false;
          ws.ping();
        }, o.pingMs ?? PING_MS);
        pings.unref();
        ws.once("close", () => clearInterval(pings));
        const duplex = createWebSocketStream(ws);
        // The LAN app's trackers read the peer's address off the socket.
        Object.defineProperty(duplex, "remoteAddress", { value: ip, enumerable: true });
        duplex.once("close", release);
        duplex.on("error", () => duplex.destroy());
        Queue.offerUnsafe(queue, duplex);
      });
    });
    const port = yield* Effect.callback<number, ListenFailed>((resume) => {
      const onError = (error: NodeJS.ErrnoException) => resume(Effect.fail(new ListenFailed({ code: error.code ?? "error" })));
      server.once("error", onError);
      server.listen({ port: o.port, host: o.host, exclusive: true }, () => {
        server.off("error", onError);
        const address = server.address();
        resume(typeof address === "object" && address !== null ? Effect.succeed(address.port) : Effect.fail(new ListenFailed({ code: "no-address" })));
      });
    });
    yield* Effect.addFinalizer(() =>
      Effect.callback<void>((resume) => {
        for (const c of wss.clients) c.terminate();
        for (const s of sockets) s.destroy();
        wss.close();
        server.close(() => resume(Effect.void));
      }),
    );
    return { port, accept: Stream.fromQueue(queue) } satisfies RemoteAcceptor;
  });
