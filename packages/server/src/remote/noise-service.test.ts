import { spawnSync } from "node:child_process";
import { generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { DB_FILE, HEADER_DEVICE, HEADER_NONCE, HEADER_SIG, HEADER_TS, NOISE_KEY_PATH, type RemoteHostState } from "@aftermath/contracts";
import { Effect, Layer, Option, Schema, Stream } from "effect";
import { Rpc, RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";
import WebSocket from "ws";
import { afterEach, expect, test } from "vite-plus/test";
import { AuthService, type AuthServiceShape } from "../auth/auth-service.js";
import { makeSealer } from "../auth/sealed.js";
import { dbLayer } from "../db/client.js";
import { LanTcpDialer } from "./dialer.js";
import { pinKeyOf } from "./host-proof.js";
import type { LanRpcRoute } from "./lan-listener.js";
import { LinkManager, linkManagerLayer } from "./link-manager.js";
import { initiate, NoiseRefused, noisePrologue } from "./noise-duplex.js";
import { noiseStaticOf, signBinding, verifyHostBinding } from "./noise-keys.js";
import { RemoteService, type RemoteServiceShape, remoteServiceLayer } from "./remote-service.js";
import { canonicalRequest } from "./signing.js";
import { makeTailscale } from "./tailscale.js";

/**
 * Noise spec, the host side end to end without Electron: the real remote service over a fresh
 * database (Tailscale-only on the fake tailnet, so nothing advertises), with the E2E tap on. A
 * client written here registers its static, then speaks Noise; the transport policy, revocation and
 * the sniffer's view are checked at the socket.
 */

const LOOPBACK = "127.0.0.1";
const OWNER = 7;
const WAIT_MS = 5_000;
const SH_WORKS = spawnSync("/bin/sh", ["-c", "true"]).status === 0;
const B64URL = "base64url";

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
  const dir = scratch("noise-tailnet-");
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

interface Host {
  readonly port: number;
  readonly hostId: string;
  readonly hostPub: string;
  readonly dataDir: string;
  readonly tap: string;
}

/** `rpc`: the LAN `/rpc` route (absent: not mounted, so a 404 means the guard let a request through). */
const withHost = (body: (host: Host) => Promise<void>, rpc?: LanRpcRoute): Promise<void> => {
  const tn = fakeTailnet();
  const dataDir = scratch("noise-data-");
  const tap = join(scratch("noise-tap-"), "lan.tap");
  const layer = remoteServiceLayer({
    sealer: makeSealer(randomBytes(32)),
    bindHost: LOOPBACK,
    bonjourType: `_aftermath-unit-${randomBytes(3).toString("hex")}._tcp`,
    dataDir,
    lanTap: tap,
    tailscale: makeTailscale({ e2e: true, testIface: tn.iface, testCli: tn.cli }),
    fixedReach: "tailscale-only",
    rpc,
    heard: () => undefined,
  }).pipe(Layer.provide(dbLayer(dataDir)), Layer.provide(Layer.succeed(AuthService, signedIn)));
  return Effect.runPromise(
    Effect.gen(function* () {
      const remote: RemoteServiceShape = yield* RemoteService;
      yield* remote.setOn(true);
      const on: RemoteHostState = yield* remote.watch.pipe(
        Stream.filter((s) => s.on && s.port !== null && s.hostId !== null && s.problem === null),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.timeout(WAIT_MS),
      );
      yield* Effect.promise(() => body({ port: on.port!, hostId: on.hostId!, hostPub: on.hostPub!, dataDir, tap }));
    }).pipe(Effect.provide(layer), Effect.scoped, Effect.orDie),
  );
};

interface Device {
  readonly deviceId: string;
  readonly key: KeyObject;
  readonly pub: string;
}
const newDevice = (): Device => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { deviceId: `dev-${randomBytes(6).toString("hex")}`, key: privateKey, pub: (publicKey.export({ format: "jwk" }) as { x: string }).x };
};

const db = (host: Host) => new DatabaseSync(join(host.dataDir, DB_FILE));
const seed = (host: Host, d: Device, kind: "mac" | "phone" = "mac") => {
  const h = db(host);
  try {
    const accountId = `acct-${randomBytes(6).toString("hex")}`;
    const now = new Date().toISOString();
    h.prepare(`INSERT INTO remote_accounts (id, kind, name, verified, created_at) VALUES (?, 'owner', 'Owner', 0, ?)`).run(accountId, now);
    h.prepare(`INSERT INTO paired_devices (id, account_id, name, device_pub, paired_at, device_kind) VALUES (?, ?, 'Unit', ?, ?, ?)`).run(d.deviceId, accountId, d.pub, now, kind);
  } finally {
    h.close();
  }
};
const revoke = (host: Host, d: Device) => {
  const h = db(host);
  try {
    h.prepare(`UPDATE paired_devices SET revoked_at = ? WHERE id = ?`).run(new Date().toISOString(), d.deviceId);
  } finally {
    h.close();
  }
};

const headersFor = (host: Host, d: Device, method: string, path: string) => {
  const ts = String(Date.now());
  const nonce = randomBytes(16).toString(B64URL);
  const sig = sign(null, canonicalRequest({ hostId: host.hostId, method, pathAndQuery: path, ts, nonce }), d.key).toString(B64URL);
  return { [HEADER_DEVICE]: d.deviceId, [HEADER_TS]: ts, [HEADER_NONCE]: nonce, [HEADER_SIG]: sig };
};

const tcp = (port: number) =>
  new Promise<Socket>((resolve, reject) => {
    const s = connect({ host: LOOPBACK, port }, () => resolve(s));
    s.once("error", reject);
  });

/** One request over `socket` (plaintext or Noise); the status and body. */
const over = (socket: Duplex, port: number, o: { method: string; path: string; headers: Record<string, string>; body?: string }) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request(
      {
        host: LOOPBACK,
        port,
        method: o.method,
        path: o.path,
        createConnection: (() => socket) as never,
        headers: { ...o.headers, connection: "close", ...(o.body === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(o.body)) }) },
      },
      (res) => {
        let body = "";
        res.on("data", (c: Buffer) => (body += c.toString()));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.once("error", reject);
    req.end(o.body);
  });

