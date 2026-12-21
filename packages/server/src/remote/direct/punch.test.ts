import type { Duplex } from "node:stream";
import { expect, test } from "vite-plus/test";
import { x25519Generate } from "../noise.js";
import { initiate, noiseDeviceOf, noisePrologue, respond } from "../noise-duplex.js";
import { makeFakeInternet, type NatMode } from "./fake-internet.js";
import { answerClientPunch, DIRECT_PATH_ADDRESS, type HostSignal, isDirectPath, parseClientSignal, parseHostSignal, startClientPunch } from "./punch.js";
import { bindingRequest, bindingResponse, parseBindingResponse } from "./stun.js";
import { makeUdpStream, PacketType, packet } from "./udp-stream.js";

/*
 * AFT-551: the direct path on fake NATed networks. Two homes that both use 192.168.1.x, each behind
 * its own NAT, with a public STUN server between them: a cone NAT on both sides connects directly;
 * a symmetric NAT on either side times out and the session keeps the relay.
 */

const readAll = (d: Duplex, bytes: number) =>
  new Promise<Buffer>((resolve) => {
    const parts: Buffer[] = [];
    let n = 0;
    d.on("data", (c: Buffer) => {
      parts.push(c);
      n += c.length;
      if (n >= bytes) resolve(Buffer.concat(parts));
    });
  });

test("STUN: a Binding answer gives back the mapped address; another transaction's is ignored", () => {
  const { packet: req, txid } = bindingRequest();
  const answer = bindingResponse(req, { ip: "198.51.100.23", port: 61000 });
  expect(answer).not.toBeNull();
  expect(parseBindingResponse(answer!, txid)).toEqual({ ip: "198.51.100.23", port: 61000 });
  expect(parseBindingResponse(answer!, bindingRequest().txid)).toBeNull();
  expect(parseBindingResponse(Buffer.from("not stun at all, not at all"), txid)).toBeNull();
});

test("the UDP stream delivers every byte in order both ways over a path that drops 15% of datagrams", async () => {
  const internet = makeFakeInternet({ loss: 0.15, latencyMs: 2, seed: 7 });
  const stun = internet.stunServer("203.0.113.1");
  const a = await internet.home("198.51.100.10", "cone").net("192.168.1.2", [stun]).open();
  const b = await internet.home("198.51.100.20", "cone").net("192.168.1.2", [stun]).open();
  // Open both NATs toward each other first (what the punch does), then run the stream.
  const token = Buffer.alloc(8, 3);
  for (let i = 0; i < 5; i++) {
    a.send(packet(PacketType.probe, token), 20000, "198.51.100.20");
    b.send(packet(PacketType.probe, token), 20000, "198.51.100.10");
  }
  const sa = makeUdpStream({ token, send: (d) => a.send(d, 20000, "198.51.100.20") });
  const sb = makeUdpStream({ token, send: (d) => b.send(d, 20000, "198.51.100.10") });
  a.onMessage((d) => sa.receive(d));
  b.onMessage((d) => sb.receive(d));
  const big = Buffer.alloc(200_000);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31) % 251;
  const atB = readAll(sb.duplex, big.length);
  const atA = readAll(sa.duplex, 50_000);
  sa.duplex.write(big);
  sb.duplex.write(big.subarray(0, 50_000));
  expect((await atB).equals(big)).toBe(true);
  expect((await atA).equals(big.subarray(0, 50_000))).toBe(true);
  expect(internet.stats().dropped).toBeGreaterThan(0);
  sa.duplex.destroy();
  sb.duplex.destroy();
});

/** A device in one home, the host Mac in another; the signals cross as the relay room would carry them. */
const punchBetween = async (clientNat: NatMode, hostNat: NatMode) => {
  const internet = makeFakeInternet({ latencyMs: 5 });
  const stun = internet.stunServer("203.0.113.1");
  const deviceNet = internet.home("198.51.100.10", clientNat).net("192.168.1.2", [stun]);
  const hostNet = internet.home("198.51.100.20", hostNat).net("192.168.1.2", [stun]);
  const started = Date.now();
  const client = await startClientPunch(deviceNet, { timeoutMs: 1500, startedAt: started });
  // Through the room: JSON both ways, parsed by the other end.
  const clientSignal = parseClientSignal(JSON.parse(JSON.stringify(client.signal)));
  expect(clientSignal).not.toBeNull();
  let hostStream: Duplex | undefined;
  const hostGot = new Promise<Duplex>((resolve) => {
    void answerClientPunch(
      hostNet,
      clientSignal!,
      (signal) => {
        hostSignal = parseHostSignal(JSON.parse(JSON.stringify(signal)));
        signalled();
      },
      (d) => {
        hostStream = d;
        resolve(d);
      },
      { waitMs: 3000 },
    );
  });
  let hostSignal: HostSignal | null = null;
  let signalled: () => void = () => undefined;
  await new Promise<void>((r) => (signalled = r));
  const direct = await client.connect(hostSignal!);
  return { direct, hostGot, hostStream: () => hostStream, elapsed: Date.now() - started, clientSignal: clientSignal!, hostSignal: hostSignal! };
};

