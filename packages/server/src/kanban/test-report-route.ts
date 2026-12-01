import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { CardInvalid, REMOTE_TEST_REPORT_COPIES_MAX, TEST_REPORT_CAP_PARAM, TEST_REPORT_PATH } from "@aftermath/contracts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { NodeHttpServerRequest, NodeStream } from "@effect/platform-node";
import { Context, Effect, Layer, Option } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import * as CardRuns from "../db/card-runs.js";
import { isInsideDir } from "../fs/physical-path.js";
import { projectOfCard } from "../db/remote-grants.js";
import { OPEN_FLAGS } from "../media/grants.js";
import { CapAccess, type CapAccessShape, type CapProject, capOfProject } from "../remote/cap-access.js";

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
 *
 * Remote access (Task 12): a capability records its card's project; a paired account is served it
 * only while that project is granted to it (the owner's Macs and this Mac's window always), else
 * the same bare 404 an unknown capability gets. A host's report viewed from its window on another
 * Mac is copied there (`grantCopy`): the same route, sandbox and opaque origin serve the copy from
 * that Mac's own server to its system browser, and the copy's capability answers this Mac's own
 * window only.
 */

/** 256 random bits per capability. */
const CAP_BYTES = 32;
/** Capabilities kept at most; the least recently used goes first. */
const MAX_CAPS = 256;
const HTML_REPORT_SUFFIX = ".html";
/** Copies of other hosts' reports: this Mac's user only. */
const COPIES_DIR_MODE = 0o700;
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
  /** Null for a copy of another host's report (`grantCopy`): no newer report revokes it. */
  readonly cardId: string | null;
  /** Task 12: the card's project (null: this Mac's own window and the owner's Macs only). */
  readonly project: CapProject;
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
  /**
   * Task 12: a copy of another host's report, at `path` inside `copiesDir`, as
   * `TEST_REPORT_PATH?cap=…`; `None` when it is not a regular file there.
   */
  readonly grantCopy: (path: string) => Effect.Effect<Option.Option<string>>;
  /**
   * Task 12: a fresh file path for the next copy inside `copiesDir` (made `0700`; the oldest copies
   * beyond `REMOTE_TEST_REPORT_COPIES_MAX` are removed first); null without a `copiesDir`.
   */
  readonly newCopyPath: () => string | null;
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

/**
 * `reportsDir`: `<dataDir>/test-reports`, the only place a granted page may sit; `copiesDir` (Task
 * 12): where copies of other hosts' reports sit (`grantCopy`).
 */