const register = async (host: Host, d: Device) => {
  const s = noiseStaticOf(d.key);
  const body = JSON.stringify(signBinding(d.key, d.deviceId, s.publicKey));
  const answer = await over(await tcp(host.port), host.port, { method: "POST", path: NOISE_KEY_PATH, headers: headersFor(host, d, "POST", NOISE_KEY_PATH), body });
  return { status: answer.status, hostStatic: answer.status === 200 ? verifyHostBinding(pinKeyOf(host.hostPub), host.hostId, JSON.parse(answer.body) as object) : undefined, s };
};

const noise = async (host: Host, d: Device, rs: Buffer) =>
  initiate(await tcp(host.port), { prologue: noisePrologue(host.hostId), s: noiseStaticOf(d.key), rs, timeoutMs: 2_000 });

/** `/rpc` is not mounted here: 404 means the guard let the request through; 401, refused. */
const rpcPath = "/rpc";

test.skipIf(!SH_WORKS)("a Mac registers its static in plaintext, then only Noise carries its signed requests", async () => {
  await withHost(async (host) => {
    const mac = newDevice();
    seed(host, mac);
    // Before registering: a Mac's signed request in plaintext is refused.
    expect((await over(await tcp(host.port), host.port, { method: "GET", path: rpcPath, headers: headersFor(host, mac, "GET", rpcPath) })).status).toBe(401);
    // An unregistered static is dropped at the handshake.
    const derived = noiseStaticOf(generateKeyPairSync("ed25519").privateKey);
    await expect(noise(host, mac, derived.publicKey)).rejects.toBeInstanceOf(NoiseRefused);

    const reg = await register(host, mac);
    expect(reg.status).toBe(200);
    const hostStatic = reg.hostStatic!;
    expect(hostStatic).toBeDefined();
    // Idempotent.
    expect((await register(host, mac)).status).toBe(200);

    const secure = await noise(host, mac, hostStatic);
    const marker = `marker-${randomBytes(4).toString("hex")}`;
    const path = `${rpcPath}?${marker}`;
    expect((await over(secure, host.port, { method: "GET", path, headers: headersFor(host, mac, "GET", path) })).status).toBe(404);
    // Still refused in plaintext after registering.
    expect((await over(await tcp(host.port), host.port, { method: "GET", path: rpcPath, headers: headersFor(host, mac, "GET", rpcPath) })).status).toBe(401);

    // The sniffer: the Noise connection's wire bytes start with message 1 and carry no plaintext;
    // the decrypted view (`.plain`) has the request.
    const wire = readFileSync(host.tap, "utf8");
    const conns = new Map<number, Buffer[]>();
    for (const line of wire.trim().split("\n")) {
      const l = JSON.parse(line) as { dir: string; conn: number; b64: string };
      if (l.dir === "in") conns.set(l.conn, [...(conns.get(l.conn) ?? []), Buffer.from(l.b64, "base64")]);
    }
    const noiseConns = [...conns.values()].map((parts) => Buffer.concat(parts)).filter((b) => b[0] === 0 && b[1] === 96);
    expect(noiseConns.length).toBeGreaterThan(0);
    expect(wire.includes(Buffer.from(marker).toString("base64").slice(0, 8))).toBe(false);
    for (const b of noiseConns) {
      expect(b.includes(marker)).toBe(false);
      expect(b.toString("latin1").toLowerCase().includes("aftermath-sig")).toBe(false);
    }
    expect(existsSync(`${host.tap}.plain`)).toBe(true);
    const plain = readFileSync(`${host.tap}.plain`, "utf8")
      .trim()
      .split("\n")
      .map((l) => Buffer.from((JSON.parse(l) as { b64: string }).b64, "base64").toString("latin1"))
      .join("");
    expect(plain.includes(marker)).toBe(true);
  });
});

