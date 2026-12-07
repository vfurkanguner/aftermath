import { generateKeyPairSync } from "node:crypto";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, expect, test } from "vite-plus/test";
import { x25519Generate } from "./noise.js";
import { initiate, NOISE_MAX_DATA, NoiseRefused, noiseDeviceOf, noisePrologue, respond } from "./noise-duplex.js";
import { bindingPayload, noiseStaticOf, signBinding, verifyDeviceBinding, verifyHostBinding } from "./noise-keys.js";

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

const host = x25519Generate();
const client = x25519Generate();
const prologue = noisePrologue("hostid");

/** A TCP server that runs the responder on each connection and hands the result to `onSecure`. */
const listen = (opts: { authorize?: (rs: Buffer) => Promise<string | undefined>; onSecure: (d: Duplex) => void; onRaw?: (s: Socket) => void; rekey?: number }) =>
  new Promise<number>((resolve) => {
    const server = createServer((socket) => {
      opts.onRaw?.(socket);
      respond(socket, {
        prologue,
        s: host,
        timeoutMs: 2000,
        authorize: opts.authorize ?? (async (rs) => (rs.equals(client.publicKey) ? "dev1" : undefined)),
        ...(opts.rekey === undefined ? {} : { rekey: { afterMessages: opts.rekey, afterMs: 1e9, now: Date.now } }),
      }).then(opts.onSecure, () => undefined);
    });
    servers.push(server);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
  });

const dial = (port: number) =>
  new Promise<Socket>((resolve, reject) => {
    const s = connect({ port, host: "127.0.0.1" }, () => resolve(s));
    s.once("error", reject);
  });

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

test("echo over Noise: the host sees the device id, large writes split and arrive whole", async () => {
  let seen: string | undefined;
  const port = await listen({
    onSecure: (d) => {
      seen = noiseDeviceOf(d);
      d.pipe(d);
    },
  });
  const secure = await initiate(await dial(port), { prologue, s: client, rs: host.publicKey, timeoutMs: 2000 });
  const big = Buffer.alloc(NOISE_MAX_DATA * 3 + 17, 7);
  big.write("marker-in-plaintext", 1000);
  const back = readAll(secure, big.length);
  secure.write(big);
  expect((await back).equals(big)).toBe(true);
  expect(seen).toBe("dev1");
  secure.destroy();
});

test("the wire carries no plaintext", async () => {
  const wire: Buffer[] = [];
  const port = await listen({ onRaw: (s) => s.on("data", (c: Buffer) => wire.push(c)), onSecure: (d) => d.pipe(d) });
  const secure = await initiate(await dial(port), { prologue, s: client, rs: host.publicKey, timeoutMs: 2000 });
  const back = readAll(secure, 25);
  secure.write("GET /rpc x-aftermath-sig\n");
  await back;
  const all = Buffer.concat(wire);
  expect(all[0]).toBe(0);
  expect(all[1]).toBe(96);
  expect(all.includes("aftermath")).toBe(false);
  expect(all.includes("GET")).toBe(false);
  secure.destroy();
});

test("an unknown static is dropped: the initiator gets NoiseRefused and nothing else", async () => {
  const port = await listen({ authorize: async () => undefined, onSecure: () => undefined });
  await expect(initiate(await dial(port), { prologue, s: x25519Generate(), rs: host.publicKey, timeoutMs: 2000 })).rejects.toBeInstanceOf(NoiseRefused);
});

test("a client holding the wrong host static is refused", async () => {
  const port = await listen({ onSecure: () => undefined });
  await expect(initiate(await dial(port), { prologue, s: client, rs: x25519Generate().publicKey, timeoutMs: 2000 })).rejects.toBeInstanceOf(NoiseRefused);
});

test("rekeying every few messages keeps both directions in step", async () => {
  const port = await listen({ rekey: 3, onSecure: (d) => d.pipe(d) });
  const secure = await initiate(await dial(port), { prologue, s: client, rs: host.publicKey, timeoutMs: 2000, rekey: { afterMessages: 2, afterMs: 1e9, now: Date.now } });
  const total = 40 * 5;
  const back = readAll(secure, total);
  for (let i = 0; i < 40; i++) secure.write(`m${String(i).padStart(3, "0")}|`);
  const text = (await back).toString();
  expect(text).toBe(Array.from({ length: 40 }, (_, i) => `m${String(i).padStart(3, "0")}|`).join(""));
  secure.destroy();
});

test("a flipped byte on the wire ends the connection", async () => {
  let hostSide: Duplex | undefined;
  const port = await listen({ onSecure: (d) => (hostSide = d) });
  const raw = await dial(port);
  const secure = await initiate(raw, { prologue, s: client, rs: host.publicKey, timeoutMs: 2000 });
  await new Promise((r) => setTimeout(r, 20));
  const closed = new Promise<void>((r) => hostSide?.once("close", () => r()));
  // A forged transport frame: right length, garbage ciphertext.
  raw.write(Buffer.concat([Buffer.from([0, 20]), Buffer.alloc(20, 9)]));
  await closed;
  secure.destroy();
});

test("HTTP runs unchanged over the Noise duplex", async () => {
  const http = createHttpServer((req, res) => res.end(`hello ${req.url}`));
  const port = await listen({ onSecure: (d) => http.emit("connection", d) });
  const secure = await initiate(await dial(port), { prologue, s: client, rs: host.publicKey, timeoutMs: 2000 });
  const body = await new Promise<string>((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/x", createConnection: (() => secure) as never }, (res) => {
      let t = "";
      res.on("data", (c: Buffer) => (t += c.toString()));
      res.on("end", () => resolve(t));
    });
    req.once("error", reject);
    req.end();
  });
  expect(body).toBe("hello /x");
  secure.destroy();
});

test("statics derive from the Ed25519 key, stably, and bindings verify only for their id and key", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const a = noiseStaticOf(privateKey);
  expect(noiseStaticOf(privateKey).publicKey.equals(a.publicKey)).toBe(true);
  expect(noiseStaticOf(generateKeyPairSync("ed25519").privateKey).publicKey.equals(a.publicKey)).toBe(false);
  const b = signBinding(privateKey, "host1", a.publicKey);
  expect(verifyHostBinding(publicKey, "host1", b)?.equals(a.publicKey)).toBe(true);
  expect(verifyHostBinding(publicKey, "host2", b)).toBeUndefined();
  expect(verifyHostBinding(generateKeyPairSync("ed25519").publicKey, "host1", b)).toBeUndefined();
  const devicePub = (publicKey.export({ format: "jwk" }) as { x: string }).x;
  expect(verifyDeviceBinding("ed25519", devicePub, "host1", b)?.equals(a.publicKey)).toBe(true);
  expect(verifyDeviceBinding("ed25519", devicePub, "host1", { pub: "short", sig: b.sig })).toBeUndefined();
  expect(bindingPayload("d", "p").toString()).toBe("aftermath-noise-key-v1\nd\np");
});
