import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteHostState } from "@aftermath/contracts";
import { Effect, Layer, Option, Stream } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { AuthService, type AuthServiceShape } from "../auth/auth-service.js";
import { makeSealer } from "../auth/sealed.js";
import { dbLayer } from "../db/client.js";
import { RemoteService, type RemoteServiceShape, remoteServiceLayer } from "./remote-service.js";
import { makeTailscale } from "./tailscale.js";

/**
 * Tailscale spec, the host side end to end without Electron: the real remote service over a fresh
 * database, listening on loopback, with the fake tailnet (`127.0.0.1` named by a file) and a fake
 * `tailscale` CLI. What the E2E proves through the windows, this proves at the socket.
 */

const LOOPBACK = "127.0.0.1";
const DNS_NAME = "studio.tail-unit.ts.net";
const OWNER = 7;
const OTHER = 99;
const POLL_MS = 100;
const WAIT_MS = 5_000;
/**
 * The LAN advert (`dns-sd`) records its processes with `ps`; where `ps` cannot be spawned (a
 * sandboxed agent run) that bookkeeping rejects unhandled, so the tests that advertise (every reach
 * but `tailscale-only`) run only where it works. The rest never advertise.
 */
const PS_WORKS = spawnSync("/bin/ps", ["-p", String(process.pid)]).error === undefined;
/** The fake `tailscale` CLI is a shell script: where processes cannot be spawned at all, nothing here can run. */
const SH_WORKS = spawnSync("/bin/sh", ["-c", "true"]).status === 0;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const fakeTailnet = () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-tailnet-"));
  dirs.push(dir);
  const iface = join(dir, "iface");
  const cli = join(dir, "tailscale");
  writeFileSync(
    cli,
    ['#!/bin/sh', 'd="$(dirname "$0")"', 'echo "$*" >> "$d/calls.log"', 'case "$1" in status) f="$d/status.json" ;; whois) f="$d/whois.json" ;; *) exit 2 ;; esac', '[ -f "$f" ] || exit 1', 'cat "$f"', ""].join("\n"),
  );
  chmodSync(cli, 0o755);
  const dnsSd = join(dir, "dns-sd");
  writeFileSync(dnsSd, '#!/bin/sh\necho "Name now registered and active"\nexec sleep 600\n');
  chmodSync(dnsSd, 0o755);
  writeFileSync(join(dir, "status.json"), JSON.stringify({ Self: { DNSName: `${DNS_NAME}.`, UserID: OWNER } }));
  const setIface = (address: string) => writeFileSync(iface, address);
  const setWhois = (user: number | null) => {
    if (user === null) rmSync(join(dir, "whois.json"), { force: true });
    else writeFileSync(join(dir, "whois.json"), JSON.stringify({ UserProfile: { ID: user } }));
  };
  setIface(LOOPBACK);
  setWhois(OWNER);
  const calls = () => (existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n") : []);
  return { dir, iface, cli, dnsSd, setIface, setWhois, calls };
};

const signedIn = {
  signedIn: Effect.succeed(true),
  onSignOut: Stream.never,
  state: Stream.never,
  owner: Effect.succeed(Option.none()),
  account: Effect.succeed(undefined),
} as unknown as AuthServiceShape;

/** Runs `body` against a fresh host service (its own data dir, database and fake tailnet). */
const withHost = (
  body: (remote: RemoteServiceShape, tn: ReturnType<typeof fakeTailnet>) => Effect.Effect<void, unknown>,
  opts: { fixedReach?: "tailscale-only" } = {},
): Promise<void> => {
  const tn = fakeTailnet();
  const dataDir = mkdtempSync(join(tmpdir(), "remote-tailnet-data-"));
  dirs.push(dataDir);
  const layer = remoteServiceLayer({
    sealer: makeSealer(randomBytes(32)),
    bindHost: LOOPBACK,
    bonjourType: `_aftermath-unit-${randomBytes(3).toString("hex")}._tcp`,
    dataDir,
    lanTap: undefined,
    testDnsSd: tn.dnsSd,
    tailscale: makeTailscale({ e2e: true, testIface: tn.iface, testCli: tn.cli }),
    tailnetPollMs: POLL_MS,
    fixedReach: opts.fixedReach,
  }).pipe(Layer.provide(dbLayer(dataDir)), Layer.provide(Layer.succeed(AuthService, signedIn)));
  return Effect.runPromise(
    Effect.gen(function* () {
      const remote = yield* RemoteService;
      yield* body(remote, tn);
    }).pipe(Effect.provide(layer), Effect.scoped, Effect.orDie),
  );
};