test.skipIf(!SH_WORKS)("a Noise session carries only its own device's signatures; a revoked static is refused at the handshake", async () => {
  await withHost(async (host) => {
    const a = newDevice();
    const b = newDevice();
    seed(host, a);
    seed(host, b);
    const ra = await register(host, a);
    expect((await register(host, b)).status).toBe(200);
    const secure = await noise(host, a, ra.hostStatic!);
    expect((await over(secure, host.port, { method: "GET", path: rpcPath, headers: headersFor(host, b, "GET", rpcPath) })).status).toBe(401);
    // B cannot claim A's static.
    const claim = JSON.stringify({ pub: ra.s.publicKey.toString(B64URL), sig: signBinding(b.key, b.deviceId, ra.s.publicKey).sig });
    expect((await over(await tcp(host.port), host.port, { method: "POST", path: NOISE_KEY_PATH, headers: headersFor(host, b, "POST", NOISE_KEY_PATH), body: claim })).status).toBe(409);
    // A binding signed by another key, or for another id, is a bad request.
    const forged = JSON.stringify(signBinding(b.key, a.deviceId, noiseStaticOf(a.key).publicKey));
    expect((await over(await tcp(host.port), host.port, { method: "POST", path: NOISE_KEY_PATH, headers: headersFor(host, a, "POST", NOISE_KEY_PATH), body: forged })).status).toBe(400);

    revoke(host, a);
    await expect(noise(host, a, ra.hostStatic!)).rejects.toBeInstanceOf(NoiseRefused);
  });
});

test.skipIf(!SH_WORKS)("a phone with no registered static keeps plaintext (iPhone transition); once registered, it loses it", async () => {
  await withHost(async (host) => {
    const phone = newDevice();
    seed(host, phone, "phone");
    expect((await over(await tcp(host.port), host.port, { method: "GET", path: rpcPath, headers: headersFor(host, phone, "GET", rpcPath) })).status).toBe(404);
    expect((await register(host, phone)).status).toBe(200);
    expect((await over(await tcp(host.port), host.port, { method: "GET", path: rpcPath, headers: headersFor(host, phone, "GET", rpcPath) })).status).toBe(401);
  });
});

