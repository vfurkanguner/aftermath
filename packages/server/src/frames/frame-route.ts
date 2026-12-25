import { open } from "node:fs/promises";
import { extname, sep } from "node:path";
import { FRAME_PATH, HTML_BLOCK_FILE, MCP_APP_VIEW_FILE, mcpAppCsp } from "@aftermath/contracts";
import { Effect, Option, Stream } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http";
import { NodeStream } from "@effect/platform-node";
import { isInsideDir } from "../fs/physical-path.js";
import { OPEN_FLAGS, provenAt } from "../media/grants.js";
import { PICKER } from "./design-picker.js";
import { HtmlRenders, type RenderEntry } from "./html-renders.js";

/*
 * `GET`/`HEAD FRAME_PATH/<cap>/<path>` (spec 2026-12-07 §3.3): an HTML render's files, token-free
 * (the cap is the capability). Every response carries a CSP whose `sandbox` makes the document an
 * opaque origin even opened top level; it may load https resources and its own cap's files, and
 * nothing else (the desktop main also cancels private-network targets from render frames). A
 * request whose Host is not the loopback (DNS rebinding) is refused.
 */

const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_TOO_LARGE = 413;
/** The largest file a render serves. */
export const FRAME_FILE_MAX_BYTES = 64 * 1024 * 1024;
const MAX_SEGMENTS = 32;
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/;

/** Content types by extension; anything else is served as bytes (`nosniff` keeps it inert). */
const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};
const BYTES = "application/octet-stream";

export const contentTypeOf = (name: string): string => TYPES[extname(name).toLowerCase()] ?? BYTES;

/** The CSP of a render's responses; `self` is the cap's own path prefix on this server. */
export const frameCsp = (self: string): string =>
  [
    "sandbox allow-scripts allow-forms",
    "default-src 'none'",
    `script-src 'unsafe-inline' 'unsafe-eval' ${self} https:`,
    `style-src 'unsafe-inline' ${self} https:`,
    `img-src ${self} data: blob: https:`,
    `font-src ${self} data: https:`,
    `media-src ${self} data: blob: https:`,
    "connect-src https:",
    "frame-src https:",
    // No workers: a worker's requests carry no frame, so the main could not tell them from the app's.
    "worker-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");

/**
 * The CSP of an artifact's responses: its own files and inline code, nothing else. An artifact opens
 * by itself when an agent publishes it, so a page that could reach the network would be a way out
 * for an agent whose sandbox has none (a request's URL alone carries data).
 */
export const artifactCsp = (self: string): string =>
  [
    "sandbox allow-scripts allow-forms",
    "default-src 'none'",
    `script-src 'unsafe-inline' 'unsafe-eval' ${self}`,
    `style-src 'unsafe-inline' ${self}`,
    `img-src ${self} data: blob:`,
    `font-src ${self} data:`,
    `media-src ${self} data: blob:`,
    `connect-src ${self}`,
    "frame-src 'none'",
    "worker-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");

const headersFor = (self: string, type: string, csp = frameCsp(self)) => ({
  "content-type": type,
  "content-security-policy": csp,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "cross-origin-resource-policy": "cross-origin",
});

const notFound = () =>
  HttpServerResponse.empty({ status: HTTP_NOT_FOUND, headers: { "content-security-policy": "default-src 'none'; sandbox" } });

/**
 * The raw path after `FRAME_PATH/`: the cap, then the file's segments, each percent-decoded and
 * checked (no `.`/`..`, empty, separator or NUL segment); `null` when it is not one.
 */
export const parseFramePath = (rawUrl: string): { cap: string; segments: string[] } | null => {
  // An absolute-form target (`http://host/frame/…`) is reduced to its raw path.
  const target = rawUrl.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "");
  const query = target.search(/[?#]/);
  const path = query === -1 ? target : target.slice(0, query);
  const prefix = `${FRAME_PATH}/`;
  if (!path.startsWith(prefix)) return null;
  const parts = path.slice(prefix.length).split("/");
  const cap = parts.shift();
  if (cap === undefined || !/^[A-Za-z0-9_-]{16,128}$/.test(cap)) return null;
  if (parts.length === 0 || parts.length > MAX_SEGMENTS) return null;
  const segments: string[] = [];
  for (const raw of parts) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (segment === "" || segment === "." || segment === ".." || /[/\\\0]/.test(segment)) return null;
    segments.push(segment);
  }
  return { cap, segments };
};

