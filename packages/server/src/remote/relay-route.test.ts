import { spawnSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DB_FILE, type RemoteHostState, type RouteKind } from "@aftermath/contracts";
import { jwksVerifier } from "@aftermath/relay";
import { startRelayServer } from "@aftermath/relay/node";
import { Effect, Layer, Option, Stream } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { Socket } from "effect/socket";
import { afterEach, expect, test } from "vite-plus/test";
import { testIssuer, ticketClaimsFor } from "../../../relay/test/issuer.ts";
import { AuthService, type AuthServiceShape } from "../auth/auth-service.js";
import { makeSealer } from "../auth/sealed.js";
import { dbLayer } from "../db/client.js";
import { makeRemoteDialer } from "./dialer.js";
import type { LanRpcRoute } from "./lan-listener.js";
import { LinkManager, linkManagerLayer } from "./link-manager.js";
import type { RelayTickets } from "./relay-link.js";
import { RemoteService, remoteServiceLayer } from "./remote-service.js";
import { makeTailscale } from "./tailscale.js";

/*
 * AFT-546 against fakes: a real host (remote service, relay acceptor on) and a real client link,
 * with the standalone relay on loopback standing in for the Worker's relay and a test ticket
 * issuer for the Worker. The host's own address stands for "home"; a dead port for "another
 * network". The link prefers the host's own address while it answers, and goes through the relay
 * (Noise end to end) once it does not.
 */

const LOOPBACK = "127.0.0.1";
const OWNER = 7;
const WAIT_MS = 5_000;
const ONLINE_WAIT_MS = 10_000;
const APP_VERSION = "unit";
const SH_WORKS = spawnSync("/bin/sh", ["-c", "true"]).status === 0;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const scratch = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const fakeTailnet = () => {
  const dir = scratch("relay-route-tailnet-");
  const iface = join(dir, "iface");
  const cli = join(dir, "tailscale");
  writeFileSync(cli, ["#!/bin/sh", 'd="$(dirname "$0")"', 'case "$1" in status) f="$d/status.json" ;; whois) f="$d/whois.json" ;; *) exit 2 ;; esac', '[ -f "$f" ] || exit 1', 'cat "$f"', ""].join("\n"));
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

const rpcRoute: LanRpcRoute = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const socket = yield* request.upgrade;
  const write = (yield* socket.writer).write;
  const read = yield* Socket.readerString(socket);
  for (;;) {
    for (const text of yield* read) {
      let m: { _tag?: string; id?: string; tag?: string } = {};
      try {
        m = JSON.parse(text) as typeof m;
      } catch {
        continue;
      }
      if (m._tag === "Request" && m.tag === "GetAppInfo") yield* write(JSON.stringify({ _tag: "Exit", requestId: m.id, exit: { _tag: "Success", value: { version: APP_VERSION } } }));
    }
  }
}).pipe(
  Effect.catch(() => Effect.void),
  Effect.as(HttpServerResponse.empty()),
) as LanRpcRoute;

const fakeRelay = async () => {
  const issuer = await testIssuer();
  const server = await startRelayServer({ host: LOOPBACK, port: 0, verify: await jwksVerifier([issuer.jwk as never]) });
  cleanups.push(() => server.close());
  const url = `http://${LOOPBACK}:${server.port}`;
  const tickets: RelayTickets = async (hostId, role) => ({ ticket: await issuer.sign(issuer.key.privateKey, ticketClaimsFor(hostId, role, "acct-ada", Math.floor(Date.now() / 1000))), url });
  return { server, tickets };
};

test.skipIf(!SH_WORKS)("the link uses the host's own address while it answers, and the relay once it does not", async () => {
  const relay = await fakeRelay();
  const tn = fakeTailnet();
  const hostDir = scratch("relay-route-host-");
  const hostLayer = remoteServiceLayer({
    sealer: makeSealer(randomBytes(32)),
    bindHost: LOOPBACK,
    bonjourType: `_aftermath-unit-${randomBytes(3).toString("hex")}._tcp`,
    dataDir: hostDir,
    lanTap: undefined,
    tailscale: makeTailscale({ e2e: true, testIface: tn.iface, testCli: tn.cli }),
    fixedReach: "tailscale-only",
    rpc: rpcRoute,
    relayTickets: relay.tickets,
  }).pipe(Layer.provide(dbLayer(hostDir)), Layer.provide(Layer.succeed(AuthService, signedIn)));

  const vias: (RouteKind | undefined)[] = [];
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
      // The host's control socket is in its relay room.
      for (let i = 0; i < 200 && ![...relay.server.rooms.values()].some((r) => r.presence().hostOnline); i++) yield* Effect.sleep(10);
      expect([...relay.server.rooms.keys()]).toEqual([on.hostId]);

      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const deviceId = `dev-${randomBytes(6).toString("hex")}`;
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
      h.close();

      const clientDir = scratch("relay-route-client-");
      const sealer = makeSealer(randomBytes(32));
      const c = new DatabaseSync(join(clientDir, DB_FILE));
      const clientConfig = { sealer, dialer: makeRemoteDialer({ relayTickets: relay.tickets }), relayFallback: () => true, appVersion: APP_VERSION, discover: async () => [] };
      const runLink = (lastAddresses: unknown) =>
        Effect.gen(function* () {
          const links = yield* LinkManager;
          const db = new DatabaseSync(join(clientDir, DB_FILE));
          db.prepare(`UPDATE paired_hosts SET last_addresses = ? WHERE host_id = ?`).run(JSON.stringify(lastAddresses), on.hostId!);
          db.close();
          const link = yield* links.link(on.hostId!);
          const release = link.acquire();
          const state = yield* Effect.promise(() => link.settled(ONLINE_WAIT_MS));
          expect(state).toBe("online");
          vias.push(link.via());
          release();
        }).pipe(Effect.provide(linkManagerLayer(clientConfig).pipe(Layer.provideMerge(dbLayer(clientDir)))), Effect.scoped);

      // The pairing, as made at home (the schema comes with the first link layer).
      yield* Effect.gen(function* () {
        yield* LinkManager;
      }).pipe(Effect.provide(linkManagerLayer(clientConfig).pipe(Layer.provideMerge(dbLayer(clientDir)))), Effect.scoped);
      c.prepare(`INSERT INTO paired_hosts (host_id, name, host_pub, device_id, device_key_sealed, last_addresses, paired_as, paired_at) VALUES (?, 'Host', ?, ?, ?, ?, 'owner', ?)`).run(
        on.hostId!,
        on.hostPub!,
        deviceId,
        sealer.seal(privateKey.export({ format: "der", type: "pkcs8" })),
        "[]",
        now,
      );
      c.close();

      // At home: the host's own address answers, so it is used (and the Noise static registered there).
      yield* runLink([{ address: LOOPBACK, port: on.port!, kind: "tailnet" }]);
      // Away: the stored address is dead; the relay carries the link, Noise end to end.
      const before = relay.server.counters.bytes;
      yield* runLink([{ address: LOOPBACK, port: 1, kind: "lan" }]);
      expect(relay.server.counters.bytes).toBeGreaterThan(before);
    }).pipe(Effect.provide(hostLayer), Effect.scoped, Effect.orDie),
  );
  expect(vias).toEqual(["tailnet", "relay"]);
}, 40_000);
