// Direct peer-to-peer path before the relay (AFT-551), end to end against a local Worker: the auth
// Worker runs in workerd as Cloudflare runs it (helpers/local-worker.ts), so the relay room that
// carries the candidate exchange is its real Durable Object. The Mac's real relay acceptor and a
// device's real relay dial (packages/server/src/remote/relay-link.ts) each sit in their own NATed
// home on a fake internet (packages/server/src/remote/direct/fake-internet.ts: both homes on
// 192.168.1.x, a public STUN server between), signal through the room, and punch through the NATs.
// No Electron app runs: the phone's and the Mac's network code is what is under test.
//
// How this can fail (written before the test):
// - the deployed room does not offer signalling in `ready`, or drops/closes on the `signal` text;
// - the punch picks a wrong address (the other home's private 192.168.1.2, or its own socket);
// - the device keeps the relay session open after going direct, so the relay still carries the bytes;
// - a symmetric NAT stalls the dial instead of falling back to the relay;
// - Noise IK breaks over the UDP stream (lost, reordered or duplicated bytes);
// - the route is shown with the wrong words.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Duplex } from "node:stream";
import { expect, test } from "@playwright/test";
import { x25519Generate } from "../packages/server/src/remote/noise";
import { initiate, noiseDeviceOf, noisePrologue, respond } from "../packages/server/src/remote/noise-duplex";
import { ADD_DEVICE_COPY, LINK_COPY, MACHINES_COPY } from "../packages/contracts/src/index";
import { makeFakeInternet, type NatMode } from "../packages/server/src/remote/direct/fake-internet";
import { DIRECT_PATH_ADDRESS, isDirectPath } from "../packages/server/src/remote/direct/punch";
import { dialRelay, RELAY_REMOTE_ADDRESS, type RelayTickets, startRelayHost } from "../packages/server/src/remote/relay-link";
import { type LocalWorker, startLocalWorker } from "./helpers/local-worker";

const NOISE_PUB = Buffer.alloc(32, 7).toString("base64");
const WAIT_MS = 15_000;

const until = async (check: () => boolean, ms = WAIT_MS) => {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  expect(check()).toBe(true);
};

const readBytes = (d: Duplex, n: number) =>
  new Promise<Buffer>((resolve) => {
    const parts: Buffer[] = [];
    let got = 0;
    d.on("data", (c: Buffer) => {
      parts.push(c);
      got += c.length;
      if (got >= n) resolve(Buffer.concat(parts));
    });
  });

