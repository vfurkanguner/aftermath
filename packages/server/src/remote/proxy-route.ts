import { type IncomingMessage, request as httpRequest } from "node:http";
import {
  DEVICE_PATH,
  FILES_PATH,
  REMOTE_PROXY_CLOSE,
  REMOTE_PROXY_DEVICE_SOCKETS_MAX,
  REMOTE_PROXY_PREFIX,
  REMOTE_PROXY_SOCKET_WAIT_MS,
  REMOTE_PROXY_WAIT_MS,
  REMOTE_WINDOW_RPC_PATH,
  REMOTE_WINDOW_TOKEN_PARAM,
  REMOTE_WINDOW_TOKEN_PATH,
  REMOTE_WS_MAX_PAYLOAD_BYTES,
  RPC_PATH,
  TEST_REPORT_PATH,
  TOKEN_QUERY_PARAM,
} from "@aftermath/contracts";
import { NodeHttpServerRequest, NodeStream } from "@effect/platform-node";
import { type Cause, Effect, Queue, type Scope } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import WebSocket from "ws";
import { type HostLink, LinkManager, type LinkManagerShape } from "./link-manager.js";
import { parseProxyPath, WindowHost, WindowTokens, type WindowTokensShape } from "./window-scope.js";

/*
 * The client's proxy (remote-access spec, "The client: proxy, windows and UI"), on this Mac's own
 * loopback server under `/remote/<hostId>`. Every request has already passed the remote gate
 * (`window-scope.ts`: loopback Host, the app's Origin, the full token or that host's window token).
 *
 * - `rpc`, `device` (WebSocket), `files`, `test-report` (HTTP): relayed to the host. Each renderer
 *   socket gets one host socket: a connection that proved the pinned key, then a signed upgrade of
 *   the same path and query (the token removed). Frames are relayed one for one, text as text and
 *   binary as binary, never parsed. HTTP keeps its range headers; the answer carries **this Mac's**
 *   headers, never the host's (fix round 1, I3): `nosniff`, `no-store`, a sandboxing CSP, a
 *   `Content-Type` from a fixed media allowlist (anything else is `application/octet-stream` and an
 *   attachment), so nothing a host serves can run on this Mac's loopback origin.
 * - `local` (WebSocket): the window's own RPCs on this Mac (`RemoteWindowRpcs`), the host id from the path.
 * - `window-token` (full token only): main mints a window's token (`GET`, with the host's name) and
 *   releases it (`DELETE …?t=`).
 *
 * The cap routes never start a link (fix round 1, I2): they relay only while a window holds it, and
 * (Task 12) never even make one: a host with no link now answers `503` without its device key being
 * opened. A host's window holds at most `REMOTE_PROXY_DEVICE_SOCKETS_MAX` device streams at a time
 * (each one is a socket out of the host's per-device eight); one more is `503` before any upgrade.
 *
 * Every relay ends (Task 8) when its link drops (`onDown`: a host that froze or vanished leaves no
 * relayed socket hanging; the window reconnects and resumes) and when the window whose token opened
 * it closes (`onRelease`): a video still streaming into a closed window ends on both legs. Answers
 * stream with backpressure: a slow reader slows the host, never this Mac's memory.
 */

const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;
const HTTP_BAD_GATEWAY = 502;
const HTTP_NO_CONTENT = 204;
/** Close codes a peer may send in a close frame (RFC 6455 §7.4). */
const sendable = (code: number): boolean => (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);
const GOING_AWAY = 1001;
const NORMAL = 1000;
/** Request headers a cap request carries on to the host. */
const FORWARD_REQUEST_HEADERS = ["range", "if-range", "if-none-match", "if-modified-since"] as const;
/** Response headers that describe the bytes (never security policy) and are carried back. */
const FORWARD_RESPONSE_HEADERS = ["content-range", "accept-ranges", "etag", "last-modified"] as const;
/** The media types a host's bytes may be served as on this origin; anything else downloads. */
const MEDIA_TYPE = /^(image\/(png|jpeg|gif|webp|avif|heic|svg\+xml)|video\/(mp4|webm|quicktime)|audio\/(mpeg|mp4|wav|webm|ogg)|application\/pdf|text\/plain)$/;
const OCTET_STREAM = "application/octet-stream";
/** This Mac's own headers on everything relayed (the same rule as local `/files`). */
const CLIENT_HEADERS = {
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; sandbox",
} as const;

/** The host-side target: the route and the renderer's query without its loopback token. */
const hostTarget = (url: string, route: string): string => {
  const parsed = new URL(url, "http://proxy");
  parsed.searchParams.delete(TOKEN_QUERY_PARAM);
  const query = parsed.searchParams.toString();
  return query === "" ? route : `${route}?${query}`;
};

