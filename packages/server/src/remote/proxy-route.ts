import { type IncomingMessage, request as httpRequest } from "node:http";
import {
  DEVICE_PATH,
  FILES_PATH,
  REMOTE_HOST_ID_PATTERN,
  REMOTE_PROXY_CLOSE,
  REMOTE_PROXY_PREFIX,
  REMOTE_PROXY_WAIT_MS,
  RPC_PATH,
  TEST_REPORT_PATH,
  TOKEN_QUERY_PARAM,
} from "@aftermath/contracts";
import { NodeStream } from "@effect/platform-node";
import { type Cause, Effect, Queue } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import WebSocket from "ws";
import { type HostLink, LinkManager, type LinkManagerShape } from "./link-manager.js";

/*
 * The client's proxy (remote-access spec, "The client: proxy, windows and UI"): on this Mac's own
 * loopback server, `/remote/<hostId>/rpc` (token-guarded, like `/rpc`) and the pass-through cap
 * routes `/remote/<hostId>/{files,device,test-report}` (token-free, like their local twins: the
 * capability in the query is the authority, and the host checks it).
 *
 * Each renderer socket gets one host socket: a new connection that proved the pinned key, then a
 * signed upgrade of the same path and query (the renderer's token removed). Messages are relayed one
 * for one, text as text and binary as binary, never parsed, batched or rewritten. HTTP is relayed
 * with its range headers, the request signed, the body streamed. A link that is not `online`
 * refuses (the window's link overlay says why); a host that refuses the upgrade closes the renderer
 * socket with `REMOTE_PROXY_CLOSE.hostRefused`.
 */

const HTTP_NOT_FOUND = 404;
/** `GET /remote/<hostId>/name` (token-guarded): the paired host's name, for its window title. */
export const NAME_ROUTE = "/name";
const HTTP_UNAVAILABLE = 503;
const HTTP_BAD_GATEWAY = 502;
/** The renderer-facing routes, after `/remote/<hostId>`. */
const RELAYED = new Set<string>([RPC_PATH, FILES_PATH, DEVICE_PATH, TEST_REPORT_PATH]);
/** Cap routes pass the loopback token guard (their capability is the authority). */
const CAP_ROUTES = new Set<string>([FILES_PATH, DEVICE_PATH, TEST_REPORT_PATH]);
/** Request headers a cap request carries on to the host. */
const FORWARD_REQUEST_HEADERS = ["range", "if-range", "if-none-match", "if-modified-since", "accept"] as const;
/** Response headers the host's answer carries back. */
const FORWARD_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "cache-control",
  "content-disposition",
  "content-security-policy",
  "etag",
  "last-modified",
  "x-content-type-options",
] as const;
/** Close codes a peer may send in a close frame (RFC 6455 §7.4). */
const sendable = (code: number): boolean => (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);
const GOING_AWAY = 1001;
const NORMAL = 1000;

const rawPathname = (url: string): string => {
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
};

/** `/remote/<hostId>/<route>` → its parts; undefined for anything else. */
export const parseProxyPath = (url: string): { readonly hostId: string; readonly route: string } | undefined => {
  const path = rawPathname(url);
  if (!path.startsWith(`${REMOTE_PROXY_PREFIX}/`)) return undefined;
  const rest = path.slice(REMOTE_PROXY_PREFIX.length + 1);
  const slash = rest.indexOf("/");
  if (slash <= 0) return undefined;
  const hostId = rest.slice(0, slash);
  const route = rest.slice(slash);
  if (!REMOTE_HOST_ID_PATTERN.test(hostId)) return undefined;
  return { hostId, route };
};

/** Exactly `/remote/<hostId>/{files,device,test-report}`: exempt from the loopback token guard, like `/files`. */
export const isRemoteCapPath = (url: string): boolean => {
  const parsed = parseProxyPath(url);
  return parsed !== undefined && CAP_ROUTES.has(parsed.route);
};

/** The host-side target: the route and the renderer's query without its loopback token. */
const hostTarget = (url: string, route: string): string => {
  const parsed = new URL(url, "http://proxy");
  parsed.searchParams.delete(TOKEN_QUERY_PARAM);
  const query = parsed.searchParams.toString();
  return query === "" ? route : `${route}?${query}`;
};

const bracket = (address: string): string => (address.includes(":") ? `[${address}]` : address);

type Item = string | Uint8Array | Socket.CloseEvent;

const wsRelay = (link: HostLink, target: string) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const release = link.acquire();
    yield* Effect.addFinalizer(() => Effect.sync(release));
    const state = yield* Effect.promise(() => link.settled(REMOTE_PROXY_WAIT_MS));
    // Not online: no upgrade at all, nothing reaches the host.
    if (state !== "online") return HttpServerResponse.empty({ status: HTTP_UNAVAILABLE });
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
        const ws = new WebSocket(`ws://${bracket(route.address)}:${route.port}${target}`, {
          createConnection: (() => tcp) as never,
          headers: link.signedHeaders("GET", target),
          perMessageDeflate: false,
          maxPayload: 0,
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

const httpRelay = (link: HostLink, target: string) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const release = link.acquire();
    const state = yield* Effect.promise(() => link.settled(REMOTE_PROXY_WAIT_MS));
    if (state !== "online") {
      release();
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
      return Effect.sync(() => req.destroy());
    });
    if (answer === undefined) {
      release();
      return HttpServerResponse.empty({ status: HTTP_BAD_GATEWAY });
    }
    answer.once("close", release);
    const out: Record<string, string> = {};
    for (const name of FORWARD_RESPONSE_HEADERS) {
      const v = answer.headers[name];
      if (typeof v === "string") out[name] = v;
    }
    const contentType = out["content-type"];
    const contentLength = out["content-length"];
    delete out["content-type"];
    delete out["content-length"];
    const body = NodeStream.fromReadable({ evaluate: () => answer });
    return HttpServerResponse.stream(body, {
      status: answer.statusCode ?? HTTP_BAD_GATEWAY,
      headers: out,
      ...(contentType === undefined ? {} : { contentType }),
      ...(contentLength === undefined ? {} : { contentLength: Number(contentLength) }),
    });
  });

const handler = (links: LinkManagerShape) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const parsed = parseProxyPath(request.url);
    if (parsed === undefined || (!RELAYED.has(parsed.route) && parsed.route !== NAME_ROUTE)) return HttpServerResponse.empty({ status: HTTP_NOT_FOUND });
    const link = yield* links.link(parsed.hostId).pipe(Effect.catchTag("NotFound", () => Effect.succeed(undefined)));
    if (link === undefined) return HttpServerResponse.empty({ status: HTTP_NOT_FOUND });
    // Electron main titles a host's window with this (token-guarded, local only): the name, nothing else.
    if (parsed.route === NAME_ROUTE) return HttpServerResponse.jsonUnsafe({ hostId: link.hostId, name: link.hostName }, { headers: { "cache-control": "no-store" } });
    const target = hostTarget(request.url, parsed.route);
    const isUpgrade = (request.headers["upgrade"] ?? "").toLowerCase() === "websocket";
    if (parsed.route === RPC_PATH || parsed.route === DEVICE_PATH) {
      if (!isUpgrade) return HttpServerResponse.empty({ status: HTTP_NOT_FOUND });
      return yield* wsRelay(link, target);
    }
    return yield* httpRelay(link, target);
  });

export const proxyRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const links = yield* LinkManager;
    yield* router.add("*", `${REMOTE_PROXY_PREFIX}/*`, handler(links));
  }),
);

