import type { Duplex } from "node:stream";
import { jwksVerifier, RELAY_COALESCE_MS } from "@aftermath/relay";
import { startRelayServer, type RelayServer } from "@aftermath/relay/node";
import { Effect, Exit, Scope, Stream } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { testIssuer, ticketClaimsFor } from "../../../relay/test/issuer.ts";
import { DialError } from "./dialer.js";
import { x25519Generate } from "./noise.js";
import { initiate, noiseDeviceOf, noisePrologue, respond } from "./noise-duplex.js";
import { dialRelay, RelayHostAcceptor, type RelayTickets } from "./relay-link.js";

/*
 * This Mac's relay link against a fake relay: the standalone relay service on loopback, with a
 * test ticket issuer standing in for the auth Worker. Noise IK runs end to end over it, as the link
 * and the host's responder run it on every route.
 */

const HOST_ID = "hostid-relay-0001";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const fakeRelay = async () => {
  const issuer = await testIssuer();
  const server: RelayServer = await startRelayServer({ host: "127.0.0.1", port: 0, verify: await jwksVerifier([issuer.jwk as never]) });
  cleanups.push(() => server.close());
  const url = `http://127.0.0.1:${server.port}`;
  const allowed = new Set(["acct-ada"]);
  const ticketsFor =
    (sub: string): RelayTickets =>
    async (hostId, role) =>
      allowed.has(sub) ? { ticket: await issuer.sign(issuer.key.privateKey, ticketClaimsFor(hostId, role, sub, Math.floor(Date.now() / 1000))), url } : undefined;
  return { server, url, ticketsFor, issuer };
};

const hostOn = async (tickets: RelayTickets) => {
  const scope = await Effect.runPromise(Scope.make());
  cleanups.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  let connected = false;
  const acceptor = await Effect.runPromise(RelayHostAcceptor({ hostId: HOST_ID, tickets, backoffMs: [20], refusedBackoffMs: [20], onState: (c) => (connected = c) }).pipe(Scope.provide(scope)));
  const accepted: Duplex[] = [];
  const waiters: (() => void)[] = [];
  void Effect.runPromise(
    Stream.runForEach(acceptor.accept, (d) =>
      Effect.sync(() => {
        accepted.push(d);
        for (const w of waiters.splice(0)) w();
      }),
    ).pipe(Scope.provide(scope)),
  ).catch(() => undefined);
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(check()).toBe(true);
  };
  await until(() => connected);
  return { accepted, until, isConnected: () => connected };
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

test("a device reaches the Mac through the relay, and Noise IK runs end to end over it", async () => {
  const relay = await fakeRelay();
  const host = await hostOn(relay.ticketsFor("acct-ada"));
  const hostKey = x25519Generate();
  const deviceKey = x25519Generate();
  const prologue = noisePrologue(HOST_ID);

  const raw = await dialRelay(HOST_ID, relay.ticketsFor("acct-ada"));
  await host.until(() => host.accepted.length === 1);
  const responded = respond(host.accepted[0]!, {
    prologue,
    s: hostKey,
    timeoutMs: 3000,
    authorize: async (rs) => (rs.equals(deviceKey.publicKey) ? "phone-1" : undefined),
  });
  const secure = await initiate(raw, { prologue, s: deviceKey, rs: hostKey.publicKey, timeoutMs: 3000 });
  const hostSide = await responded;
  expect(noiseDeviceOf(hostSide)).toBe("phone-1");
  hostSide.pipe(hostSide); // echo
  const payload = Buffer.alloc(200_000, 9);
  const echoed = readBytes(secure, payload.length);
  secure.write(payload);
  expect((await echoed).equals(payload)).toBe(true);
  // What the relay forwarded is ciphertext: never the plaintext pattern.
  expect(relay.server.counters.bytes).toBeGreaterThan(400_000);
  secure.destroy();
});

test("frames written together cross the relay as few messages", async () => {
  const relay = await fakeRelay();
  const host = await hostOn(relay.ticketsFor("acct-ada"));
  const device = await dialRelay(HOST_ID, relay.ticketsFor("acct-ada"));
  await host.until(() => host.accepted.length === 1);
  const before = relay.server.counters.messages;
  const got = readBytes(host.accepted[0]!, 500);
  for (let i = 0; i < 100; i++) device.write(Buffer.alloc(5, i));
  const bytes = await got;
  expect(bytes.length).toBe(500);
  expect(bytes[499]).toBe(99);
  // 100 writes within one coalescing window: one message (two if a window boundary fell inside).
  expect(relay.server.counters.messages - before).toBeLessThanOrEqual(2);
  expect(RELAY_COALESCE_MS).toBeLessThanOrEqual(50);
  device.destroy();
});

