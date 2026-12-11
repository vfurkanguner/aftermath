import { spawnSync } from "node:child_process";
import { createECDH, createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PHONE_PAIR_URL_PREFIX, type RemoteHostState } from "@aftermath/contracts";
import { Effect, Layer, Option, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { AuthService, type AuthServiceShape } from "../auth/auth-service.js";
import { makeSealer } from "../auth/sealed.js";
import { dbLayer } from "../db/client.js";
import { RemoteService, type RemoteServiceConfig, type RemoteServiceShape, remoteServiceLayer } from "./remote-service.js";
import { derivePushKey, qrMac, sasV2 } from "./sas.js";
import { canonicalRequest } from "./signing.js";
import { makeTailscale } from "./tailscale.js";

/**
 * iPhone spec §5.2, the host side end to end without Electron: a phone (played here by Node's
 * P-256) scans the "Pair a phone" link, pairs over `/pair` v2, and then signs requests with its
 * P-256 key. The real remote service listens on loopback as its tailnet (no Bonjour advert).
 */

const LOOPBACK = "127.0.0.1";
const WAIT_MS = 5_000;
const B64URL = "base64url";
const SH_WORKS = spawnSync("/bin/sh", ["-c", "true"]).status === 0;
const OWNER = { userId: "u1", name: "Owner Name", email: "owner@example.com", accountSub: "sub-owner" };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const owner = {
  signedIn: Effect.succeed(true),
  onSignOut: Stream.never,
  state: Stream.never,
  owner: Effect.succeed(Option.some(OWNER)),
  account: Effect.succeed(undefined),
  // No auth Worker here: nobody is account-verified (a phone pairing by QR never is anyway).
  accountVerification: Effect.succeed({ discoveryUrl: undefined }),
} as unknown as AuthServiceShape;

const sealer = makeSealer(randomBytes(32));

const withHost = (
  body: (remote: RemoteServiceShape) => Effect.Effect<void, unknown, SqlClient.SqlClient>,
  extra: Partial<Pick<RemoteServiceConfig, "rpcOnce" | "heard">> = {},
): Promise<void> => {
  const dir = tempDir("phone-pair-");
  const iface = join(dir, "iface");
  writeFileSync(iface, LOOPBACK);
  const cli = join(dir, "tailscale");
  writeFileSync(cli, "#!/bin/sh\nexit 1\n");
  chmodSync(cli, 0o755);
  const dataDir = tempDir("phone-pair-data-");
  const layer = remoteServiceLayer({
    sealer,
    bindHost: LOOPBACK,
    bonjourType: `_aftermath-unit-${randomBytes(3).toString("hex")}._tcp`,
    dataDir,
    lanTap: undefined,
    tailscale: makeTailscale({ e2e: true, testIface: iface, testCli: cli }),
    tailnetPollMs: 100,
    ...extra,
  }).pipe(Layer.provideMerge(dbLayer(dataDir)), Layer.provide(Layer.succeed(AuthService, owner)));
  return Effect.runPromise(
    Effect.gen(function* () {
      const remote = yield* RemoteService;
      // Tailscale only: no Bonjour advert (no `dns-sd` here); the same-user check off (no CLI).
      yield* remote.setReach("tailscale-only", false);
      yield* remote.setOn(true);
      yield* body(remote);
    }).pipe(Effect.provide(layer), Effect.scoped, Effect.orDie),
  );
};

const stateWhen = (remote: RemoteServiceShape, until: (s: RemoteHostState) => boolean) =>
  remote.watch.pipe(Stream.filter(until), Stream.runHead, Effect.map(Option.getOrThrow), Effect.timeout(WAIT_MS));

/** A phone: its Secure Enclave key (here a software P-256 key) and a push key-agreement key. */
const makePhone = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const devicePub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, B64URL), Buffer.from(jwk.y, B64URL)]).toString(B64URL);
  const kex = createECDH("prime256v1");
  kex.generateKeys();
  return { privateKey, devicePub, kex, pushKexPub: kex.getPublicKey().toString(B64URL) };
};

