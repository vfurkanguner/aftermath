import { createWriteStream, type WriteStream } from "node:fs";
import type { Duplex } from "node:stream";
import { type IncomingMessage, request as httpRequest } from "node:http";
import {
  NotFound,
  REMOTE_PROXY_WAIT_MS,
  REMOTE_TEST_REPORT_COPY_MAX_BYTES,
  REMOTE_TEST_REPORT_COPY_TIMEOUT_MS,
  TEST_REPORT_CAP_PARAM,
  TEST_REPORT_PATH,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import type { TestReportCapsShape } from "../kanban/test-report-route.js";
import type { HostLink } from "./link-manager.js";

/*
 * A host's HTML test report, viewed from its window on this Mac (remote access, Task 12).
 *
 * The proxy never serves a host's HTML as a document on this Mac's origin (it answers it as an
 * attachment, Task 7 fix round 1, I3): a host's page must not run with this Mac's loopback origin.
 * Of the two safe viewers (a sandboxed iframe with an opaque origin inside the window, or the
 * system browser on a copy), this takes the copy, because:
 * - it is what a local report gets: the system browser, from this Mac's own `/test-report` route,
 *   with the same CSP (`sandbox allow-scripts`, no `allow-same-origin`: an opaque origin;
 *   `connect-src 'none'`), so the page reaches nothing, this Mac's server included;
 * - the page never runs inside the Electron window (no frame of host script beside the window's
 *   preload, its window token or its proxy);
 * - the URL handed to the browser carries a fresh capability for the copy only, never the window
 *   token (a URL in a browser lands in its history; the token would open the proxy).
 *
 * The copy is fetched through the window's own link (signed, the link must already be held: this
 * starts nothing), bounded by `REMOTE_TEST_REPORT_COPY_MAX_BYTES`, written `0600` under the copies
 * dir (per host), and granted by `TestReportCaps.grantCopy`. The copy's capability answers this
 * Mac's own window and the owner's other Macs (owner devices, by design), never another account.
 */

const HTTP_OK = 200;
const HTML_TYPE = "text/html";
const FILE_MODE = 0o600;
const ONLINE = "online";
const REPORT_WHAT = "test-report";

/** `/test-report?cap=…` and nothing else (no other route, no other parameter). */
const reportTarget = (path: string): string | null => {
  try {
    const url = new URL(path, "http://host");
    if (url.origin !== "http://host" || url.pathname !== TEST_REPORT_PATH) return null;
    const cap = url.searchParams.get(TEST_REPORT_CAP_PARAM);
    if (cap === null || cap === "" || [...url.searchParams.keys()].length !== 1) return null;
    return `${TEST_REPORT_PATH}?${TEST_REPORT_CAP_PARAM}=${encodeURIComponent(cap)}`;
  } catch {
    return null;
  }
};

/**
 * Fetches the host's report into `file`; true once all of it (within the size bound) is written.
 * The whole fetch ends after `REMOTE_TEST_REPORT_COPY_TIMEOUT_MS` (fix round 1, M2: a host that
 * trickles holds nothing for long).
 */
const fetchInto = (link: HostLink, target: string, file: string): Promise<boolean> =>
  new Promise((resolve) => {
    let done = false;
    let out: WriteStream | null = null;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      if (ok) {
        resolve(true);
        return;
      }
      req.destroy();
      // Fix round 2: the write stream is destroyed and the answer comes once it has closed, so the
      // caller's removal of the file runs after its last write (and its open) can no longer re-make it.
      const writer = out;
      if (writer === null || writer.closed) resolve(false);
      else {
        writer.once("close", () => resolve(false));
        writer.destroy();
      }
    };
    const deadline = setTimeout(() => finish(false), REMOTE_TEST_REPORT_COPY_TIMEOUT_MS);
    // Its own verified (Noise) connection, closed after this one answer: never the link's small
    // keep-alive pool, where a copy waited behind the window's proxied sockets (or a pooled socket
    // the host had dropped) and never got an answer.
    const req = httpRequest({
      method: "GET",
      path: target,
      headers: { ...link.signedHeaders("GET", target), connection: "close" },
      host: "remote",
      createConnection: ((_options: unknown, ready: (err: Error | null, socket?: Duplex) => void) => {
        link.verifiedSocket().then(
          ({ socket }) => ready(null, socket),
          (e: unknown) => ready(e instanceof Error ? e : new Error(String(e))),
        );
        return undefined;
      }) as never,
    });
    req.once("error", () => finish(false));
    req.once("response", (res: IncomingMessage) => {
      const type = (res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
      if (res.statusCode !== HTTP_OK || type !== HTML_TYPE) {
        res.resume();
        finish(false);
        return;
      }
      if (done) {
        res.destroy();
        return;
      }
      const stream = createWriteStream(file, { mode: FILE_MODE });
      out = stream;
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > REMOTE_TEST_REPORT_COPY_MAX_BYTES) {
          res.destroy();
          finish(false);
        }
      });
      res.once("error", () => finish(false));
      stream.once("error", () => {
        res.destroy();
        finish(false);
      });
      stream.once("close", () => finish(size <= REMOTE_TEST_REPORT_COPY_MAX_BYTES && stream.writableFinished));
      res.pipe(stream);
    });
    req.end();
  });

/**
 * `copying`: the hosts with a copy in flight on this server (fix round 1, M3: one at a time per
 * host; fix round 2: one set per server, made by its window handlers).
 */
export const copyHostReport = (
  link: HostLink | undefined,
  path: string,
  caps: TestReportCapsShape,
  copying: Set<string>,
): Effect.Effect<{ url: string }, NotFound> =>
  Effect.gen(function* () {
    // Each refusal says which check it was (`id`), for diagnostics; the window shows one message for all.
    const refused = (why: string) => new NotFound({ what: REPORT_WHAT, id: why });
    const target = reportTarget(path);
    // A copy never starts a link: only a window holding it may ask; one copy per host at a time.
    if (link === undefined) return yield* refused("no-link");
    if (!link.held()) return yield* refused("not-held");
    if (target === null) return yield* refused("bad-path");
    if (copying.has(link.hostId)) return yield* refused("busy");
    copying.add(link.hostId);
    const release = link.acquire();
    let file: string | null = null;
    let granted = false;
    return yield* Effect.gen(function* () {
      const state = yield* Effect.promise(() => link.settled(REMOTE_PROXY_WAIT_MS));
      if (state !== ONLINE) return yield* refused(`link-${state}`);
      file = caps.newCopyPath(link.hostId);
      if (file === null) return yield* refused("no-copy-path");
      const into = file;
      const ok = yield* Effect.promise(() => fetchInto(link, target, into));
      if (!ok) return yield* refused("fetch");
      const url = yield* caps.grantCopy(into);
      if (Option.isNone(url)) return yield* refused("grant");
      granted = true;
      return { url: url.value };
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          // A failed, slow or oversize copy leaves no file behind (fix round 1, M2).
          if (!granted && file !== null) caps.dropCopy(file);
          copying.delete(link.hostId);
          release();
        }),
      ),
    );
  });