export const testReportCapsLayer = (reportsDir: string, copiesDir?: string) =>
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
          if (entry.cardId === null || entry.cardId !== cardId || entry.stored === except) continue;
          byKey.delete(key);
          byIdentity.delete(`${entry.dev}:${entry.ino}:${entry.realPath}`);
        }
      };

      const remember = (entry: Entry): string => {
        if (entry.cardId !== null) revokeCard(entry.cardId, entry.stored);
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
          const project = yield* projectOfCard(cardId).pipe(withDb);
          const cap = remember({ cardId, project: project === undefined ? null : capOfProject(project), stored: path, realPath: real, dev: stats.dev, ino: stats.ino });
          return `${TEST_REPORT_PATH}?${TEST_REPORT_CAP_PARAM}=${cap}`;
        });

      const lookup: TestReportCapsShape["lookup"] = (cap) =>
        Effect.gen(function* () {
          const key = keyOf(cap);
          const entry = byKey.get(key);
          if (entry === undefined) return Option.none<Entry>();
          if (entry.cardId === null) {
            byKey.delete(key);
            byKey.set(key, entry);
            return Option.some(entry);
          }
          const newest = yield* CardRuns.latestTestReport(entry.cardId).pipe(withDb);
          if (Option.isNone(newest) || newest.value.reportPath !== entry.stored) {
            revokeCard(entry.cardId, Option.isNone(newest) ? undefined : newest.value.reportPath);
            return Option.none<Entry>();
          }
          byKey.delete(key);
          byKey.set(key, entry);
          return Option.some(entry);
        }).pipe(Effect.catchCause(() => Effect.succeed(Option.none<Entry>())));

      // Copies die with the server, like their capabilities.
      if (copiesDir !== undefined) rmSync(copiesDir, { recursive: true, force: true });

      const newCopyPath: TestReportCapsShape["newCopyPath"] = () => {
        if (copiesDir === undefined) return null;
        try {
          mkdirSync(copiesDir, { recursive: true, mode: COPIES_DIR_MODE });
          const kept = readdirSync(copiesDir)
            .map((name) => ({ path: join(copiesDir, name), at: statSync(join(copiesDir, name)).mtimeMs }))
            .sort((x, y) => y.at - x.at);
          for (const old of kept.slice(REMOTE_TEST_REPORT_COPIES_MAX - 1)) rmSync(old.path, { force: true });
          return join(copiesDir, `${randomBytes(CAP_BYTES).toString("base64url")}${HTML_REPORT_SUFFIX}`);
        } catch {
          return null;
        }
      };

      const grantCopy: TestReportCapsShape["grantCopy"] = (path) =>
        Effect.promise(async () => {
          const root = copiesDir === undefined ? null : realOrNull(copiesDir);
          const real = realOrNull(path);
          if (root === null || real === null || !isInsideDir(root, real) || real === root) return Option.none<string>();
          const handle = await open(real, OPEN_FLAGS).catch(() => null);
          if (handle === null) return Option.none<string>();
          try {
            const stats = await handle.stat();
            if (!stats.isFile()) return Option.none<string>();
            const cap = remember({ cardId: null, project: null, stored: real, realPath: real, dev: stats.dev, ino: stats.ino });
            return Option.some(`${TEST_REPORT_PATH}?${TEST_REPORT_CAP_PARAM}=${cap}`);
          } finally {
            await handle.close().catch(() => undefined);
          }
        });

      return TestReportCaps.of({ grant, lookup, grantCopy, newCopyPath });
    }),
  );

const empty = (status: number, headers: Record<string, string> = {}) =>
  HttpServerResponse.empty({ status, headers: { ...HEADERS, ...headers } });

const handler = (caps: TestReportCapsShape, access: CapAccessShape) => (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return empty(HTTP_METHOD_NOT_ALLOWED, { allow: ALLOWED_METHODS });
    }
    const cap = new URL(request.url, "http://localhost").searchParams.get(TEST_REPORT_CAP_PARAM);
    if (cap === null || cap === "") return empty(HTTP_NOT_FOUND);
    const granted = yield* caps.lookup(cap);
    if (Option.isNone(granted)) return empty(HTTP_NOT_FOUND);
    const entry = granted.value;
    // Task 12: a report of a project the caller may not use reads like no report at all.
    if (!(yield* access.allows(entry.project))) return empty(HTTP_NOT_FOUND);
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
    // A remote caller's page is held under its project while it streams: an ungrant ends it (Task 12).
    const incoming = NodeHttpServerRequest.toIncomingMessage(request) as IncomingMessage;
    const response = NodeHttpServerRequest.toServerResponse(request) as ServerResponse;
    const release = yield* access.hold(entry.project, () => incoming.socket?.destroy());
    if (response.writableFinished || response.destroyed) release();
    else response.once("close", release);
    // Streamed from the fd, never buffered whole (an embedded-media report can be large).
    const body = NodeStream.fromReadable({ evaluate: () => handle.createReadStream({ autoClose: false }) });
    return HttpServerResponse.stream(body, { status: HTTP_OK, contentType: HTML_TYPE, contentLength: stats.size, headers });
  });

/** `GET`/`HEAD TEST_REPORT_PATH?cap=…`: token-free like `/files`; serves only granted reports. */
export const testReportRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const caps = yield* TestReportCaps;
    const access = yield* CapAccess;
    yield* router.add("*", TEST_REPORT_PATH, handler(caps, access));
  }),
);
