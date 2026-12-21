// Remote access without Tailscale (AFT-546), end to end against a local Worker: the auth Worker
// runs in workerd as Cloudflare runs it (helpers/local-worker.ts: its relay Durable Object, a local
// D1 with the real migrations). The Mac's real relay acceptor and a device's real relay dial
// (packages/server/src/remote/relay-link.ts) meet in the Mac's relay room, with tickets minted by
// the Worker's `/relay/ticket` for signed-in accounts, and run Noise IK end to end over it. No
// Electron app runs: the phone's and the Mac's network code is what is under test.
//
// How this can fail (written before the test):
// - the Worker mints a ticket for an account the Mac does not admit, or for a phone as the Mac;
// - the room lets in a socket without a ticket, or with one for another Mac;
// - the Durable Object loses the rendezvous between the device's socket and the Mac's (hibernation
//   state kept in memory instead of the sockets' attachments);
// - bytes are altered, reordered or lost through the relay, or the relay sees plaintext;
// - coalescing merges frames so the Noise stream breaks.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Duplex } from "node:stream";
import { expect, test } from "@playwright/test";
import WebSocket from "ws";
import { x25519Generate } from "../packages/server/src/remote/noise";
import { initiate, noiseDeviceOf, noisePrologue, respond } from "../packages/server/src/remote/noise-duplex";
import { ADD_DEVICE_COPY, LINK_COPY, MACHINES_COPY } from "../packages/contracts/src/index";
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

/** A raw socket into the room: its close code, or the refused upgrade's status (negative). */
const rawOutcome = (url: string) =>
  new Promise<number>((resolve) => {
    const ws = new WebSocket(url);
    ws.once("unexpected-response", (_req, res) => {
      resolve(-(res.statusCode ?? 0));
      ws.terminate();
    });
    ws.once("close", (code) => resolve(code));
    ws.on("error", () => undefined);
  });

