import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DB_FILE, type RemoteHostState, type RemoteLinkState, TEST_REPORT_PATH } from "@aftermath/contracts";
import { Effect, Layer, Option, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import { afterEach, expect, test } from "vite-plus/test";
import { AuthService, type AuthServiceShape } from "../auth/auth-service.js";
import { makeSealer } from "../auth/sealed.js";
import { dbLayer } from "../db/client.js";
import { LanTcpDialer } from "./dialer.js";
import type { LanCapRoutes, LanRpcRoute } from "./lan-listener.js";
import { type HostLink, LinkManager, type LinkManagerConfig, linkManagerLayer } from "./link-manager.js";
import { copyHostReport } from "./report-copy.js";
import type { TestReportCapsShape } from "../kanban/test-report-route.js";
import { RemoteService, remoteServiceLayer } from "./remote-service.js";
import { makeTailscale } from "./tailscale.js";

/**
 * Main is red, part 2: a Mac-kind link (every connection Noise) must reach `online` over the real
 * LAN listener with `/rpc` mounted, i.e. its control WebSocket upgrade runs over a `NoiseDuplex`.
 * The `/rpc` here is a minimal stand-in for the RPC server's route: it upgrades and answers
 * `GetAppInfo` with the client's app version.
 */

const LOOPBACK = "127.0.0.1";
const OWNER = 7;
const WAIT_MS = 5_000;
const ONLINE_WAIT_MS = 8_000;
const APP_VERSION = "unit";
const SH_WORKS = spawnSync("/bin/sh", ["-c", "true"]).status === 0;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const fakeTailnet = () => {
  const dir = scratch("noise-rpc-tailnet-");
  const iface = join(dir, "iface");
  const cli = join(dir, "tailscale");
  writeFileSync(cli, ['#!/bin/sh', 'd="$(dirname "$0")"', 'case "$1" in status) f="$d/status.json" ;; whois) f="$d/whois.json" ;; *) exit 2 ;; esac', '[ -f "$f" ] || exit 1', 'cat "$f"', ""].join("\n"));
  chmodSync(cli, 0o755);
  writeFileSync(join(dir, "status.json"), JSON.stringify({ Self: { DNSName: "studio.tail-unit.ts.net.", UserID: OWNER } }));
  writeFileSync(join(dir, "whois.json"), JSON.stringify({ UserProfile: { ID: OWNER } }));
  writeFileSync(iface, LOOPBACK);
  return { iface, cli };
};

const signedIn = {
  signedIn: Effect.succeed(true),
  onSignOut: Stream.never,
  state: Stream.never,
  owner: Effect.succeed(Option.none()),
  account: Effect.succeed(undefined),
} as unknown as AuthServiceShape;

/** `/rpc`: a WebSocket that answers every `GetAppInfo` request with this app version. */
const rpcRoute: LanRpcRoute = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const socket = yield* request.upgrade;
  const write = (yield* socket.writer).write;
  const read = yield* Socket.readerString(socket);
  for (;;) {
    const batch = yield* read;
    for (const text of batch) {
      let m: { _tag?: string; id?: string; tag?: string } = {};
      try {
        m = JSON.parse(text) as typeof m;
      } catch {
        continue;
      }
      if (m._tag === "Request" && m.tag === "GetAppInfo") {
        yield* write(JSON.stringify({ _tag: "Exit", requestId: m.id, exit: { _tag: "Success", value: { version: APP_VERSION } } }));
      }
    }
  }
}).pipe(
  Effect.catch(() => Effect.void),
  Effect.as(HttpServerResponse.empty()),
) as LanRpcRoute;