const bracket = (address: string): string => (address.includes(":") ? `[${address}]` : address);

type Item = string | Uint8Array | Socket.CloseEvent;

/**
 * The life of the window whose token opened a request (fix round 1, I1): bound **when the request
 * arrives**, before any wait, so a window that closes while its relay waits for the link, the
 * upgrade or the host's answer still ends it. `ended` is true at once when the token was already
 * released; `onEnd` runs now if it has ended. A request with the full token has no window: never ends.
 */
interface WindowLife {
  readonly ended: () => boolean;
  readonly whenEnded: Promise<"released">;
  readonly onEnd: (end: () => void) => void;
  readonly off: () => void;
}
const windowLife = (tokens: WindowTokensShape, token: string | undefined): WindowLife => {
  let ended = false;
  const ends = new Set<() => void>();
  let resolve: (v: "released") => void = () => undefined;
  const whenEnded = new Promise<"released">((r) => (resolve = r));
  const end = () => {
    if (ended) return;
    ended = true;
    resolve("released");
    for (const f of [...ends]) f();
    ends.clear();
  };
  let off: () => void = () => undefined;
  if (token !== undefined) {
    if (tokens.hostOf(token) === undefined) end();
    else off = tokens.onRelease(token, end);
  }
  return {
    ended: () => ended,
    whenEnded,
    onEnd: (f) => {
      if (ended) f();
      else ends.add(f);
    },
    off: () => off(),
  };
};

/** A renderer socket relayed to one host socket. `hold`: the window's own sockets may start the link; cap sockets may not. */
const wsRelay = (link: HostLink, target: string, hold: boolean, life: WindowLife) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* Effect.addFinalizer(() => Effect.sync(life.off));
    if (life.ended() || (!hold && !link.held())) return HttpServerResponse.empty({ status: HTTP_UNAVAILABLE });
    const release = link.acquire();
    yield* Effect.addFinalizer(() => Effect.sync(release));
    // The window's own socket is refused soon, so it does not hold back `local` as the window opens. A
    // device stream only starts in a window that is already up, and rides out a short drop here.
    const wait = hold ? REMOTE_PROXY_SOCKET_WAIT_MS : REMOTE_PROXY_WAIT_MS;
    const state = yield* Effect.promise(() => Promise.race([link.settled(wait), life.whenEnded]));
    // Not online (or the window closed while waiting): no upgrade at all, nothing reaches the host.
    if (state !== "online" || life.ended()) return HttpServerResponse.empty({ status: HTTP_UNAVAILABLE });
    const socket = yield* Effect.orDie(request.upgrade);
    const writer = yield* socket.writer;
    const toRenderer = yield* Queue.unbounded<Item, Cause.Done>();
    let host: WebSocket | undefined;
    let closed = false;
    const pending: Array<string | Uint8Array> = [];
    const closeRenderer = (code: number, reason?: string) => {
      if (closed) return;
      closed = true;
      Queue.offerUnsafe(toRenderer, new Socket.CloseEvent(sendable(code) ? code : GOING_AWAY, reason));
      Queue.endUnsafe(toRenderer);
    };
    const opened = link.verifiedSocket().then(
      ({ socket: tcp, route }) => {
        // The window closed while the host was being proven: its connection goes unused.
        if (closed) {
          tcp.destroy();
          return;
        }
        const ws = new WebSocket(`ws://${bracket(route.address)}:${route.port}${target}`, {
          createConnection: (() => tcp) as never,
          headers: link.signedHeaders("GET", target),
          perMessageDeflate: false,
          maxPayload: REMOTE_WS_MAX_PAYLOAD_BYTES,
        });
        host = ws;
        ws.once("unexpected-response", (_req, res: IncomingMessage) => {
          res.resume();
          tcp.destroy();
          closeRenderer(REMOTE_PROXY_CLOSE.hostRefused, String(res.statusCode ?? ""));
        });
        ws.once("open", () => {
          for (const m of pending.splice(0)) ws.send(m, { binary: typeof m !== "string" });
        });
        ws.on("message", (data: Buffer, isBinary: boolean) => {
          if (closed) return;
          Queue.offerUnsafe(toRenderer, isBinary ? new Uint8Array(data) : data.toString("utf8"));
        });
        ws.once("close", (code: number, reason: Buffer) => closeRenderer(code, reason.toString("utf8")));
        ws.once("error", () => closeRenderer(GOING_AWAY));
      },
      () => closeRenderer(REMOTE_PROXY_CLOSE.linkDown),
    );
    const endRelay = () => {
      host?.terminate();
      closeRenderer(REMOTE_PROXY_CLOSE.linkDown);
    };
    const offDown = link.onDown(endRelay);
    life.onEnd(endRelay);
    yield* Effect.addFinalizer(() => Effect.sync(offDown));
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => opened).pipe(
        Effect.andThen(
          Effect.sync(() => {
            closed = true;
            Queue.endUnsafe(toRenderer);
            if (host !== undefined && host.readyState <= WebSocket.OPEN) host.close(NORMAL);
          }),
        ),
      ),
    );
    // Host → renderer: in order, one for one; ends after a close event.
    yield* Effect.gen(function* () {
      for (;;) {
        const items = yield* Queue.takeAll(toRenderer);
        for (const item of items) {
          yield* writer.write(item);
          if (Socket.isCloseEvent(item)) return;
        }
      }
    }).pipe(Effect.ignore, Effect.forkScoped);
    // Renderer → host: each message as it came, held only until the host socket opens.
    yield* Effect.gen(function* () {
      const { pull } = yield* socket.reader;
      for (;;) {
        const batch = yield* pull;
        for (const m of batch) {
          if (host !== undefined && host.readyState === WebSocket.OPEN) host.send(m, { binary: typeof m !== "string" });
          else pending.push(m);
        }
      }
    }).pipe(Effect.ignore);
    return HttpServerResponse.empty();
  });