/** A JSON message socket: `next()` is the next message. */
const openSocket = (url: string) =>
  Effect.promise(
    () =>
      new Promise<{ send: (m: unknown) => void; next: () => Promise<Record<string, unknown>>; close: () => void }>((resolve, reject) => {
        const ws = new WebSocket(url);
        const queue: Record<string, unknown>[] = [];
        const waiters: ((m: Record<string, unknown>) => void)[] = [];
        ws.onmessage = (e) => {
          const m = JSON.parse(String(e.data)) as Record<string, unknown>;
          const w = waiters.shift();
          if (w !== undefined) w(m);
          else queue.push(m);
        };
        ws.onerror = () => reject(new Error("socket error"));
        ws.onopen = () =>
          resolve({
            send: (m) => ws.send(JSON.stringify(m)),
            next: () => new Promise((r) => (queue.length > 0 ? r(queue.shift()!) : waiters.push(r))),
            close: () => ws.close(),
          });
      }),
  );

const signedGet = (port: number, hostId: string, deviceId: string, key: KeyObject, opts: { tamper?: boolean } = {}) =>
  Effect.promise(
    () =>
      new Promise<number>((resolve) => {
        const path = "/no-such-route";
        const ts = String(Date.now());
        const nonce = randomBytes(16).toString(B64URL);
        const sig = sign("sha256", canonicalRequest({ hostId, method: "GET", pathAndQuery: path, ts, nonce }), { key, dsaEncoding: "ieee-p1363" });
        if (opts.tamper === true) sig[5] = sig[5]! ^ 1;
        const headers = { "aftermath-device": deviceId, "aftermath-ts": ts, "aftermath-nonce": nonce, "aftermath-sig": sig.toString(B64URL), connection: "close" };
        const req = request({ host: LOOPBACK, port, path, agent: false, headers }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        });
        req.on("error", () => resolve(0));
        req.end();
      }),
  );

/** `POST /rpc-once`: signed by `key` unless `unsigned`; `digest` overrides the body's `?b=` (iPhone M4). */
const postRpcOnce = (
  port: number,
  hostId: string,
  deviceId: string,
  key: KeyObject,
  body: string,
  opts: { unsigned?: boolean; digest?: string } = {},
) =>
  Effect.promise(
    () =>
      new Promise<{ status: number; text: string }>((resolve) => {
        const digest = opts.digest ?? createHash("sha256").update(body).digest(B64URL);
        const path = `/rpc-once?b=${digest}`;
        const ts = String(Date.now());
        const nonce = randomBytes(16).toString(B64URL);
        const sig = sign("sha256", canonicalRequest({ hostId, method: "POST", pathAndQuery: path, ts, nonce }), { key, dsaEncoding: "ieee-p1363" });
        const signed = opts.unsigned === true ? {} : { "aftermath-device": deviceId, "aftermath-ts": ts, "aftermath-nonce": nonce, "aftermath-sig": sig.toString(B64URL) };
        const req = request({ host: LOOPBACK, port, path, method: "POST", agent: false, headers: { ...signed, "content-type": "application/json", connection: "close" } }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        });
        req.on("error", () => resolve({ status: 0, text: "" }));
        req.end(body);
      }),
  );

/** Pairs a phone as the owner's and returns what signing needs. */
const pairOwnerPhone = (remote: RemoteServiceShape) =>
  Effect.gen(function* () {
    const phone = makePhone();
    const { socket, pending, hostId, port } = yield* pairPhone(remote, phone, {});
    socket.send({ confirm: "match" });
    yield* stateWhen(remote, (s) => s.pairing?.pending?.clientConfirmed === true);
    yield* remote.decidePairing(pending.requestId, "approve", [], undefined);
    const paired = yield* Effect.promise(() => socket.next());
    socket.close();
    return { phone, hostId, port, deviceId: paired.deviceId as string };
  });