const ticketsFrom = (worker: LocalWorker, token: string): RelayTickets => async (hostId, role) => {
  const response = await fetch(`${worker.origin}/relay/ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ hostId, role }),
  });
  if (!response.ok) return undefined;
  return (await response.json()) as { ticket: string; url: string };
};

const addressOf = (d: Duplex) => (d as Duplex & { remoteAddress?: string }).remoteAddress;

/**
 * A signed-in Mac and phone of one account, each behind its own NAT; the phone dials the Mac's relay
 * room (with a direct-path attempt), Noise IK runs over whatever the dial returned, 300 KB echo
 * across it. Returns what the device got and what the room counted.
 */
const meet = async (deviceNat: NatMode, hostNat: NatMode) => {
  const ada = `acct-ada-${randomBytes(4).toString("hex")}`;
  const worker = await startLocalWorker([ada]);
  let stopHost: (() => Promise<void>) | undefined;
  try {
    const hostId = `host-${randomBytes(8).toString("hex")}`;
    const mac = await worker.accessToken(ada, "aftermath-desktop");
    const phone = await worker.accessToken(ada, "aftermath-ios");
    const put = await fetch(`${worker.origin}/directory/macs/${hostId}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${mac}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Ada's Mac", noisePub: NOISE_PUB, routes: [] }),
    });
    expect(put.status).toBe(200);

    const internet = makeFakeInternet({ latencyMs: 5 });
    const stun = internet.stunServer("203.0.113.1");
    const hostNet = internet.home("198.51.100.20", hostNat).net("192.168.1.2", [stun]);
    const deviceNet = internet.home("198.51.100.10", deviceNat).net("192.168.1.2", [stun]);

    let connected = false;
    const accepted: Duplex[] = [];
    stopHost = await startRelayHost({ hostId, tickets: ticketsFrom(worker, mac), backoffMs: [100], onState: (c) => (connected = c), onAccept: (d) => accepted.push(d), direct: hostNet });
    await until(() => connected);

    const failed = new Map<string, number>();
    const started = Date.now();
    const raw = await dialRelay(hostId, ticketsFrom(worker, phone), {}, { net: deviceNet, failed, timeoutMs: 2500 });
    const dialMs = Date.now() - started;
    const direct = isDirectPath(raw);
    // The Mac takes the session it will speak Noise on: the direct stream, or the relayed one.
    const wanted = direct ? DIRECT_PATH_ADDRESS : RELAY_REMOTE_ADDRESS;
    await until(() => accepted.some((d) => addressOf(d) === wanted));
    const hostRaw = accepted.find((d) => addressOf(d) === wanted)!;
    // Gone direct, the device closes the relay session it signalled on: the Mac's relayed side ends.
    let relayClosed = false;
    if (direct) {
      const relayed = accepted.find((d) => addressOf(d) === RELAY_REMOTE_ADDRESS);
      await until(() => relayed === undefined || relayed.destroyed);
      relayClosed = relayed === undefined || relayed.destroyed;
    }

    const hostKey = x25519Generate();
    const deviceKey = x25519Generate();
    const prologue = noisePrologue(hostId);
    const responded = respond(hostRaw, { prologue, s: hostKey, timeoutMs: 5000, authorize: async (rs) => (rs.equals(deviceKey.publicKey) ? "phone-1" : undefined) });
    const secure = await initiate(raw, { prologue, s: deviceKey, rs: hostKey.publicKey, timeoutMs: 5000 });
    const hostSide = await responded;
    expect(noiseDeviceOf(hostSide)).toBe("phone-1");
    hostSide.pipe(hostSide);
    const payload = randomBytes(300_000);
    const echoed = readBytes(secure, payload.length);
    secure.write(payload);
    expect((await echoed).equals(payload)).toBe(true);

    const stats = await fetch(`${worker.origin}/relay/${hostId}/stats`, { headers: { authorization: `Bearer ${phone}` } });
    expect(stats.status).toBe(200);
    const counted = (await stats.json()) as { messages: number; bytes: number; hostOnline: boolean; paired: number };
    secure.destroy();
    return { direct, relayClosed, rawAddress: addressOf(raw), hostAddress: addressOf(hostRaw), dialMs, failed, hostId, counted };
  } finally {
    await stopHost?.();
    await worker.stop();
  }
};

test("two NATed homes connect directly through the deployed relay room's signalling: the route says Direct, Noise end to end, the relay carries almost nothing", async () => {
  test.setTimeout(120_000);
  const r = await meet("cone", "cone");
  expect(r.direct).toBe(true);
  expect(r.rawAddress).toBe(DIRECT_PATH_ADDRESS);
  expect(r.relayClosed).toBe(true);
  // The Mac's presence lists the device "via direct"; that kind's words on every surface say Direct.
  expect(r.hostAddress).toBe(DIRECT_PATH_ADDRESS);
  expect(ADD_DEVICE_COPY.route.direct).toBe("Direct");
  expect(MACHINES_COPY.routes.direct).toBe("Direct · Noise");
  expect(LINK_COPY.directChip).toBe("Direct · encrypted by Noise");
  expect(r.failed.size).toBe(0);
  // 600 KB crossed the direct path; the room only forwarded the two signals.
  expect(r.counted.bytes).toBeLessThan(20_000);
});