/** The client's own headers for a relayed answer: the host's bytes, never its policy. */
const clientHeaders = (answer: IncomingMessage): { headers: Record<string, string>; contentType: string; contentLength: number | undefined } => {
  const headers: Record<string, string> = { ...CLIENT_HEADERS };
  for (const name of FORWARD_RESPONSE_HEADERS) {
    const v = answer.headers[name];
    if (typeof v === "string") headers[name] = v;
  }
  const raw = (answer.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  const media = MEDIA_TYPE.test(raw);
  headers["content-disposition"] = media ? "inline" : "attachment";
  const length = Number(answer.headers["content-length"]);
  return { headers, contentType: media ? raw : OCTET_STREAM, contentLength: Number.isFinite(length) && length >= 0 ? length : undefined };
};

const httpRelay = (link: HostLink, target: string, life: WindowLife) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // A cap request never starts a link: only a window holds one.
    if (life.ended() || !link.held()) {
      life.off();
      return HttpServerResponse.empty({ status: HTTP_UNAVAILABLE });
    }
    const release = link.acquire();
    // Released however the request ends: answered, refused, cancelled or aborted (fix round 1, I5).
    yield* Effect.addFinalizer(() => Effect.sync(release));
    // A request aborted before its body is handed on drops its window listener at once (fix round 2);
    // once the body streams, the answer's own close drops it.
    let streaming = false;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (!streaming) life.off();
      }),
    );
    const state = yield* Effect.promise(() => Promise.race([link.settled(REMOTE_PROXY_WAIT_MS), life.whenEnded]));
    if (state !== "online" || life.ended()) {
      life.off();
      return HttpServerResponse.empty({ status: HTTP_UNAVAILABLE });
    }
    const method = request.method;
    const headers: Record<string, string> = { ...link.signedHeaders(method, target) };
    for (const name of FORWARD_REQUEST_HEADERS) {
      const v = request.headers[name];
      if (typeof v === "string") headers[name] = v;
    }
    const answer = yield* Effect.callback<IncomingMessage | undefined>((resume) => {
      const req = httpRequest({ method, path: target, headers, agent: link.agent, host: "remote" });
      req.once("response", (res) => resume(Effect.succeed(res)));
      req.once("error", () => resume(Effect.succeed(undefined)));
      req.end();
      // The window closed before the host answered: the request to the host ends now.
      life.onEnd(() => req.destroy());
      return Effect.sync(() => req.destroy());
    });
    if (answer === undefined || life.ended()) {
      answer?.destroy();
      life.off();
      return HttpServerResponse.empty({ status: answer === undefined && !life.ended() ? HTTP_BAD_GATEWAY : HTTP_UNAVAILABLE });
    }
    // The body outlives this handler: the link stays held until the answer closes.
    const bodyRelease = link.acquire();
    // Ends both legs: the host's answer, and the window's connection to this server.
    const incoming = NodeHttpServerRequest.toIncomingMessage(request) as IncomingMessage;
    const endRelay = () => {
      answer.destroy();
      incoming.socket.destroy();
    };
    const offDown = link.onDown(endRelay);
    life.onEnd(endRelay);
    streaming = true;
    answer.once("close", () => {
      bodyRelease();
      offDown();
      life.off();
    });
    const out = clientHeaders(answer);
    const body = NodeStream.fromReadable({ evaluate: () => answer });
    return HttpServerResponse.stream(body, {
      status: answer.statusCode ?? HTTP_BAD_GATEWAY,
      headers: out.headers,
      contentType: out.contentType,
      ...(out.contentLength === undefined ? {} : { contentLength: out.contentLength }),
    });
  });