/** Runs a v2 pairing up to the shown code; `mac` overrides the phone's `qrMac`. */
const pairPhone = (remote: RemoteServiceShape, phone: ReturnType<typeof makePhone>, opts: { mac?: (token: string, hostId: string) => string | undefined }) =>
  Effect.gen(function* () {
    yield* remote.openPairing(true);
    const open = yield* stateWhen(remote, (s) => s.pairing?.phoneUrl !== undefined);
    const url = new URL(open.pairing!.phoneUrl!);
    expect(`${url.protocol}//${url.host}`).toBe(PHONE_PAIR_URL_PREFIX);
    const q = url.searchParams;
    expect(q.get("v")).toBe("2");
    expect(q.get("h")).toBe(open.hostId);
    expect(q.get("k")).toBe(open.hostPub);
    expect(q.get("a")).toBe(`${LOOPBACK}:${open.port}`);
    const token = q.get("t")!;
    const hostId = q.get("h")!;
    const socket = yield* openSocket(`ws://${q.get("a")}/pair`);
    const clientNonce = randomBytes(32).toString(B64URL);
    const mac = opts.mac === undefined ? qrMac(token, { hostId, alg: "p256", devicePub: phone.devicePub, pushKexPub: phone.pushKexPub }) : opts.mac(token, hostId);
    socket.send({
      v: 2,
      deviceName: "Test iPhone",
      appVersion: "1.0",
      deviceKind: "phone",
      devicePubAlg: "p256",
      devicePub: phone.devicePub,
      pushKexPub: phone.pushKexPub,
      commit: createHash("sha256").update(clientNonce, "utf8").digest().toString(B64URL),
      ...(mac === undefined ? {} : { qrMac: mac }),
    });
    const step2 = yield* Effect.promise(() => socket.next());
    expect(step2).toMatchObject({ hostId, hostPub: q.get("k") });
    expect(typeof step2.hostPushKexPub).toBe("string");
    socket.send({ clientNonce });
    const shown = yield* stateWhen(remote, (s) => s.pairing?.pending != null);
    const code = sasV2({
      alg: "p256",
      hostPub: q.get("k")!,
      devicePub: phone.devicePub,
      pushKexPub: phone.pushKexPub,
      hostPushKexPub: step2.hostPushKexPub as string,
      hostNonce: step2.hostNonce as string,
      clientNonce,
    });
    return { socket, pending: shown.pairing!.pending!, code, hostId, port: open.port!, step2, clientNonce };
  });

test.skipIf(!SH_WORKS)("a phone that scanned the QR pairs as the owner's, signs with P-256, and both sides hold the same push key", () =>
  withHost((remote) =>
    Effect.gen(function* () {
      const phone = makePhone();
      const { socket, pending, code, hostId, port, step2, clientNonce } = yield* pairPhone(remote, phone, {});
      expect(pending).toMatchObject({ kind: "owner", verification: "qr", deviceKind: "phone", deviceName: "Test iPhone", account: { name: OWNER.name }, code });
      socket.send({ confirm: "match" });
      yield* stateWhen(remote, (s) => s.pairing?.pending?.clientConfirmed === true);
      yield* remote.decidePairing(pending.requestId, "approve", [], undefined);
      const paired = yield* Effect.promise(() => socket.next());
      expect(paired).toMatchObject({ paired: true, pairedAs: "owner" });
      const deviceId = paired.deviceId as string;

      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ keyAlg: string; kind: string; accountKind: string; googleSub: string | null }>`
        SELECT d.key_alg AS keyAlg, d.device_kind AS kind, a.kind AS accountKind, a.google_sub AS googleSub
        FROM paired_devices d JOIN remote_accounts a ON a.id = d.account_id WHERE d.id = ${deviceId}`;
      expect(rows).toEqual([{ keyAlg: "p256", kind: "phone", accountKind: "owner", googleSub: OWNER.accountSub }]);

      // The push key: the host's (sealed) equals the phone's own derivation.
      const sealed = yield* sql<{ key: string }>`SELECT key_sealed AS key FROM device_push_keys WHERE device_id = ${deviceId}`;
      const hostKey = Buffer.from(sealer.open(sealed[0]!.key));
      const phoneKey = derivePushKey({ ownPrivate: phone.kex, peerPub: step2.hostPushKexPub as string, hostNonce: step2.hostNonce as string, clientNonce, hostId, deviceId });
      expect(hostKey.length).toBe(32);
      expect(hostKey.equals(phoneKey)).toBe(true);

      // Signed with the phone's P-256 key: past the guard (an unknown route, not a 401); tampered: 401.
      expect(yield* signedGet(port, hostId, deviceId, phone.privateKey)).toBe(404);
      expect(yield* signedGet(port, hostId, deviceId, phone.privateKey, { tamper: true })).toBe(401);
      // Another key cannot sign for it.
      expect(yield* signedGet(port, hostId, deviceId, makePhone().privateKey)).toBe(401);
      socket.close();
    }),
  ), 20_000);

