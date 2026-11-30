import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { CardInvalid, TEST_REPORT_CAP_PARAM, TEST_REPORT_PATH } from "@aftermath/contracts";
import { NodeStream } from "@effect/platform-node";
import { Context, Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import * as CardRuns from "../db/card-runs.js";
import { isInsideDir } from "../fs/physical-path.js";
import { OPEN_FLAGS } from "../media/grants.js";

/*
 * A card's kept HTML report for the system browser (phase 13, Task 3). `OpenTestReport` grants a
 * capability for the card's newest kept `report.html` (inside `<dataDir>/test-reports`, symlink
 * free, a regular file); `GET /test-report?cap=…` serves exactly that inode. The page was written
 * by the project's e2e reporter from agent-written tests, so it is served as a sandboxed document
 * with an opaque origin: its own inline script may run to draw it, but it gets no fetch, XHR or
 * socket (`connect-src 'none'`), loads nothing from anywhere, has no same-origin access to the
 * app's server, and opens no popups. It CAN still navigate itself (CSP has no navigate-to), which
 * could carry the page's own content elsewhere; that content is the test author's, so this is
 * accepted. Do not put anything else into the page on the strength of "it reaches nothing".
 * A capability works only while its report is the card's newest kept one (a newer report revokes
 * it), and capabilities live in memory and die with the server.
 */

/** 256 random bits per capability. */
const CAP_BYTES = 32;
/** Capabilities kept at most; the least recently used goes first. */
const MAX_CAPS = 256;
const HTML_REPORT_SUFFIX = ".html";
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const ALLOWED_METHODS = "GET, HEAD";
const HTML_TYPE = "text/html; charset=utf-8";

/**
 * Inline script and styles only (the reporter writes one self-contained page), embedded media as
 * `data:`/`blob:`, and nothing else: no fetch, no navigation target, no form, no frame. `sandbox`
 * without `allow-same-origin` gives the page an opaque origin.
 */
const REPORT_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "media-src data: blob:",
  "font-src data:",
  "connect-src 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "sandbox allow-scripts",
].join("; ");

const HEADERS = {
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
  "content-security-policy": REPORT_CSP,
} as const;

interface Entry {
  readonly cardId: string;
  /** The report path as stored on the run (the card's newest report while the cap is valid). */
  readonly stored: string;
  readonly realPath: string;
  readonly dev: number;
  readonly ino: number;
}

export interface TestReportCapsShape {
  /** The card's newest kept HTML report as `TEST_REPORT_PATH?cap=…`, or `CardInvalid("test-report")`. */
  readonly grant: (cardId: string) => Effect.Effect<string, CardInvalid>;
  /** The entry, only while its report is still the card's newest kept one (else revoked). */
  readonly lookup: (cap: string) => Effect.Effect<Option.Option<Entry>>;
}

export class TestReportCaps extends Context.Service<TestReportCaps, TestReportCapsShape>()(
  "aftermath/TestReportCaps",
) {}

/** The map key: the cap's sha256, so a lookup's timing says nothing about a guess. */
const keyOf = (cap: string): string => createHash("sha256").update(cap).digest("hex");

const realOrNull = (path: string): string | null => {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
};