test("a signed-in device reaches the Mac through its relay room on a local Worker, Noise end to end", async () => {
  test.setTimeout(120_000);
  const ada = `acct-ada-${randomBytes(4).toString("hex")}`;
  const eveId = `acct-eve-${randomBytes(4).toString("hex")}`;
  const worker = await startLocalWorker([ada, eveId]);
  let stopHost: (() => Promise<void>) | undefined;
  try {
    const hostId = `host-${randomBytes(8).toString("hex")}`;
    const mac = await worker.accessToken(ada, "aftermath-desktop");
    const phone = await worker.accessToken(ada, "aftermath-ios");
    const eve = await worker.accessToken(eveId, "aftermath-ios");

    // The Mac writes its directory row (as remote access does while signed in).
    const put = await fetch(`${worker.origin}/directory/macs/${hostId}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${mac}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Ada's Mac", noisePub: NOISE_PUB, routes: [] }),
    });
    expect(put.status).toBe(200);
    const row = (await put.json()) as { mac: { relay: { url: string } } };
    expect(row.mac.relay.url).toBe(worker.origin);

    // Strangers: no ticket for another account; no socket without a ticket.
    expect(await ticketsFrom(worker, eve)(hostId, "client")).toBeUndefined();
    expect(await ticketsFrom(worker, phone)(hostId, "host")).toBeUndefined();
    const room = `${worker.origin.replace(/^http/, "ws")}/relay/${hostId}`;
    expect(await rawOutcome(room)).toBe(-401);
    expect(await rawOutcome(`${room}?ticket=forged.ticket.value`)).toBe(-401);
    // A real ticket is bound to its Mac's room: the same ticket opens no other Mac's room.
    const granted = await ticketsFrom(worker, phone)(hostId, "client");
    expect(granted?.ticket).toBeTruthy();
    const otherRoom = `${worker.origin.replace(/^http/, "ws")}/relay/host-${randomBytes(8).toString("hex")}`;
    expect(await rawOutcome(`${otherRoom}?ticket=${encodeURIComponent(granted!.ticket)}`)).toBe(-401);

    // The Mac's control socket joins its room.
    let connected = false;
    const accepted: Duplex[] = [];
    stopHost = await startRelayHost({ hostId, tickets: ticketsFrom(worker, mac), backoffMs: [100], onState: (c) => (connected = c), onAccept: (d) => accepted.push(d) });
    await until(() => connected);

    // A device from "another network": only the relay. Noise IK with the Mac's static, as on every route.
    const hostKey = x25519Generate();
    const deviceKey = x25519Generate();
    const prologue = noisePrologue(hostId);
    const raw = await dialRelay(hostId, ticketsFrom(worker, phone));
    await until(() => accepted.length === 1);
    const responded = respond(accepted[0]!, { prologue, s: hostKey, timeoutMs: 5000, authorize: async (rs) => (rs.equals(deviceKey.publicKey) ? "phone-1" : undefined) });
    const secure = await initiate(raw, { prologue, s: deviceKey, rs: hostKey.publicKey, timeoutMs: 5000 });
    const hostSide = await responded;
    expect(noiseDeviceOf(hostSide)).toBe("phone-1");
    // The route shows as Relayed: the Mac's side of the session carries the relay's mark (its
    // remote-access presence lists the device "via relay"), and that kind's words on every surface
    // are "Relayed": the Mac's devices list, Machines, and the remote window's chip.
    expect((accepted[0] as Duplex & { remoteAddress?: string }).remoteAddress).toBe(RELAY_REMOTE_ADDRESS);
    expect(ADD_DEVICE_COPY.route.relay).toBe("Relayed");
    expect(MACHINES_COPY.routes.relay).toBe("Relayed · Noise");
    expect(LINK_COPY.relayChip).toBe("Relayed · encrypted by Noise");
    hostSide.pipe(hostSide);
    const payload = randomBytes(300_000);
    const echoed = readBytes(secure, payload.length);
    secure.write(payload);
    expect((await echoed).equals(payload)).toBe(true);

    // The room counted what it forwarded (the cost guard), and the owner alone may read it.
    const stats = await fetch(`${worker.origin}/relay/${hostId}/stats`, { headers: { authorization: `Bearer ${phone}` } });
    expect(stats.status).toBe(200);
    const counted = (await stats.json()) as { messages: number; bytes: number; hostOnline: boolean; paired: number };
    expect(counted.hostOnline).toBe(true);
    expect(counted.paired).toBe(1);
    expect(counted.bytes).toBeGreaterThan(600_000);
    // 300 KB each way in 64 KiB coalesced batches plus the handshake: a few dozen messages, not thousands.
    expect(counted.messages).toBeLessThan(100);
    expect((await fetch(`${worker.origin}/relay/${hostId}/stats`, { headers: { authorization: `Bearer ${eve}` } })).status).toBe(404);
    secure.destroy();
  } finally {
    await stopHost?.();
    await worker.stop();
  }
});

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * The relay's unit and conformance suites (review note: run them where node_modules exists). The same
 * conformance cases must pass on both hosts of the protocol: the standalone Node relay and the
 * Worker's Durable Object (re-created on every event, as after hibernation), the malformed-path
 * case included. Then admission (a stranger is refused, a ticket expires), frame coalescing, the
 * Worker's anonymous data path, and the Mac's relay link and its fallback behind LAN/Tailscale.
 */
test("relay-unit-suites-conformance-admission-coalescing-link", async () => {
  test.setTimeout(360_000);
  // The server's suites run from packages/server: its vite config resolves the app's virtual
  // modules (a root run cannot load remote-service's imports).
  // AFT-554: use detached async spawn so a hanging vitest/workerd descendant is killed via its
  // process group instead of blocking the Playwright worker forever on inherited stdio pipes.
  const vitest = async (cwd: string, files: string[]) => {
    const child = spawn(join(ROOT, "node_modules", ".bin", "vp"), ["test", "run", ...files, "--reporter=verbose"], {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
    });
    const chunks: Buffer[] = [];
    child.stdout?.on("data", (d: Buffer) => chunks.push(d));
    child.stderr?.on("data", (d: Buffer) => chunks.push(d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    }, 110_000);
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code));
    }).finally(() => clearTimeout(timer));
    // eslint-disable-next-line no-control-regex
    const out = Buffer.concat(chunks).toString("utf8").replace(/\u001b\[[0-9;]*m/g, "");
    expect(timedOut, `vitest timed out after 110s:\n${out.slice(-4000)}`).toBe(false);
    expect(status, out.slice(-4000)).toBe(0);
    return out;
  };
  const out = [
    await vitest(ROOT, ["packages/relay", "infra/auth-worker/test/relay.test.ts"]),
    await vitest(join(ROOT, "packages", "server"), ["src/remote/relay-link.test.ts", "src/remote/relay-route.test.ts"]),
    // The Machines view's route words (its `@/` alias resolves from apps/web).
    await vitest(join(ROOT, "apps", "web"), ["src/machines/machine-words.test.ts"]),
  ].join("\n");
  const passed = (name: string) => out.split("\n").some((line) => line.includes("✓") && line.includes(name));
  const conformance = [
    "pairs a device with the Mac and forwards bytes both ways, untouched",
    "rejects a stranger: no ticket, a forged one, another Mac's, an expired one",
    "a malformed room path or data socket is refused, and the relay stays up",
    "a wrong data key is refused and leaves the device waiting",
    "a device finds the Mac offline when its control socket is not connected",
    "binary before ready, or text on a data path, ends the socket",
    "one end leaving closes the other; the Mac can refuse a device",
    "a newer control socket replaces the older one",
    // AFT-551: `ready` offers signalling; a paired session forwards at most two metered signals each way.
    "AFT-551: ready offers signalling; a paired session's signal text crosses both ways, an oversized one ends it",
    "AFT-551: a socket sending more signals than the exchange needs ends the session",
  ];
  for (const host of ["relay conformance: standalone Node service", "relay conformance: Durable Object on the auth Worker"]) {
    for (const name of conformance) expect(passed(`${host} > ${name}`), `passed on ${host}: ${name}`).toBe(true);
  }
  for (const name of [
    // Coalescing and ticket claims (packages/relay).
    "frames written within the window go out as one message, in order",
    "a batch that reaches the size cap goes at once; a larger chunk is split",
    "a token stream of 1000 small frames over one second costs about 25 messages, not 1000",
    "refuses an expired ticket, another room's, an unknown role, a missing subject",
    // The Worker's tickets and data path.
    "a stranger gets nothing: another account, an unknown Mac, no token",
    "an account the Mac lists (a paired device, an invited guest) gets a client ticket",
    "a minted ticket opens the room through the Worker, and expires after a minute",
    "the owner reads the room's counters; nobody else does",
    "an anonymous data socket never makes a room: bad shapes, an unknown Mac, too many from one IP",
    // The Mac's relay link.
    "a device reaches the Mac through the relay, and Noise IK runs end to end over it",
    "frames written together cross the relay as few messages",
    "a device without a ticket gets nothing; the Mac's control socket comes back after the relay restarts",
    "a refused host ticket is asked for again only after the long backoff, not every few seconds",
    // The route in use is shown: "Relayed · Noise" in Machines.
    "the route chip names the route in use, or says it is not connected",
    // LAN/Tailscale first, the relay once they do not answer.
    "the link uses the host's own address while it answers, and the relay once it does not",
  ]) {
    expect(passed(name), `unit test ran and passed: ${name}`).toBe(true);
  }
});