test.skipIf(!SH_WORKS)("without a matching QR MAC, a phone is another person's device (unverified), never the owner's", () =>
  withHost((remote) =>
    Effect.gen(function* () {
      const wrong = yield* pairPhone(remote, makePhone(), { mac: () => randomBytes(32).toString(B64URL) });
      expect(wrong.pending).toMatchObject({ kind: "person", verification: "none", deviceKind: "phone", code: wrong.code });
      wrong.socket.send({ reject: "mismatch" });
      const refused = yield* Effect.promise(() => wrong.socket.next());
      expect(refused).toEqual({ refused: "mismatch" });
      wrong.socket.close();

      // No MAC at all (a phone that did not scan): the same.
      const none = yield* pairPhone(remote, makePhone(), { mac: () => undefined });
      expect(none.pending).toMatchObject({ kind: "person", verification: "none" });
      none.socket.close();
    }),
  ), 20_000);

test.skipIf(!SH_WORKS)("a plain pairing window carries no phone link", () =>
  withHost((remote) =>
    Effect.gen(function* () {
      yield* remote.openPairing();
      const open = yield* stateWhen(remote, (s) => s.pairing !== null);
      expect(open.pairing!.phoneUrl).toBeUndefined();
    }),
  ), 20_000);

test.skipIf(!SH_WORKS)("POST /rpc-once: signed, body bound by its digest, bounded, JSON, then handed to the handler as the caller", () => {
  const calls: Array<{ deviceId: string; body: unknown }> = [];
  const heard: string[] = [];
  return withHost(
    (remote) =>
      Effect.gen(function* () {
        const { phone, hostId, port, deviceId } = yield* pairOwnerPhone(remote);
        const ok = JSON.stringify({ tag: "RespondToApproval", payload: { threadId: "t1", requestId: "r1", decision: "deny" } });
        // Unsigned, or signed by another key: the guard's bare 401, the handler never runs.
        expect((yield* postRpcOnce(port, hostId, deviceId, phone.privateKey, ok, { unsigned: true })).status).toBe(401);
        expect((yield* postRpcOnce(port, hostId, deviceId, makePhone().privateKey, ok)).status).toBe(401);
        // A Deny rewritten into an Approve on the way: its digest no longer matches the signed query.
        const approve = ok.replace("deny", "approve");
        const denyDigest = createHash("sha256").update(ok).digest(B64URL);
        expect((yield* postRpcOnce(port, hostId, deviceId, phone.privateKey, approve, { digest: denyDigest })).status).toBe(400);
        // Over 16 KB: the read stops and the connection is cut (no answer); not JSON: 400.
        expect([0, 400]).toContain((yield* postRpcOnce(port, hostId, deviceId, phone.privateKey, JSON.stringify({ pad: "x".repeat(17 * 1024) }))).status);
        expect((yield* postRpcOnce(port, hostId, deviceId, phone.privateKey, "{not json")).status).toBe(400);
        expect(calls).toEqual([]);
        // The real thing: the handler's answer, as the signed device.
        const answer = yield* postRpcOnce(port, hostId, deviceId, phone.privateKey, ok);
        expect(answer).toEqual({ status: 200, text: JSON.stringify({ ok: true }) });
        expect(calls).toEqual([{ deviceId, body: JSON.parse(ok) }]);
        // Each signed request is the device being heard from (the watchers' liveness clock).
        expect(heard).toContain(deviceId);
      }),
    {
      rpcOnce: (caller, body) => Effect.sync(() => (calls.push({ deviceId: caller.deviceId, body }), { status: 200, body: { ok: true } })),
      heard: (id) => void heard.push(id),
    },
  );
}, 30_000);

test.skipIf(!SH_WORKS)("without a handler, /rpc-once is not served", () =>
  withHost((remote) =>
    Effect.gen(function* () {
      const { phone, hostId, port, deviceId } = yield* pairOwnerPhone(remote);
      const ok = JSON.stringify({ tag: "RespondToApproval", payload: { threadId: "t1", requestId: "r1", decision: "deny" } });
      expect((yield* postRpcOnce(port, hostId, deviceId, phone.privateKey, ok)).status).toBe(404);
    }),
  ), 20_000);
