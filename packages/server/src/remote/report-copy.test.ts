import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { Agent, createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REMOTE_TEST_REPORT_COPY_DIR, TEST_REPORT_CAP_PARAM, TEST_REPORT_PATH } from "@aftermath/contracts";
import { Effect, Layer } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import { TestReportCaps, testReportCapsLayer } from "../kanban/test-report-route.js";
import type { HostLink } from "./link-manager.js";
import { copyHostReport } from "./report-copy.js";

/*
 * A host's report copied by this Mac (remote access, Task 12): the copy is fetched through the link's
 * agent, written under `<dataDir>/remote-test-reports/<hostId>` and granted on this Mac's own
 * `/test-report`. A stand-in link (its agent dials a local "host") keeps the test to the copy itself.
 */

const HOST_ID = "abcdefghijklmnop";
const MARKER = "HOST-REPORT-MARKER";

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((done) => s.close(() => done()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const fakeHost = async (contentType: string): Promise<number> => {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://host");
    if (url.pathname !== TEST_REPORT_PATH || url.searchParams.get(TEST_REPORT_CAP_PARAM) !== "cap1") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": contentType });
    res.end(`<!doctype html><p>${MARKER}</p>`);
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return (server.address() as AddressInfo).port;
};

/**
 * The link as the copy uses it: held, online, signing (nothing to sign here), its verified sockets
 * dialing the host. Its pooled agent never hands out a socket: the window's proxied sockets hold the
 * small pool (or a pooled socket is one the host dropped), and the copy must not wait on it.
 */
const linkTo = (port: number): HostLink => {
  class FullPool extends Agent {
    override createConnection() {
      return undefined as never;
    }
  }
  return {
    hostId: HOST_ID,
    held: () => true,
    acquire: () => () => undefined,
    settled: async () => "online",
    signedHeaders: () => ({}),
    verifiedSocket: async () => ({ socket: connect(port, "127.0.0.1"), route: { kind: "lan", address: "127.0.0.1", port } }),
    agent: new FullPool(),
  } as unknown as HostLink;
};

const copy = async (contentType: string) => {
  const dataDir = mkdtempSync(join(tmpdir(), "report-copy-"));
  dirs.push(dataDir);
  const port = await fakeHost(contentType);
  const caps = Layer.provide(testReportCapsLayer(join(dataDir, "test-reports"), join(dataDir, REMOTE_TEST_REPORT_COPY_DIR)), dbLayer(dataDir));
  return Effect.runPromise(
    Effect.gen(function* () {
      const reports = yield* TestReportCaps;
      const out = yield* copyHostReport(linkTo(port), `${TEST_REPORT_PATH}?${TEST_REPORT_CAP_PARAM}=cap1`, reports, new Set()).pipe(Effect.result);
      if (out._tag === "Failure") return { ok: false as const };
      const cap = new URL(out.success.url, "http://me").searchParams.get(TEST_REPORT_CAP_PARAM)!;
      const entry = yield* reports.lookup(cap);
      return { ok: true as const, url: out.success.url, file: entry._tag === "Some" ? readFileSync(entry.value.realPath, "utf8") : null };
    }).pipe(Effect.provide(caps), Effect.scoped),
  );
};

test("a host report answered as text/html; charset=utf-8 is copied and granted on this Mac", async () => {
  // The host's /test-report answers `text/html; charset=utf-8` (test-report-route's HTML_TYPE).
  const out = await copy("text/html; charset=utf-8");
  expect(out.ok).toBe(true);
  if (!out.ok) return;
  expect(new URL(out.url, "http://me").pathname).toBe(TEST_REPORT_PATH);
  expect(out.file).toContain(MARKER);
});

test("a host answer that is not HTML is refused", async () => {
  const out = await copy("application/json");
  expect(out.ok).toBe(false);
});
