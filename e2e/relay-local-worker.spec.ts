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
import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import { expect, test } from "@playwright/test";
import WebSocket from "ws";
import { x25519Generate } from "../packages/server/src/remote/noise";
import { initiate, noiseDeviceOf, noisePrologue, respond } from "../packages/server/src/remote/noise-duplex";
import { dialRelay, type RelayTickets, startRelayHost } from "../packages/server/src/remote/relay-link";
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