/** A client Mac's database holding a pairing with `host` (as the pairing writes it), and its link manager. */
const withClient = (host: Host, d: Device, body: (link: { verifiedSocket: () => Promise<{ socket: Duplex }>; signedHeaders: (m: string, p: string) => Record<string, string> }, clientDb: () => DatabaseSync) => Promise<void>) => {
  const dataDir = scratch("noise-client-");
  const sealer = makeSealer(randomBytes(32));
  const sealed = sealer.seal(d.key.export({ format: "der", type: "pkcs8" }));
  const layer = linkManagerLayer({ sealer, dialer: LanTcpDialer, appVersion: "unit", discover: async () => [] }).pipe(Layer.provideMerge(dbLayer(dataDir)));
  return Effect.runPromise(
    Effect.gen(function* () {
      const clientDb = () => new DatabaseSync(join(dataDir, DB_FILE));
      const h = clientDb();
      h.prepare(`INSERT INTO paired_hosts (host_id, name, host_pub, device_id, device_key_sealed, last_addresses, paired_as, paired_at) VALUES (?, 'Host', ?, ?, ?, ?, 'owner', ?)`).run(
        host.hostId,
        host.hostPub,
        d.deviceId,
        sealed,
        JSON.stringify([{ address: LOOPBACK, port: host.port, kind: "tailnet" }]),
        new Date().toISOString(),
      );
      h.close();
      const links = yield* LinkManager;
      const link = yield* links.link(host.hostId);
      yield* Effect.promise(() => body(link, clientDb));
    }).pipe(Effect.provide(layer), Effect.scoped, Effect.orDie),
  );
};

const signedGet = async (host: Host, link: { verifiedSocket: () => Promise<{ socket: Duplex }>; signedHeaders: (m: string, p: string) => Record<string, string> }) => {
  const { socket } = await link.verifiedSocket();
  return (await over(socket, host.port, { method: "GET", path: rpcPath, headers: link.signedHeaders("GET", rpcPath) })).status;
};

test.skipIf(!SH_WORKS)("the client link registers once, then every connection is Noise; a host that forgot the static gets it again", async () => {
  await withHost(async (host) => {
    const mac = newDevice();
    seed(host, mac);
    await withClient(host, mac, async (link, clientDb) => {
      // 404: through the guard, which refuses a Mac's plaintext; so this went over Noise.
      expect(await signedGet(host, link)).toBe(404);
      const stored = () => {
        const h = clientDb();
        try {
          return (h.prepare(`SELECT host_noise_pub AS p FROM paired_hosts`).get() as { p: string | null }).p;
        } finally {
          h.close();
        }
      };
      await new Promise((r) => setTimeout(r, 50));
      expect(stored()).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const registrations = () => readFileSync(host.tap, "utf8").split("\n").filter((l) => l.length > 0 && Buffer.from((JSON.parse(l) as { b64: string }).b64, "base64").toString("latin1").startsWith(`POST ${NOISE_KEY_PATH}`)).length;
      expect(registrations()).toBe(1);
      expect(await signedGet(host, link)).toBe(404);
      expect(registrations()).toBe(1);

      // The host forgets the static (a restored database): the handshake is refused, the link
      // registers again, then speaks Noise.
      const h = db(host);
      h.prepare(`UPDATE paired_devices SET noise_pub = NULL WHERE id = ?`).run(mac.deviceId);
      h.close();
      expect(await signedGet(host, link)).toBe(404);
      expect(registrations()).toBe(2);
    });
  });
});

/*
 * Main was red (phase 14, 2026-12-12): the e2e harness's `remoteSession` (e2e/helpers/remote-rpc.ts)
 * opened a plaintext signed `/rpc`, which the guard refuses for a Mac since Noise; every spec that
 * drives the host as a paired Mac failed with "/rpc upgrade refused: 401". The helper must go in as
 * the client link does (register, then Noise), and a revoked Mac must still get the bare 401.
 */