/** `GET` (full token): the host's name and a new window token. `DELETE …?t=`: that token ends. */
const windowTokenRoute = (links: LinkManagerShape, tokens: WindowTokensShape, hostId: string) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.method === "DELETE") {
      const t = new URL(request.url, "http://proxy").searchParams.get(REMOTE_WINDOW_TOKEN_PARAM);
      if (t !== null && tokens.hostOf(t) === hostId) tokens.release(t);
      return HttpServerResponse.empty({ status: HTTP_NO_CONTENT });
    }
    if (request.method !== "GET") return HttpServerResponse.empty({ status: HTTP_NOT_FOUND });
    const link = yield* links.link(hostId).pipe(Effect.catchTag("NotFound", () => Effect.succeed(undefined)));
    if (link === undefined) return HttpServerResponse.empty({ status: HTTP_NOT_FOUND });
    return HttpServerResponse.jsonUnsafe({ hostId, name: link.hostName, token: tokens.mint(hostId) }, { headers: { "cache-control": "no-store" } });
  });

/** The window RPC server's WebSocket route (`RpcServer.makeProtocolWithHttpEffectWebsocket`). */
export type WindowRpcRoute = Effect.Effect<HttpServerResponse.HttpServerResponse, never, Scope.Scope | HttpServerRequest.HttpServerRequest>;

/** Proxied device sockets open now, per host (Task 12). */
type DeviceSocketCount = Map<string, number>;

const handler = (links: LinkManagerShape, tokens: WindowTokensShape, windowRpc: WindowRpcRoute, deviceSockets: DeviceSocketCount) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const parsed = parseProxyPath(request.url);
    if (parsed === undefined) return HttpServerResponse.empty({ status: HTTP_NOT_FOUND });
    const { hostId, route } = parsed;
    if (route === REMOTE_WINDOW_TOKEN_PATH) return yield* windowTokenRoute(links, tokens, hostId);
    const isUpgrade = (request.headers["upgrade"] ?? "").toLowerCase() === "websocket";
    // A window's token (never the full token) ties what it opens to that window's life, from now.
    const token = new URL(request.url, "http://proxy").searchParams.get(TOKEN_QUERY_PARAM);
    const life = windowLife(tokens, token !== null && tokens.hostOf(token) === hostId ? token : undefined);
    if (route === REMOTE_WINDOW_RPC_PATH) {
      if (!isUpgrade) {
        life.off();
        return HttpServerResponse.empty({ status: HTTP_NOT_FOUND });
      }
      // The window's own RPC socket ends when its window closes (fix round 1, M6).
      const incoming = NodeHttpServerRequest.toIncomingMessage(request) as IncomingMessage;
      life.onEnd(() => incoming.socket.destroy());
      incoming.socket.once("close", life.off);
      return yield* windowRpc.pipe(Effect.provideService(WindowHost, { hostId }));
    }
    const notFound = () => {
      life.off();
      return HttpServerResponse.empty({ status: HTTP_NOT_FOUND });
    };
    if (route !== RPC_PATH && route !== DEVICE_PATH && route !== FILES_PATH && route !== TEST_REPORT_PATH) return notFound();
    if ((route === RPC_PATH || route === DEVICE_PATH) && !isUpgrade) return notFound();
    const target = hostTarget(request.url, route);
    if (route === RPC_PATH) {
      const link = yield* links.link(hostId).pipe(Effect.catchTag("NotFound", () => Effect.succeed(undefined)));
      if (link === undefined) return notFound();
      return yield* wsRelay(link, target, true, life);
    }
    // A cap route never makes a link (Task 12): with none now, nothing is dialled and no key is opened.
    const link = links.existing(hostId);
    if (link === undefined) {
      life.off();
      return HttpServerResponse.empty({ status: HTTP_UNAVAILABLE });
    }
    if (route !== DEVICE_PATH) return yield* httpRelay(link, target, life);
    const open = deviceSockets.get(hostId) ?? 0;
    if (open >= REMOTE_PROXY_DEVICE_SOCKETS_MAX) {
      life.off();
      return HttpServerResponse.empty({ status: HTTP_UNAVAILABLE });
    }
    deviceSockets.set(hostId, open + 1);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        const left = (deviceSockets.get(hostId) ?? 1) - 1;
        if (left <= 0) deviceSockets.delete(hostId);
        else deviceSockets.set(hostId, left);
      }),
    );
    return yield* wsRelay(link, target, false, life);
  });

export const proxyRoute = (windowRpc: WindowRpcRoute) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const links = yield* LinkManager;
      const tokens = yield* WindowTokens;
      yield* router.add("*", `${REMOTE_PROXY_PREFIX}/*`, handler(links, tokens, windowRpc, new Map()));
    }),
  );
