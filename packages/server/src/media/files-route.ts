import { open } from "node:fs/promises";
import { FILE_CAP_PARAM, FILES_PATH } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { NodeHttpServerRequest, NodeStream } from "@effect/platform-node";
import type { IncomingMessage, ServerResponse } from "node:http";
import { CapAccess, type CapAccessShape } from "../remote/cap-access.js";
import { MediaGrants, OPEN_FLAGS, provenAt } from "./grants.js";
import { SNIFF_BYTES, sniffHead } from "./sniff.js";

const HTTP_OK = 200;
const HTTP_PARTIAL = 206;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_UNSUPPORTED_MEDIA = 415;
const HTTP_RANGE_NOT_SATISFIABLE = 416;
const ALLOWED_METHODS = "GET, HEAD";

/** Sent with every response: never sniffed, never cached, never run as a document. */
const BASE_HEADERS = {
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; sandbox",
} as const;

const empty = (status: number, headers: Record<string, string> = {}) =>
  HttpServerResponse.empty({ status, headers: { ...BASE_HEADERS, ...headers } });

const notFound = () => empty(HTTP_NOT_FOUND);

type RangeResult =
  | { readonly type: "full" }
  | { readonly type: "partial"; readonly start: number; readonly end: number }
  | { readonly type: "unsatisfiable" };

const SINGLE_RANGE = /^bytes=(\d*)-(\d*)$/;

const parseOffset = (digits: string): number | null => {
  if (digits === "") return null;
  const value = Number(digits);
  return Number.isSafeInteger(value) ? value : Number.NaN;
};

/**
 * One `bytes=` range against `size`. No header, a malformed one, or several ranges
 * serve the whole file; a range starting at or past the end (or any range of an
 * empty file) is unsatisfiable.
 */
export const parseRange = (header: string | undefined, size: number): RangeResult => {
  if (header === undefined) return { type: "full" };
  const match = SINGLE_RANGE.exec(header.trim());
  if (match === null) return { type: "full" };
  const first = parseOffset(match[1] ?? "");
  const last = parseOffset(match[2] ?? "");
  if (Number.isNaN(first) || Number.isNaN(last)) return { type: "full" };
  if (first === null) {
    // `bytes=-n`: the last n bytes.
    if (last === null) return { type: "full" };
    if (last === 0 || size === 0) return { type: "unsatisfiable" };
    return { type: "partial", start: Math.max(0, size - last), end: size - 1 };
  }
  if (last !== null && last < first) return { type: "full" };
  if (size === 0 || first >= size) return { type: "unsatisfiable" };
  return { type: "partial", start: first, end: last === null ? size - 1 : Math.min(last, size - 1) };
};

const handler = (grants: MediaGrants["Service"], access: CapAccessShape) => (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return empty(HTTP_METHOD_NOT_ALLOWED, { allow: ALLOWED_METHODS });
    }
    // Only the capability is read; `path`, `token` and anything else are ignored.
    const cap = new URL(request.url, "http://localhost").searchParams.get(FILE_CAP_PARAM);
    if (cap === null || cap === "") return notFound();
    const granted = grants.lookup(cap);
    if (Option.isNone(granted)) return notFound();
    const entry = granted.value;
    // Remote access (Task 12): held in the access registry under the cap's project FIRST, then
    // checked against the caller's grants (fix round 1, I1), so an ungrant between the two still
    // ends the transfer. Released when the response closes, whatever it is.
    const incoming = NodeHttpServerRequest.toIncomingMessage(request) as IncomingMessage;
    const response = NodeHttpServerRequest.toServerResponse(request) as ServerResponse;
    let removed = false;
    const release = yield* access.hold(entry.project, () => {
      removed = true;
      incoming.socket?.destroy();
    });
    if (response.writableFinished || response.destroyed) release();
    else response.once("close", release);
    // A cap of a project the caller may not use reads like no cap at all.
    if (!(yield* access.allows(entry.project)) || removed) return notFound();

    // Closed by the request scope's finalizer, after the body has been written.
    const handle = yield* Effect.acquireRelease(
      Effect.promise(() => open(entry.realPath, OPEN_FLAGS).catch(() => null)),
      (h) => (h === null ? Effect.void : Effect.promise(() => h.close().catch(() => undefined))),
    );
    if (handle === null) return notFound();
    const stats = yield* Effect.promise(() => handle.stat().catch(() => null));
    if (stats === null || !stats.isFile() || stats.dev !== entry.dev || stats.ino !== entry.ino) {
      return notFound();
    }
    // The same proof as at grant time: the inode still sits at its symlink-free path, in a root.
    if (provenAt(entry.realPath, stats, entry.confinement) !== "ok") return notFound();

    // Re-sniffed on every request: the bytes, not the grant, decide the type.
    const head = new Uint8Array(Math.min(SNIFF_BYTES, stats.size));
    const read = yield* Effect.promise(() =>
      handle.read(head, 0, head.byteLength, 0).catch(() => null),
    );
    if (read === null) return notFound();
    const sniffed = yield* Effect.promise(() => sniffHead(head.subarray(0, read.bytesRead)));
    if (sniffed === null || sniffed.mime !== entry.mime) return empty(HTTP_UNSUPPORTED_MEDIA);

    const size = stats.size;
    const headers = {
      ...BASE_HEADERS,
      "content-type": sniffed.mime,
      "accept-ranges": "bytes",
    };
    const range = parseRange(request.headers["range"], size);
    if (range.type === "unsatisfiable") {
      return HttpServerResponse.empty({
        status: HTTP_RANGE_NOT_SATISFIABLE,
        headers: { ...headers, "content-range": `bytes */${size}`, "content-length": "0" },
      });
    }
    const start = range.type === "partial" ? range.start : 0;
    const end = range.type === "partial" ? range.end : size - 1;
    const length = size === 0 ? 0 : end - start + 1;
    const status = range.type === "partial" ? HTTP_PARTIAL : HTTP_OK;
    const rangeHeaders =
      range.type === "partial" ? { "content-range": `bytes ${start}-${end}/${size}` } : {};
    if (length === 0) {
      return HttpServerResponse.empty({
        status,
        headers: { ...headers, ...rangeHeaders, "content-length": "0" },
      });
    }
    // Streamed from the fd, never buffered whole; HEAD sends these headers and no body.
    // A read error mid-body ends the response; the client sees a short body, never a path.
    const body = NodeStream.fromReadable({
      evaluate: () => handle.createReadStream({ start, end, autoClose: false }),
    });
    return HttpServerResponse.stream(body, {
      status,
      contentType: sniffed.mime,
      contentLength: length,
      headers: { ...headers, ...rangeHeaders, "content-length": String(length) },
    });
  });

/**
 * `GET`/`HEAD /files?cap=…`: the one token-free route. Serves only granted inodes.
 * `HttpRouter.add` with the grants captured at layer build, so the route needs no
 * per-request service.
 */
export const filesRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const grants = yield* MediaGrants;
    const access = yield* CapAccess;
    yield* router.add("*", FILES_PATH, handler(grants, access));
  }),
);