/** `reportsDir`: `<dataDir>/test-reports`, the only place a granted page may sit. */
export const testReportCapsLayer = (reportsDir: string) =>
  Layer.effect(
    TestReportCaps,
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      const withDb = Effect.provideContext(db);
      /** Insertion order is recency. */
      const byKey = new Map<string, Entry>();
      const byIdentity = new Map<string, string>();
      const refused = () => Effect.fail(new CardInvalid({ reason: "test-report" }));

      /** Drops every capability of `cardId` (a newer report replaced the one they serve). */
      const revokeCard = (cardId: string, except?: string): void => {
        for (const [key, entry] of byKey) {
          if (entry.cardId !== cardId || entry.stored === except) continue;
          byKey.delete(key);
          byIdentity.delete(`${entry.dev}:${entry.ino}:${entry.realPath}`);
        }
      };

      const remember = (entry: Entry): string => {
        revokeCard(entry.cardId, entry.stored);
        const identity = `${entry.dev}:${entry.ino}:${entry.realPath}`;
        const old = byIdentity.get(identity);
        if (old !== undefined) byKey.delete(keyOf(old));
        const cap = randomBytes(CAP_BYTES).toString("base64url");
        byKey.set(keyOf(cap), entry);
        byIdentity.set(identity, cap);
        while (byKey.size > MAX_CAPS) {
          const oldest = byKey.keys().next();
          if (oldest.done === true) break;
          const evicted = byKey.get(oldest.value);
          byKey.delete(oldest.value);
          if (evicted !== undefined) byIdentity.delete(`${evicted.dev}:${evicted.ino}:${evicted.realPath}`);
        }
        return cap;
      };

      const grant: TestReportCapsShape["grant"] = (cardId) =>
        Effect.gen(function* () {
          const report = yield* CardRuns.latestTestReport(cardId).pipe(withDb);
          const path = Option.isSome(report) ? report.value.reportPath : undefined;
          if (path === undefined || !path.endsWith(HTML_REPORT_SUFFIX)) return yield* refused();
          const root = realOrNull(reportsDir);
          const real = realOrNull(path);
          // Inside the kept reports, with no link anywhere below them (the data dir's own parents
          // may be links, e.g. macOS's /var → /private/var).
          const rel = relative(reportsDir, path);
          if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return yield* refused();
          if (root === null || real === null || real !== join(root, rel) || !isInsideDir(root, real)) return yield* refused();
          const stats = yield* Effect.promise(async () => {
            const handle = await open(real, OPEN_FLAGS).catch(() => null);
            if (handle === null) return null;
            try {
              const s = await handle.stat();
              return s.isFile() ? s : null;
            } finally {
              await handle.close().catch(() => undefined);
            }
          });
          if (stats === null) return yield* refused();
          const cap = remember({ cardId, stored: path, realPath: real, dev: stats.dev, ino: stats.ino });
          return `${TEST_REPORT_PATH}?${TEST_REPORT_CAP_PARAM}=${cap}`;
        });

      const lookup: TestReportCapsShape["lookup"] = (cap) =>
        Effect.gen(function* () {
          const key = keyOf(cap);
          const entry = byKey.get(key);
          if (entry === undefined) return Option.none<Entry>();
          const newest = yield* CardRuns.latestTestReport(entry.cardId).pipe(withDb);
          if (Option.isNone(newest) || newest.value.reportPath !== entry.stored) {
            revokeCard(entry.cardId, Option.isNone(newest) ? undefined : newest.value.reportPath);
            return Option.none<Entry>();
          }
          byKey.delete(key);
          byKey.set(key, entry);
          return Option.some(entry);
        }).pipe(Effect.catchCause(() => Effect.succeed(Option.none<Entry>())));

      return TestReportCaps.of({ grant, lookup });
    }),
  );

const empty = (status: number, headers: Record<string, string> = {}) =>
  HttpServerResponse.empty({ status, headers: { ...HEADERS, ...headers } });

const handler = (caps: TestReportCapsShape) => (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return empty(HTTP_METHOD_NOT_ALLOWED, { allow: ALLOWED_METHODS });
    }
    const cap = new URL(request.url, "http://localhost").searchParams.get(TEST_REPORT_CAP_PARAM);
    if (cap === null || cap === "") return empty(HTTP_NOT_FOUND);
    const granted = yield* caps.lookup(cap);
    if (Option.isNone(granted)) return empty(HTTP_NOT_FOUND);
    const entry = granted.value;
    // Closed by the request scope's finalizer, after the body has been written.
    const handle = yield* Effect.acquireRelease(
      Effect.promise(() => open(entry.realPath, OPEN_FLAGS).catch(() => null)),
      (h) => (h === null ? Effect.void : Effect.promise(() => h.close().catch(() => undefined))),
    );
    if (handle === null) return empty(HTTP_NOT_FOUND);
    const stats = yield* Effect.promise(() => handle.stat().catch(() => null));
    // The same inode, still at its symlink-free path.
    if (stats === null || !stats.isFile() || stats.dev !== entry.dev || stats.ino !== entry.ino) return empty(HTTP_NOT_FOUND);
    if (realOrNull(entry.realPath) !== entry.realPath) return empty(HTTP_NOT_FOUND);
    const headers = { ...HEADERS, "content-length": String(stats.size) };
    if (stats.size === 0 || request.method === "HEAD") {
      return HttpServerResponse.empty({ status: HTTP_OK, headers: { ...headers, "content-type": HTML_TYPE } });
    }
    // Streamed from the fd, never buffered whole (an embedded-media report can be large).
    const body = NodeStream.fromReadable({ evaluate: () => handle.createReadStream({ autoClose: false }) });
    return HttpServerResponse.stream(body, { status: HTTP_OK, contentType: HTML_TYPE, contentLength: stats.size, headers });
  });

/** `GET`/`HEAD TEST_REPORT_PATH?cap=…`: token-free like `/files`; serves only granted reports. */
export const testReportRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const caps = yield* TestReportCaps;
    yield* router.add("*", TEST_REPORT_PATH, handler(caps));
  }),
);