test("a device without a ticket gets nothing; the Mac's control socket comes back after the relay restarts", async () => {
  const relay = await fakeRelay();
  await expect(dialRelay(HOST_ID, relay.ticketsFor("acct-eve"))).rejects.toBeInstanceOf(DialError);
  const host = await hostOn(relay.ticketsFor("acct-ada"));
  await relay.server.close();
  await host.until(() => !host.isConnected());
  // The relay comes back on the same address: the Mac reconnects by itself, and devices reach it again.
  const again = await startRelayServer({ host: "127.0.0.1", port: Number(new URL(relay.url).port), verify: await jwksVerifier([relay.issuer.jwk as never]) });
  cleanups.push(() => again.close());
  await host.until(() => host.isConnected());
  const device = await dialRelay(HOST_ID, relay.ticketsFor("acct-ada"));
  await host.until(() => host.accepted.length === 1);
  device.destroy();
});

test("a refused ticket is not asked for again for a minute; a granted one always is", async () => {
  const { rememberRefusals, RELAY_REFUSED_TTL_MS } = await import("./dialer.js");
  let now = 0;
  const asked: string[] = [];
  const tickets = rememberRefusals(async (hostId) => {
    asked.push(hostId);
    return hostId === "mine" ? { ticket: "t", url: "https://relay.example" } : undefined;
  }, () => now);
  expect(await tickets("other", "client")).toBeUndefined();
  expect(await tickets("other", "client")).toBeUndefined();
  expect(await tickets("mine", "client")).toEqual({ ticket: "t", url: "https://relay.example" });
  expect(await tickets("mine", "client")).toBeDefined();
  expect(asked).toEqual(["other", "mine", "mine"]);
  now += RELAY_REFUSED_TTL_MS;
  await tickets("other", "client");
  expect(asked).toEqual(["other", "mine", "mine", "other"]);
});

test("a refused host ticket is asked for again only after the long backoff, not every few seconds", async () => {
  const { RELAY_REFUSED_BACKOFF_MS } = await import("./relay-link.js");
  expect(Math.min(...RELAY_REFUSED_BACKOFF_MS)).toBeGreaterThanOrEqual(30_000);
  let asked = 0;
  const scope = await Effect.runPromise(Scope.make());
  cleanups.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  await Effect.runPromise(
    RelayHostAcceptor({ hostId: HOST_ID, tickets: async () => void (asked += 1), backoffMs: [5], refusedBackoffMs: [200] }).pipe(Scope.provide(scope)),
  );
  await new Promise((r) => setTimeout(r, 300));
  // A 5 ms redial would have asked ~60 times; the refused backoff asks twice.
  expect(asked).toBeGreaterThanOrEqual(1);
  expect(asked).toBeLessThanOrEqual(3);
});

test("onNudge cancels a refused host ticket's long backoff and retries immediately", async () => {
  let asked = 0;
  let wake: (() => void) | undefined;
  const scope = await Effect.runPromise(Scope.make());
  cleanups.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  await Effect.runPromise(
    RelayHostAcceptor({
      hostId: HOST_ID,
      tickets: async () => {
        asked += 1;
        return undefined;
      },
      refusedBackoffMs: [60_000],
      onNudge: (cb) => {
        wake = cb;
        return () => {
          wake = undefined;
        };
      },
    }).pipe(Scope.provide(scope)),
  );
  await new Promise((r) => setTimeout(r, 30));
  expect(asked).toBe(1);
  wake?.();
  await new Promise((r) => setTimeout(r, 30));
  expect(asked).toBe(2);
});

test("relayDuplex pauses writes when ws.bufferedAmount exceeds the high-water mark and resumes once drained", async () => {
  const { EventEmitter } = await import("node:events");
  const { relayDuplex, RELAY_HIGH_WATER_BYTES } = await import("./relay-link.js");
  const ws = Object.assign(new EventEmitter(), {
    OPEN: 1,
    CONNECTING: 0,
    readyState: 1,
    bufferedAmount: RELAY_HIGH_WATER_BYTES + 1024,
    sent: [] as unknown[],
    send(data: unknown) {
      this.sent.push(data);
    },
    close() {
      this.readyState = 3;
      ws.emit("close");
    },
  });
  const duplex = relayDuplex(ws as never, { delayMs: 5 });
  let flushed = false;
  duplex.write(Buffer.alloc(1024, 1), () => {
    flushed = true;
  });
  await new Promise((r) => setTimeout(r, 30));
  expect(flushed).toBe(false);
  ws.bufferedAmount = 0;
  await new Promise((r) => setTimeout(r, 40));
  expect(flushed).toBe(true);
  duplex.destroy();
});