/** A Mac-kind link from a fresh client to a real host; `revoked`: the host ended the device first. */
const runMacLink = async (
  revoked: boolean,
  o: { readonly capRoutes?: LanCapRoutes; readonly online?: (link: HostLink) => Promise<void>; readonly gate?: Pick<LinkManagerConfig, "mayDial" | "waking"> } = {},
): Promise<{ readonly states: RemoteLinkState[]; readonly heardFrom: string[]; readonly deviceId: string }> => {
  const tn = fakeTailnet();
  const hostDir = scratch("noise-rpc-host-");
  const heardFrom: string[] = [];
  const hostLayer = remoteServiceLayer({
    sealer: makeSealer(randomBytes(32)),
    bindHost: LOOPBACK,
    bonjourType: `_aftermath-unit-${randomBytes(3).toString("hex")}._tcp`,
    dataDir: hostDir,
    lanTap: join(scratch("noise-rpc-tap-"), "lan.tap"),
    tailscale: makeTailscale({ e2e: true, testIface: tn.iface, testCli: tn.cli }),
    fixedReach: "tailscale-only",
    rpc: rpcRoute,
    ...(o.capRoutes === undefined ? {} : { capRoutes: o.capRoutes }),
    // As production wires it (iPhone M4): every authenticated socket's bytes are "heard".
    heard: (deviceId) => heardFrom.push(deviceId),
  }).pipe(Layer.provide(dbLayer(hostDir)), Layer.provide(Layer.succeed(AuthService, signedIn)));

  const states: RemoteLinkState[] = [];
  let deviceId = "";
  await Effect.runPromise(
    Effect.gen(function* () {
      const remote = yield* RemoteService;
      yield* remote.setOn(true);
      const on: RemoteHostState = yield* remote.watch.pipe(
        Stream.filter((s) => s.on && s.port !== null && s.hostId !== null && s.problem === null),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.timeout(WAIT_MS),
      );
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      deviceId = `dev-${randomBytes(6).toString("hex")}`;
      const h = new DatabaseSync(join(hostDir, DB_FILE));
      const accountId = `acct-${randomBytes(6).toString("hex")}`;
      const now = new Date().toISOString();
      h.prepare(`INSERT INTO remote_accounts (id, kind, name, verified, created_at) VALUES (?, 'owner', 'Owner', 0, ?)`).run(accountId, now);
      h.prepare(`INSERT INTO paired_devices (id, account_id, name, device_pub, paired_at, device_kind) VALUES (?, ?, 'Unit', ?, ?, 'mac')`).run(
        deviceId,
        accountId,
        (publicKey.export({ format: "jwk" }) as { x: string }).x,
        now,
      );
      if (revoked) h.prepare(`UPDATE paired_devices SET revoked_at = ? WHERE id = ?`).run(now, deviceId);
      h.close();

      const clientDir = scratch("noise-rpc-client-");
      const sealer = makeSealer(randomBytes(32));
      const clientLayer = linkManagerLayer({ sealer, dialer: LanTcpDialer, appVersion: APP_VERSION, discover: async () => [], ...o.gate }).pipe(Layer.provideMerge(dbLayer(clientDir)));
      yield* Effect.gen(function* () {
        const c = new DatabaseSync(join(clientDir, DB_FILE));
        c.prepare(`INSERT INTO paired_hosts (host_id, name, host_pub, device_id, device_key_sealed, last_addresses, paired_as, paired_at) VALUES (?, 'Host', ?, ?, ?, ?, 'owner', ?)`).run(
          on.hostId!,
          on.hostPub!,
          deviceId,
          sealer.seal(privateKey.export({ format: "der", type: "pkcs8" })),
          JSON.stringify([{ address: LOOPBACK, port: on.port!, kind: "tailnet" }]),
          now,
        );
        c.close();
        const links = yield* LinkManager;
        const link = yield* links.link(on.hostId!);
        const release = link.acquire();
        const unsubscribe = link.subscribe((l) => states.push(l.state));
        states.push(yield* Effect.promise(() => link.settled(ONLINE_WAIT_MS)));
        if (o.online !== undefined && states.at(-1) === "online") yield* Effect.promise(() => o.online!(link));
        unsubscribe();
        release();
      }).pipe(Effect.provide(clientLayer), Effect.scoped);
    }).pipe(Effect.provide(hostLayer), Effect.scoped, Effect.orDie),
  );
  return { states, heardFrom, deviceId };
};