test.skipIf(!SH_WORKS)("the e2e harness's remoteSession reaches a Mac's /rpc over Noise; a revoked Mac is still refused", async () => {
  // The e2e helper itself (Playwright's TS, outside this package): loaded by path so the package's
  // tsc does not compile the harness; its own signature is restated here.
  type RemoteSessionFn = (o: { port: number; hostId: string; device: { deviceId: string; deviceKey: KeyObject } }) => Promise<unknown>;
  const helper = new URL("../../../../e2e/helpers/remote-rpc.ts", import.meta.url).href;
  type NoiseRequestFn = (o: { port: number; hostId: string; device: { deviceId: string; deviceKey: KeyObject } }, path: string, headers: Record<string, string>) => Promise<{ status: number; body: Buffer }>;
  const { remoteSession, noiseRequest } = (await import(/* @vite-ignore */ helper)) as { remoteSession: RemoteSessionFn; noiseRequest: NoiseRequestFn };
  await withHost(async (host) => {
    const mac = newDevice();
    seed(host, mac);
    const device = { deviceId: mac.deviceId, deviceKey: mac.key };
    const via = { port: host.port, hostId: host.hostId, device };
    // `/rpc` is not mounted here: a 404 is the guard letting the upgrade through, a 401 refusing it.
    await expect(remoteSession(via)).rejects.toThrow("/rpc upgrade refused: 404");
    // The specs' signed probes, as a Mac sends them: through, then the same headers again are a replay.
    const headers = headersFor(host, mac, "GET", rpcPath);
    expect((await noiseRequest(via, rpcPath, headers)).status).toBe(404);
    expect(await noiseRequest(via, rpcPath, headers)).toEqual({ status: 401, body: Buffer.alloc(0) });
    revoke(host, mac);
    await expect(remoteSession(via)).rejects.toThrow("/rpc upgrade refused: 401");
    expect((await noiseRequest(via, rpcPath, headersFor(host, mac, "GET", rpcPath))).status).toBe(401);
  });
});

/*
 * The link's control socket (`/rpc` as a WebSocket, then RPCs on it) over Noise, against the real
 * remote service with an RPC server mounted (the tests above leave `/rpc` unmounted, so only plain
 * HTTP over Noise was covered). Added while chasing phase 14's "Mac link stays connecting" (main is
 * red, 2026-12-12): the host's half of that path works for a Mac as for a phone, `heard` included.
 */
const EchoRpcs =RpcGroup.make(Rpc.make("Echo", { payload: { x: Schema.String }, success: Schema.String }));

const withEchoHost = (body: (host: Host) => Promise<void>): Promise<void> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const protocol = yield* RpcServer.makeProtocolWithHttpEffectWebsocket.pipe(Effect.provide(RpcSerialization.layerJson));
        yield* Layer.build(
          RpcServer.layer(EchoRpcs).pipe(
            Layer.provide(EchoRpcs.toLayer({ Echo: ({ x }) => Effect.succeed(x) })),
            Layer.provide(Layer.succeed(RpcServer.Protocol, protocol.protocol)),
          ),
        );
        yield* Effect.promise(() => withHost(body, protocol.httpEffect));
      }),
    ),
  );

/** One `Echo` over `/rpc` opened on `socket` as the control socket is; the Exit's tag or the failure. */
const echoOver = (socket: Duplex, host: Host, headers: Record<string, string>) =>
  new Promise<string>((resolve) => {
    const ws = new WebSocket(`ws://${LOOPBACK}:${host.port}${rpcPath}`, { createConnection: (() => socket) as never, headers, perMessageDeflate: false, handshakeTimeout: 3_000 });
    const timer = setTimeout(() => resolve("no answer"), 3_000);
    ws.once("open", () => ws.send(JSON.stringify({ _tag: "Request", id: "1", tag: "Echo", payload: { x: "hi" }, headers: [] })));
    ws.on("message", (data) => {
      const m = JSON.parse(data.toString()) as { _tag?: string; exit?: { _tag: string; value?: unknown } };
      for (const x of Array.isArray(m) ? m : [m]) {
        if (x._tag === "Exit") {
          clearTimeout(timer);
          ws.close();
          resolve(`${x.exit?._tag} ${JSON.stringify(x.exit?.value)}`);
        }
      }
    });
    ws.once("unexpected-response", (_q, res) => resolve(`status ${res.statusCode}`));
    ws.once("error", (e) => resolve(`error ${e.message}`));
  });

test.skipIf(!SH_WORKS)("an RPC round-trips on a Mac link's control socket over Noise, as on a phone's plaintext one", async () => {
  await withEchoHost(async (host) => {
    const phone = newDevice();
    seed(host, phone, "phone");
    expect(await echoOver(await tcp(host.port), host, headersFor(host, phone, "GET", rpcPath))).toBe('Success "hi"');
    const mac = newDevice();
    seed(host, mac);
    await withClient(host, mac, async (link) => {
      const { socket } = await link.verifiedSocket();
      expect(await echoOver(socket, host, link.signedHeaders("GET", rpcPath))).toBe('Success "hi"');
    });
  });
});
