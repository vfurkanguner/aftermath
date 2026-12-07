import { createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, sign, verify } from "node:crypto";
import { request } from "node:http";
import { DatabaseSync } from "node:sqlite";

/*
 * Phase 14 harness: a paired client's half of the LAN wire (remote-access spec, "Signed
 * connections"), written from the spec, not from the server's code, so a drift on either side
 * fails a test. Values are the spec's exact strings.
 *
 * - Host proof: `GET /hello?c=<clientChallenge>` → `{ hostId, sig }`, `sig` over
 *   `"aftermath-host-v1" ‖ hostId ‖ c`.
 * - Request signature: `Aftermath-Device`, `Aftermath-Ts` (unix ms), `Aftermath-Nonce` (128 random
 *   bits), `Aftermath-Sig` over `"aftermath-req-v1" ‖ hostId ‖ method ‖ path+query ‖ ts ‖ nonce`.
 * `‖` is a `\n` join; binary values travel base64url; keys are Ed25519.
 */

export const HOST_PROOF_CONTEXT = "aftermath-host-v1";
export const REQUEST_CONTEXT = "aftermath-req-v1";
export const HEADER_DEVICE = "Aftermath-Device";
export const HEADER_TS = "Aftermath-Ts";
export const HEADER_NONCE = "Aftermath-Nonce";
export const HEADER_SIG = "Aftermath-Sig";
export const HELLO_PATH = "/hello";
export const NONCE_BYTES = 16;
const FIELD_SEP = "\n";
const B64 = "base64url";
const HTTP_TIMEOUT_MS = 10_000;
const SEED_BUSY_TIMEOUT_MS = 5_000;

export const canonicalRequest = (f: { hostId: string; method: string; pathAndQuery: string; ts: string; nonce: string }): Buffer =>
  Buffer.from([REQUEST_CONTEXT, f.hostId, f.method, f.pathAndQuery, f.ts, f.nonce].join(FIELD_SEP), "utf8");

export const hostProofPayload = (hostId: string, challenge: string): Buffer =>
  Buffer.from([HOST_PROOF_CONTEXT, hostId, challenge].join(FIELD_SEP), "utf8");

/** A made-up device: an Ed25519 key pair and an id the host has never seen. */
export function makeDevice(): { deviceId: string; deviceKey: KeyObject; devicePub: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  return { deviceId: `dev-${randomBytes(8).toString("hex")}`, deviceKey: privateKey, devicePub: jwk.x };
}

/** The four headers of a signed request; `ts` and `nonce` default to now and fresh random bits. */
export function signedHeaders(o: {
  deviceKey: KeyObject;
  deviceId: string;
  hostId: string;
  method: string;
  path: string;
  ts?: number;
  nonce?: string;
}): Record<string, string> {
  const ts = String(o.ts ?? Date.now());
  const nonce = o.nonce ?? randomBytes(NONCE_BYTES).toString(B64);
  const payload = canonicalRequest({ hostId: o.hostId, method: o.method, pathAndQuery: o.path, ts, nonce });
  // A phone's P-256 key (iPhone spec §4): SHA-256, raw r‖s; a Mac's Ed25519 key signs the bytes as they are.
  const sig = o.deviceKey.asymmetricKeyType === "ec" ? sign("sha256", payload, { key: o.deviceKey, dsaEncoding: "ieee-p1363" }) : sign(null, payload, o.deviceKey);
  return { [HEADER_DEVICE]: o.deviceId, [HEADER_TS]: ts, [HEADER_NONCE]: nonce, [HEADER_SIG]: sig.toString(B64) };
}

/** The host's public key as `WatchRemoteHost` shows it (raw Ed25519, base64url). */
export const hostKeyOf = (hostPub: string): KeyObject =>
  createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: hostPub }, format: "jwk" });

/** Does `sig` (base64url) prove `hostId`'s key signed challenge `c`? */
export const hostProofVerifies = (hostPub: string, hostId: string, c: string, sig: string): boolean =>
  verify(null, hostProofPayload(hostId, c), hostKeyOf(hostPub), Buffer.from(sig, B64));

export type RawAnswer = { status: number; headers: Record<string, string | string[] | undefined>; body: Buffer };

/** One plain HTTP request to the LAN port on loopback (the test bind), no agent, connection closed after. */
export function lanRequest(port: number, path: string, opts: { method?: string; headers?: Record<string, string> } = {}): Promise<RawAnswer> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path, method: opts.method ?? "GET", headers: { connection: "close", ...(opts.headers ?? {}) }, agent: false, timeout: HTTP_TIMEOUT_MS },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`${path}: no answer within ${HTTP_TIMEOUT_MS} ms`)));
    req.on("error", reject);
    req.end();
  });
}

/**
 * A WebSocket upgrade to `path`, answered by its status line: 101 when the host upgraded, else the
 * refusal's status, headers and body (the socket is closed either way).
 */
export function lanUpgrade(port: number, path: string, headers: Record<string, string> = {}): Promise<RawAnswer> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      path,
      agent: false,
      timeout: HTTP_TIMEOUT_MS,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"),
        ...headers,
      },
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.alloc(0) });
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("timeout", () => req.destroy(new Error(`${path}: no upgrade answer within ${HTTP_TIMEOUT_MS} ms`)));
    req.on("error", reject);
    req.end();
  });
}

/** `GET /hello?c=<challenge>`: the host proof, parsed when the answer is JSON. */
export async function hello(port: number, challenge: string): Promise<RawAnswer & { json: { hostId?: string; sig?: string } | null }> {
  const answer = await lanRequest(port, `${HELLO_PATH}?c=${encodeURIComponent(challenge)}`);
  let json: { hostId?: string; sig?: string } | null = null;
  try {
    json = JSON.parse(answer.body.toString("utf8")) as { hostId?: string; sig?: string };
  } catch {
    json = null;
  }
  return { ...answer, json };
}

/**
 * Until pairing exists (Task 5), a test pairs a made-up device by writing the host's rows itself:
 * one `remote_accounts` row and one `paired_devices` row with the device's public key, exactly what
 * an approval stores. Written beside the running app (SQLite WAL, a busy timeout).
 */
/**
 * Seeds a paired device as a pairing would. It is seeded (by default) as a `phone` with no Noise static (Noise spec
 * 2026-12-07, the iPhone transition rule): the one kind of device the host still takes signed
 * plaintext from, so this harness can keep speaking the spec's plaintext wire to test signatures,
 * grants and caps. Mac ⇄ Mac Noise (a Mac's plaintext refused) is `phase-14-noise.spec.ts`.
 */
export function seedPairedDevice(
  dbFile: string,
  device: { deviceId: string; devicePub: string },
  account: { name: string; kind: "owner" | "person" } = { name: "E2E Device Owner", kind: "owner" },
  deviceKind: "mac" | "phone" = "phone",
): { accountId: string } {
  const db = new DatabaseSync(dbFile);
  try {
    db.exec(`PRAGMA busy_timeout = ${SEED_BUSY_TIMEOUT_MS}`);
    const accountId = `acct-${randomBytes(8).toString("hex")}`;
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO remote_accounts (id, kind, name, verified, created_at) VALUES (?, ?, ?, 0, ?)`).run(accountId, account.kind, account.name, now);
    db.prepare(`INSERT INTO paired_devices (id, account_id, name, device_pub, paired_at, device_kind) VALUES (?, ?, ?, ?, ?, ?)`).run(
      device.deviceId,
      accountId,
      "E2E device",
      device.devicePub,
      now,
      deviceKind,
    );
    return { accountId };
  } finally {
    db.close();
  }
}