test.skipIf(!SH_WORKS)("a Mac-kind link comes online: its /rpc upgrade runs over Noise", async () => {
  const { states, heardFrom, deviceId } = await runMacLink(false);
  expect(heardFrom).toContain(deviceId);
  expect(states.at(-1)).toBe("online");
}, 20_000);

/** A cloud host that is starting is not dialed; once it is up the link comes at once, however long that took. */
test.skipIf(!SH_WORKS)("a link to a host that is starting comes online within moments of it being up", async () => {
  const UP_AFTER_MS = 5_000;
  const began = Date.now();
  let onlineAt = 0;
  const up = () => Date.now() - began >= UP_AFTER_MS;
  const { states } = await runMacLink(false, {
    gate: { mayDial: async () => up(), waking: () => !up() },
    online: async () => void (onlineAt = Date.now() - began),
  });
  expect(states.at(-1)).toBe("online");
  expect(states).not.toContain("reconnecting");
  expect(onlineAt).toBeGreaterThanOrEqual(UP_AFTER_MS);
  expect(onlineAt).toBeLessThan(UP_AFTER_MS + 3_000);
}, 20_000);

/**
 * phase-14-link link-host-says-unpaired: a Mac-kind link registers its Noise static first
 * (`POST /noise-key`). An ended device is answered `401` + `Aftermath-Refusal: unpaired` there,
 * which is final (`removed`), like the upgrade's answer, never a redial that stays `connecting`.
 */
test.skipIf(!SH_WORKS)("an ended device's Mac-kind link is removed when the host refuses its Noise key as unpaired", async () => {
  const { states } = await runMacLink(true);
  expect(states.at(-1)).toBe("removed");
  expect(states).not.toContain("online");
}, 20_000);

/**
 * phase-14-link link-test-report-viewer, its transport half: a host's report copied to this Mac
 * over the window's Mac-kind link (every request inside Noise), as `OpenHostTestReport` does.
 */
test.skipIf(!SH_WORKS)("a host's HTML report is copied over a Mac-kind link", async () => {
  const MARKER = "HOST-REPORT-MARKER";
  const html = `<!doctype html><title>${MARKER}</title><p>${MARKER}</p>`;
  const seen: string[] = [];
  const capRoutes: LanCapRoutes = HttpRouter.use((router) =>
    router.add("*", TEST_REPORT_PATH, (request) =>
      Effect.sync(() => {
        seen.push(request.url);
        return HttpServerResponse.text(html, { contentType: "text/html" });
      }),
    ),
  );
  const copyDir = scratch("noise-rpc-copy-");
  const copy = join(copyDir, "copy.html");
  let answer: { url: string } | "refused" = "refused";
  const caps = {
    grant: () => Effect.die("unused"),
    lookup: () => Effect.succeed(Option.none()),
    grantCopy: () => Effect.succeed(Option.some(`${TEST_REPORT_PATH}?cap=copy`)),
    newCopyPath: () => copy,
    dropCopy: () => undefined,
    dropHostCopies: () => undefined,
  } as unknown as TestReportCapsShape;
  const { states } = await runMacLink(false, {
    capRoutes,
    online: async (link) => {
      answer = await Effect.runPromise(
        copyHostReport(link, `${TEST_REPORT_PATH}?cap=abc`, caps, new Set()).pipe(Effect.catch(() => Effect.succeed("refused" as const))),
      );
    },
  });
  expect(states.at(-1)).toBe("online");
  expect(seen).toEqual([`${TEST_REPORT_PATH}?cap=abc`]);
  expect(answer).toEqual({ url: `${TEST_REPORT_PATH}?cap=copy` });
  expect(readFileSync(copy, "utf8")).toBe(html);
}, 30_000);