test("a symmetric NAT falls back to the relay within the punch budget: the route says Relayed, Noise end to end over the room", async () => {
  test.setTimeout(120_000);
  const r = await meet("symmetric", "cone");
  expect(r.direct).toBe(false);
  expect(r.rawAddress).not.toBe(DIRECT_PATH_ADDRESS);
  expect(r.hostAddress).toBe(RELAY_REMOTE_ADDRESS);
  expect(ADD_DEVICE_COPY.route.relay).toBe("Relayed");
  expect(LINK_COPY.relayChip).toBe("Relayed · encrypted by Noise");
  // The punch gave up in time (2.5 s budget), and that Mac is not punched again for a while.
  expect(r.dialMs).toBeLessThan(10_000);
  expect(r.failed.has(r.hostId)).toBe(true);
  // This time the room carried the whole echo.
  expect(r.counted.bytes).toBeGreaterThan(600_000);
});

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * One command, run without blocking the test runner (a blocking spawnSync kept Playwright's own
 * timeout from firing: a hung child then hung the whole run with no output). It is killed, with
 * every process it started, after `ms`; its output is printed as it comes so a stall is visible.
 */
const run = (cmd: string, args: string[], cwd: string, ms: number) =>
  new Promise<string>((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
    });
    let out = "";
    const take = (chunk: Buffer) => {
      out += chunk.toString("utf8");
      process.stdout.write(chunk);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    let timedOut = false;
    const kill = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, ms);
    child.once("close", (code) => {
      clearTimeout(timer);
      // eslint-disable-next-line no-control-regex
      const clean = out.replace(/\u001b\[[0-9;]*m/g, "");
      expect(timedOut, `${cmd} ${args.join(" ")} ran past ${ms} ms:\n${clean.slice(-4000)}`).toBe(false);
      expect(code, clean.slice(-4000)).toBe(0);
      resolve(clean);
    });
    child.once("error", (e) => {
      clearTimeout(timer);
      expect(String(e), "the command could not start").toBe("");
      resolve("");
    });
  });

/**
 * The direct path's unit suites: the STUN codec, the UDP stream under loss, the punch on cone and
 * symmetric fake NATs with Noise over it, and the room's signalling on both relay hosts (the
 * standalone Node relay and the Worker's Durable Object). The iPhone's side (AftermathKit
 * DirectPathTests) runs with the package's own swift test, not here: a second SwiftPM on the same
 * build directory waits on the first one's lock without a word.
 */
test("direct-path-unit-suites-stun-stream-punch-signalling", async () => {
  test.setTimeout(300_000);
  const vp = join(ROOT, "node_modules", ".bin", "vp");
  const out = [
    await run(vp, ["test", "run", "packages/relay", "infra/auth-worker/test/relay.test.ts", "--reporter=verbose"], ROOT, 120_000),
    await run(vp, ["test", "run", "src/remote/direct", "src/remote/direct-path.test.ts", "--reporter=verbose"], join(ROOT, "packages", "server"), 120_000),
  ].join("\n");
  const passed = (name: string) => out.split("\n").some((line) => line.includes("✓") && line.includes(name));
  for (const host of ["relay conformance: standalone Node service", "relay conformance: Durable Object on the auth Worker"]) {
    for (const name of [
      "AFT-551: ready offers signalling; a paired session's signal text crosses both ways, an oversized one ends it",
      "AFT-551: a socket sending more signals than the exchange needs ends the session",
    ]) {
      expect(passed(`${host} > ${name}`), `passed on ${host}: ${name}`).toBe(true);
    }
  }
  for (const name of [
    "STUN: a Binding answer gives back the mapped address; another transaction's is ignored",
    "the UDP stream delivers every byte in order both ways over a path that drops 15% of datagrams",
    "cone NAT ⇄ cone NAT: the device reaches the host directly; candidates carry what STUN saw",
    "one end going away ends the other's stream cleanly (an end, no error), as a closed relay socket does",
    "a symmetric NAT on either side: no direct path within the timeout (the relay stays)",
    "Noise IK runs end to end over the direct path: the host knows the device, bytes cross encrypted",
    "two NATed homes (cone NATs): the device connects directly, the route says Direct, Noise IK runs end to end",
    "a symmetric NAT: the punch times out, the same dial goes on over the relay (Relayed), Noise IK runs end to end",
    "a host whose punch failed is not punched again for a while: the next dial goes straight to the relay",
  ]) {
    expect(passed(name), `unit test ran and passed: ${name}`).toBe(true);
  }
});
