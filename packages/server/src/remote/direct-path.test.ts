import type { Duplex } from "node:stream";
import { jwksVerifier } from "@aftermath/relay";
import { startRelayServer, type RelayServer } from "@aftermath/relay/node";
import { Effect, Exit, Scope, Stream } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { testIssuer, ticketClaimsFor } from "../../../relay/test/issuer.ts";
import { makeFakeInternet, type NatMode } from "./direct/fake-internet.js";
import { DIRECT_PATH_ADDRESS, type DirectNet, isDirectPath } from "./direct/punch.js";
import { x25519Generate } from "./noise.js";
import { initiate, noiseDeviceOf, noisePrologue, respond } from "./noise-duplex.js";
import { dialRelay, RELAY_REMOTE_ADDRESS, RelayHostAcceptor, type RelayTickets } from "./relay-link.js";

/*
 * AFT-551 end to end: a device and the host Mac, each in its own NATed home on a fake internet (both
 * homes on 192.168.1.x, a public STUN server between), meet in a real relay room (the standalone
 * relay on loopback) and punch a direct path through it. Cone NATs: the device's dial returns the
 * direct stream (route "Direct") and the relay session closes; a symmetric NAT: the punch times out
 * and the same dial goes on over the relay ("Relayed"). Noise IK runs end to end on both.
 */

const HOST_ID = "hostid-direct-0001";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const fakeRelay = async () => {
  const issuer = await testIssuer();
  const server: RelayServer = await startRelayServer({ host: "127.0.0.1", port: 0, verify: await jwksVerifier([issuer.jwk as never]) });
  cleanups.push(() => server.close());
  const url = `http://127.0.0.1:${server.port}`;
  const tickets: RelayTickets = async (hostId, role) => ({ ticket: await issuer.sign(issuer.key.privateKey, ticketClaimsFor(hostId, role, "acct-ada", Math.floor(Date.now() / 1000))), url });
  return { server, tickets };
};

const hostOn = async (tickets: RelayTickets, direct: DirectNet) => {
  const scope = await Effect.runPromise(Scope.make());
  cleanups.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  let connected = false;
  const acceptor = await Effect.runPromise(
    RelayHostAcceptor({ hostId: HOST_ID, tickets, backoffMs: [20], refusedBackoffMs: [20], onState: (c) => (connected = c), direct }).pipe(Scope.provide(scope)),
  );
  const accepted: Duplex[] = [];
  void Effect.runPromise(Stream.runForEach(acceptor.accept, (d) => Effect.sync(() => void accepted.push(d))).pipe(Scope.provide(scope))).catch(() => undefined);
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(check()).toBe(true);
  };
  await until(() => connected);
  return { accepted, until };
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

const addressOf = (d: Duplex) => (d as unknown as { remoteAddress?: string }).remoteAddress;

const scenario = async (deviceNat: NatMode, hostNat: NatMode) => {
  const internet = makeFakeInternet({ latencyMs: 5 });
  const stun = internet.stunServer("203.0.113.1");
  const deviceNet = internet.home("198.51.100.10", deviceNat).net("192.168.1.2", [stun]);
  const hostNet = internet.home("198.51.100.20", hostNat).net("192.168.1.2", [stun]);
  const relay = await fakeRelay();
  const host = await hostOn(relay.tickets, hostNet);
  const failed = new Map<string, number>();
  const started = Date.now();
  const raw = await dialRelay(HOST_ID, relay.tickets, {}, { net: deviceNet, failed, timeoutMs: 1500 });
  const elapsed = Date.now() - started;
  return { raw, host, failed, elapsed, relay, deviceNet };
};

/** The Noise handshake on the duplex the host accepted for this device, then an echo across it. */
const noiseEcho = async (raw: Duplex, accepted: Duplex) => {
  const hostKey = x25519Generate();
  const deviceKey = x25519Generate();
  const prologue = noisePrologue(HOST_ID);
  const responded = respond(accepted, { prologue, s: hostKey, timeoutMs: 3000, authorize: async (rs) => (rs.equals(deviceKey.publicKey) ? "dev-ada" : undefined) });
  const secure = await initiate(raw, { prologue, s: deviceKey, rs: hostKey.publicKey, timeoutMs: 3000 });
  const hostSide = await responded;
  expect(noiseDeviceOf(hostSide)).toBe("dev-ada");
  hostSide.pipe(hostSide);
  const back = readBytes(secure, 20_000);
  secure.write(Buffer.alloc(20_000, 5));
  expect((await back).equals(Buffer.alloc(20_000, 5))).toBe(true);
  secure.destroy();
  hostSide.destroy();
};

test("two NATed homes (cone NATs): the device connects directly, the route says Direct, Noise IK runs end to end", async () => {
  const { raw, host, failed } = await scenario("cone", "cone");
  expect(isDirectPath(raw)).toBe(true);
  expect(addressOf(raw)).toBe(DIRECT_PATH_ADDRESS);
  expect(failed.size).toBe(0);
  // The host got the relay session first (closed by the device), then the direct stream.
  await host.until(() => host.accepted.some((d) => addressOf(d) === DIRECT_PATH_ADDRESS));
  const direct = host.accepted.find((d) => addressOf(d) === DIRECT_PATH_ADDRESS)!;
  await noiseEcho(raw, direct);
});

test("a symmetric NAT: the punch times out, the same dial goes on over the relay (Relayed), Noise IK runs end to end", async () => {
  const { raw, host, failed, elapsed } = await scenario("symmetric", "cone");
  expect(isDirectPath(raw)).toBe(false);
  expect(elapsed).toBeLessThan(4000);
  expect(failed.has(HOST_ID)).toBe(true);
  await host.until(() => host.accepted.length >= 1);
  const relayed = host.accepted.find((d) => addressOf(d) === RELAY_REMOTE_ADDRESS)!;
  expect(host.accepted.some((d) => addressOf(d) === DIRECT_PATH_ADDRESS)).toBe(false);
  await noiseEcho(raw, relayed);
});

test("a host whose punch failed is not punched again for a while: the next dial goes straight to the relay", async () => {
  const internet = makeFakeInternet({ latencyMs: 5 });
  const stun = internet.stunServer("203.0.113.1");
  const deviceNet = internet.home("198.51.100.10", "cone").net("192.168.1.2", [stun]);
  const hostNet = internet.home("198.51.100.20", "cone").net("192.168.1.2", [stun]);
  const relay = await fakeRelay();
  await hostOn(relay.tickets, hostNet);
  const failed = new Map([[HOST_ID, Date.now()]]);
  const started = Date.now();
  const raw = await dialRelay(HOST_ID, relay.tickets, {}, { net: deviceNet, failed });
  expect(isDirectPath(raw)).toBe(false);
  expect(Date.now() - started).toBeLessThan(500);
  raw.destroy();
});