/** Serves one file of a file render: inside its directory, symlink-free, a regular file. */
const serveFile = (entry: Extract<RenderEntry, { kind: "file" }>, segments: string[], self: string, head: boolean) =>
  Effect.gen(function* () {
    const target = `${entry.dir}${sep}${segments.join(sep)}`;
    if (!isInsideDir(entry.dir, target)) return notFound();
    const handle = yield* Effect.acquireRelease(
      Effect.promise(() => open(target, OPEN_FLAGS).catch(() => null)),
      (h) => (h === null ? Effect.void : Effect.promise(() => h.close().catch(() => undefined))),
    );
    if (handle === null) return notFound();
    const stats = yield* Effect.promise(() => handle.stat().catch(() => null));
    if (stats === null || !stats.isFile()) return notFound();
    // The opened inode sits at this exact, symlink-free path, inside the thread's confinement.
    if (provenAt(target, stats, entry.confinement) !== "ok") return notFound();
    if (stats.size > FRAME_FILE_MAX_BYTES) return HttpServerResponse.empty({ status: HTTP_TOO_LARGE });
    const picker = entry.pick === true && contentTypeOf(target).startsWith("text/html") ? PICKER : null;
    const size = stats.size + (picker?.byteLength ?? 0);
    const headers = {
      ...headersFor(self, contentTypeOf(target), entry.closed === true ? artifactCsp(self) : frameCsp(self)),
      // A `<link rel=dns-prefetch>` is a request no CSP covers.
      ...(entry.closed === true ? { "x-dns-prefetch-control": "off" } : {}),
      "content-length": String(size),
    };
    if (head || size === 0) return HttpServerResponse.empty({ status: 200, headers });
    const body = NodeStream.fromReadable({ evaluate: () => handle.createReadStream({ autoClose: false }) });
    return HttpServerResponse.stream(picker === null ? body : Stream.concat(body, Stream.succeed(picker)), { status: 200, contentLength: size, headers });
  });

export const frameHandler = (renders: HtmlRenders["Service"]) => (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return HttpServerResponse.empty({ status: HTTP_METHOD_NOT_ALLOWED, headers: { allow: "GET, HEAD" } });
    }
    const host = request.headers["host"] ?? "";
    if (!LOOPBACK_HOST.test(host)) return notFound();
    const parsed = parseFramePath(request.url);
    if (parsed === null) return notFound();
    const found = renders.lookup(parsed.cap);
    if (Option.isNone(found)) return notFound();
    const entry = found.value;
    const self = `http://${host}${FRAME_PATH}/${parsed.cap}/`;
    const head = request.method === "HEAD";
    if (entry.kind === "mcp-app") {
      // One file, under the view's own CSP: only the origins its server declared.
      if (parsed.segments.length !== 1 || parsed.segments[0] !== MCP_APP_VIEW_FILE) return notFound();
      const headers = {
        ...headersFor(self, contentTypeOf(MCP_APP_VIEW_FILE), mcpAppCsp(self, entry.csp)),
        "content-length": String(entry.html.byteLength),
      };
      return head
        ? HttpServerResponse.empty({ status: 200, headers })
        : HttpServerResponse.uint8Array(entry.html, { status: 200, headers });
    }
    if (entry.kind === "block") {
      // A block has one file; its relative links resolve under the cap and find nothing.
      if (parsed.segments.length !== 1 || parsed.segments[0] !== HTML_BLOCK_FILE) return notFound();
      const screen = entry.screen === true;
      const html = screen ? Buffer.concat([entry.html, PICKER]) : entry.html;
      const headers = {
        ...headersFor(self, contentTypeOf(HTML_BLOCK_FILE), screen ? artifactCsp(self) : frameCsp(self)),
        ...(screen ? { "x-dns-prefetch-control": "off" } : {}),
        "content-length": String(html.byteLength),
      };
      return head
        ? HttpServerResponse.empty({ status: 200, headers })
        : HttpServerResponse.uint8Array(html, { status: 200, headers });
    }
    return yield* serveFile(entry, parsed.segments, self, head);
  });

export const frameRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const renders = yield* HtmlRenders;
    yield* router.add("*", `${FRAME_PATH}/*`, frameHandler(renders));
  }),
);