/** The host state once `until` holds (it emits at once, then on every change). */
const stateWhen = (remote: RemoteServiceShape, until: (s: RemoteHostState) => boolean) =>
  remote.watch.pipe(Stream.filter(until), Stream.runHead, Effect.map(Option.getOrThrow), Effect.timeout(WAIT_MS));

/** `GET /hello`: the status, or `refused` when the host closed (or never accepted) the connection. */
const helloAt = (port: number): Promise<number | "refused"> =>
  new Promise((resolve) => {
    const req = request({ host: LOOPBACK, port, path: "/hello?c=unit", agent: false, timeout: 2_000, headers: { connection: "close" } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", () => resolve("refused"));
    req.on("timeout", () => req.destroy());
    req.end();
  });
const hello = (port: number) => Effect.promise(() => helloAt(port));
const helloEventually = (port: number, want: number | "refused") =>
  Effect.promise(async () => {
    const deadline = Date.now() + WAIT_MS;
    let last = await helloAt(port);
    while (last !== want && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      last = await helloAt(port);
    }
    return last;
  });

test.skipIf(!PS_WORKS || !SH_WORKS)("LAN and Tailscale (default): the tailnet is shown, its routes handed out, a same-user peer admitted after whois", () =>
  withHost((remote, tn) =>
    Effect.gen(function* () {
      yield* remote.setOn(true);
      const on = yield* stateWhen(remote, (s) => s.on && s.tailnet?.dnsName != null);
      expect(on).toMatchObject({ reach: "lan-and-tailscale", reachFixed: false, sameUserCheck: true, problem: null, tailnet: { addresses: [LOOPBACK], dnsName: DNS_NAME } });
      const port = on.port!;
      expect(yield* remote.hostRoutes).toEqual([
        { kind: "tailnet", address: LOOPBACK, port },
        { kind: "tailnet", address: DNS_NAME, port },
      ]);
      expect(yield* hello(port)).toBe(200);
      expect(tn.calls()).toContain(`whois --json ${LOOPBACK}`);
    }),
  ));

test.skipIf(!SH_WORKS)("the same-user check: no whois answer fails closed and says so; another user is refused; turned off, anyone signed may try", () =>
  withHost((remote, tn) =>
    Effect.gen(function* () {
      tn.setWhois(null);
      // Tailscale only (no advert): the check is the same on every reach that admits tailnet connections.
      yield* remote.setReach("tailscale-only", true);
      yield* remote.setOn(true);
      const port = (yield* stateWhen(remote, (s) => s.on)).port!;
      expect(yield* hello(port)).toBe("refused");
      yield* stateWhen(remote, (s) => s.problem === "tailnet-check-failed");
      tn.setWhois(OTHER);
      expect(yield* hello(port)).toBe("refused");
      // Tailscale answered (another user): the problem clears, the refusal stands.
      yield* stateWhen(remote, (s) => s.problem === null);
      yield* remote.setReach("tailscale-only", false);
      expect((yield* stateWhen(remote, (s) => !s.sameUserCheck)).on).toBe(true);
      expect(yield* hello(port)).toBe(200);
      // On again: the live sockets were admitted without it, so the listener rebinds; the refusal is back.
      yield* remote.setReach("tailscale-only", true);
      expect(yield* hello(port)).toBe("refused");
    }),
  ));

test.skipIf(!PS_WORKS || !SH_WORKS)("LAN only refuses tailnet connections and hands out no routes; Tailscale only waits for a tailnet, then binds it on the same port", () =>
  withHost((remote, tn) =>
    Effect.gen(function* () {
      yield* remote.setOn(true);
      const port = (yield* stateWhen(remote, (s) => s.on)).port!;
      yield* remote.setReach("lan-only", true);
      expect((yield* stateWhen(remote, (s) => s.reach === "lan-only")).on).toBe(true);
      expect(yield* hello(port)).toBe("refused");
      expect(yield* remote.hostRoutes).toEqual([]);

      tn.setIface("");
      yield* remote.setReach("tailscale-only", true);
      const waiting = yield* stateWhen(remote, (s) => s.reach === "tailscale-only" && s.problem === "tailnet-missing");
      expect(waiting).toMatchObject({ on: true, tailnet: null });
      expect(yield* hello(port)).toBe("refused");
      expect(yield* remote.hostRoutes).toEqual([]);

      tn.setIface(LOOPBACK);
      const bound = yield* stateWhen(remote, (s) => s.reach === "tailscale-only" && s.problem === null && s.tailnet !== null);
      expect(bound.port).toBe(port);
      expect(yield* helloEventually(port, 200)).toBe(200);
      expect((yield* remote.hostRoutes).map((r) => r.address)).toEqual([LOOPBACK, DNS_NAME]);

      // The tailnet goes away again: back to waiting.
      tn.setIface("");
      yield* stateWhen(remote, (s) => s.problem === "tailnet-missing");
      expect(yield* helloEventually(port, "refused")).toBe("refused");
    }),
  ));

test.skipIf(!SH_WORKS)("the headless VPS: always Tailscale only, another reach is refused", () =>
  withHost(
    (remote) =>
      Effect.gen(function* () {
        const first = yield* stateWhen(remote, () => true);
        expect(first).toMatchObject({ reach: "tailscale-only", reachFixed: true });
        const refused = yield* remote.setReach("lan-and-tailscale", true).pipe(Effect.flip);
        expect(refused).toMatchObject({ _tag: "RemoteUnavailable", reason: "reach-fixed" });
        yield* remote.setReach("tailscale-only", false);
        expect((yield* stateWhen(remote, (s) => !s.sameUserCheck)).reach).toBe("tailscale-only");
      }),
    { fixedReach: "tailscale-only" },
  ));

test.skipIf(!SH_WORKS)("GetHostInfo's name is the name the host state shows (iPhone spec §3)", () =>
  withHost((remote) =>
    Effect.gen(function* () {
      const state = yield* stateWhen(remote, () => true);
      const name = yield* remote.hostName;
      expect(name.length).toBeGreaterThan(0);
      expect(name).toBe(state.hostName);
    }),
  ));

test.skipIf(!SH_WORKS)("while Off the tailnet is read from the interfaces only: the CLI is never run", () =>
  withHost((remote, tn) =>
    Effect.gen(function* () {
      const off = yield* stateWhen(remote, (s) => s.tailnet !== null);
      expect(off).toMatchObject({ on: false, tailnet: { addresses: [LOOPBACK], dnsName: null } });
      // Several poll ticks pass with remote access Off.
      yield* Effect.sleep(POLL_MS * 5);
      expect(tn.calls()).toEqual([]);
      // On: the CLI is asked for the MagicDNS name.
      yield* remote.setReach("tailscale-only", true);
      yield* remote.setOn(true);
      expect((yield* stateWhen(remote, (s) => s.on && s.tailnet?.dnsName != null)).tailnet?.dnsName).toBe(DNS_NAME);
      expect(tn.calls()).toContain("status --json");
    }),
  ));

test.skipIf(!SH_WORKS)("a rebind that cannot bind stays meant-to-be-On: the poll retries until it binds again", () =>
  withHost((remote, tn) =>
    Effect.gen(function* () {
      yield* remote.setReach("tailscale-only", true);
      yield* remote.setOn(true);
      const port = (yield* stateWhen(remote, (s) => s.on)).port!;
      // The tailnet address moves to one this Mac cannot bind: the rebind fails, remote access drops.
      tn.setIface("127.0.0.2");
      yield* stateWhen(remote, (s) => !s.on);
      expect(yield* hello(port)).toBe("refused");
      // The address comes back: the poll starts it again, without the owner touching anything.
      tn.setIface(LOOPBACK);
      expect((yield* stateWhen(remote, (s) => s.on && s.problem === null)).port).toBe(port);
      expect(yield* helloEventually(port, 200)).toBe(200);
    }),
  ));