test("cone NAT ⇄ cone NAT: the device reaches the host directly; candidates carry what STUN saw", async () => {
  const { direct, hostGot, clientSignal, hostSignal } = await punchBetween("cone", "cone");
  expect(clientSignal.candidates).toContainEqual({ ip: "198.51.100.10", port: 20000 });
  expect(hostSignal.candidates).toContainEqual({ ip: "198.51.100.20", port: 20000 });
  expect(direct).not.toBeNull();
  expect(isDirectPath(direct!)).toBe(true);
  const host = await hostGot;
  expect((host as unknown as { remoteAddress: string }).remoteAddress).toBe(DIRECT_PATH_ADDRESS);
  const back = readAll(direct!, 5);
  host.write("hello");
  expect((await back).toString()).toBe("hello");
  direct!.destroy();
  host.destroy();
});

test("one end going away ends the other's stream cleanly (an end, no error), as a closed relay socket does", async () => {
  const { direct, hostGot } = await punchBetween("cone", "cone");
  const host = await hostGot;
  const errors: unknown[] = [];
  host.on("error", (e) => errors.push(e));
  const ended = new Promise<void>((resolve) => host.once("close", () => resolve()));
  host.resume();
  direct!.destroy();
  await ended;
  expect(errors).toEqual([]);
});

test("a symmetric NAT on either side: no direct path within the timeout (the relay stays)", async () => {
  for (const [c, h] of [
    ["symmetric", "cone"],
    ["cone", "symmetric"],
  ] as const) {
    const { direct, hostStream, elapsed } = await punchBetween(c, h);
    expect(direct).toBeNull();
    expect(hostStream()).toBeUndefined();
    expect(elapsed).toBeLessThan(2500);
  }
});

test("Noise IK runs end to end over the direct path: the host knows the device, bytes cross encrypted", async () => {
  const { direct, hostGot } = await punchBetween("cone", "cone");
  const hostKeys = x25519Generate();
  const deviceKeys = x25519Generate();
  const prologue = noisePrologue("host-direct-0001");
  const raw = await hostGot;
  // What crosses the UDP path: never the plaintext.
  const wire: Buffer[] = [];
  raw.on("data", (c: Buffer) => wire.push(c));
  const responding = respond(raw, { prologue, s: hostKeys, timeoutMs: 3000, authorize: async (rs) => (rs.equals(deviceKeys.publicKey) ? "device-1" : undefined) });
  const secure = await initiate(direct!, { prologue, s: deviceKeys, rs: hostKeys.publicKey, timeoutMs: 3000 });
  const hostSide = await responding;
  expect(noiseDeviceOf(hostSide)).toBe("device-1");
  hostSide.pipe(hostSide);
  const message = Buffer.from("marker-over-the-direct-path ".repeat(2000));
  const echoed = readAll(secure, message.length);
  secure.write(message);
  expect((await echoed).equals(message)).toBe(true);
  expect(Buffer.concat(wire).includes(Buffer.from("marker-over-the-direct-path"))).toBe(false);
  secure.destroy();
  hostSide.destroy();
});

test("parseClientSignal and parseHostSignal drop non-routable and invalid IPv4 candidates", () => {
  const token = Buffer.alloc(8, 7).toString("base64url");
  const candidates = [
    { ip: "127.0.0.1", port: 20000 },
    { ip: "0.0.0.0", port: 20001 },
    { ip: "169.254.1.1", port: 20002 },
    { ip: "224.0.0.1", port: 20003 },
    { ip: "255.255.255.255", port: 20004 },
    { ip: "999.1.1.1", port: 20005 },
    { ip: "192.168.1.2", port: 20006 },
    { ip: "198.51.100.10", port: 20007 },
  ];
  const client = parseClientSignal({ v: 1, token, candidates });
  const host = parseHostSignal({ v: 1, candidates });
  expect(client?.candidates).toEqual([
    { ip: "192.168.1.2", port: 20006 },
    { ip: "198.51.100.10", port: 20007 },
  ]);
  expect(host?.candidates).toEqual([
    { ip: "192.168.1.2", port: 20006 },
    { ip: "198.51.100.10", port: 20007 },
  ]);
});
