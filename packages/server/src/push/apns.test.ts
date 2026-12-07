import { generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APNS_JWT_TTL_MS, APNS_PAYLOAD_MAX, PUSH_CATEGORY, PushPlaintext } from "@aftermath/contracts";
import { Schema } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import { buildApnsRequest, captureDirOf, captureTransport, makeProviderToken, makeTokenCache, parseP8, type PushMessage } from "./apns.js";
import { openPushEnvelope } from "./envelope.js";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const P8 = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const KEY = { keyId: "ABCDE12345", teamId: "TEAM123456", p8: P8 };
const TOKEN = "a".repeat(64);
const DEVICE = "dev-1";
const pushKey = randomBytes(32);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const approval: PushMessage = {
  kind: "approval",
  hostId: "host-1",
  hostName: "Mac Studio",
  projectName: "aftermath",
  threadId: "thread-1",
  threadTitle: "Fix login",
  requestId: "req-1",
  title: "aftermath · Fix login",
  body: "Needs approval: Bash `npm test`",
  ts: 1,
};
const target = { deviceId: DEVICE, token: TOKEN, env: "sandbox" as const, key: pushKey };

test("the provider token is an ES256 JWT over the .p8 key, verified by its public key", () => {
  const token = makeProviderToken(KEY, 1_700_000_000_000);
  const [h, c, s] = token.split(".") as [string, string, string];
  expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "ES256", kid: KEY.keyId });
  expect(JSON.parse(Buffer.from(c, "base64url").toString())).toEqual({ iss: KEY.teamId, iat: 1_700_000_000 });
  expect(Buffer.from(s, "base64url").length).toBe(64);
  expect(verify("sha256", Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url"))).toBe(true);
});

test("the token is cached ~40 min, then made again", () => {
  let now = 1_000_000;
  const cache = makeTokenCache(() => now);
  const first = cache.get(KEY);
  now += APNS_JWT_TTL_MS - 1;
  expect(cache.get(KEY)).toBe(first);
  now += 2_000;
  expect(cache.get(KEY)).not.toBe(first);
});

test("a .p8 that is not a P-256 private key is refused", () => {
  expect(() => parseP8("nope")).toThrow();
  const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  expect(() => parseP8(rsa)).toThrow();
  expect(() => parseP8(P8)).not.toThrow();
});

test("Apple sees a placeholder; the text is sealed for the device only", () => {
  const request = buildApnsRequest(target, approval, "co.getaftermath.ios");
  const body = JSON.parse(request.body) as { aps: Record<string, unknown>; e: string };
  expect(body.aps.alert).toEqual({ title: "Aftermath", body: "New activity" });
  expect(body.aps["mutable-content"]).toBe(1);
  expect(body.aps.category).toBe(PUSH_CATEGORY.approval);
  expect(body.aps["interruption-level"]).toBe("time-sensitive");
  expect(String(body.aps["thread-id"])).toHaveLength(16);
  expect(request.body).not.toContain("Fix login");
  expect(request.body).not.toContain("npm test");
  expect(request.body).not.toContain("thread-1");
  const plain = Schema.decodeUnknownSync(PushPlaintext)(JSON.parse(openPushEnvelope(pushKey, DEVICE, body.e)));
  expect(plain).toMatchObject({ v: 1, kind: "approval", title: "aftermath · Fix login", requestId: "req-1", threadId: "thread-1" });
  expect(() => openPushEnvelope(pushKey, "another-device", body.e)).toThrow();
  expect(request.headers).toMatchObject({ "apns-topic": "co.getaftermath.ios", "apns-push-type": "alert", "apns-priority": "10" });
});

test("a resolved approval shares its request's collapse id and says Answered", () => {
  const asked = buildApnsRequest(target, approval, "t");
  const answered = buildApnsRequest(target, { ...approval, kind: "approval-resolved", body: "Answered" }, "t");
  expect(answered.headers["apns-collapse-id"]).toBe(asked.headers["apns-collapse-id"]);
  expect(String(asked.headers["apns-collapse-id"])).toHaveLength(32);
  expect((JSON.parse(answered.body) as { aps: { alert: unknown; category: string } }).aps).toMatchObject({ alert: { body: "Answered" }, category: PUSH_CATEGORY.turn });
  // Another device's collapse id differs (it is per device).
  expect(buildApnsRequest({ ...target, deviceId: "dev-2" }, approval, "t").headers["apns-collapse-id"]).not.toBe(asked.headers["apns-collapse-id"]);
});

test("the payload stays under 4 KB however long the text", () => {
  const request = buildApnsRequest(target, { ...approval, kind: "turn-finished", body: "é".repeat(20_000), title: "t".repeat(5_000) }, "t");
  expect(Buffer.byteLength(request.body)).toBeLessThanOrEqual(APNS_PAYLOAD_MAX);
});

test("capture mode writes the request (signature hidden) and answers 410 for a gone token", async () => {
  const dir = mkdtempSync(join(tmpdir(), "apns-capture-"));
  dirs.push(dir);
  expect(captureDirOf(`capture:${dir}`)).toBe(dir);
  expect(captureDirOf("send")).toBeUndefined();
  const transport = captureTransport(dir, () => ["b".repeat(64)]);
  const provider = makeProviderToken(KEY, Date.now());
  expect(await transport.send(buildApnsRequest(target, approval, "t"), provider)).toEqual({ status: 200 });
  expect((await transport.send(buildApnsRequest({ ...target, token: "b".repeat(64) }, approval, "t"), provider)).status).toBe(410);
  const files = readdirSync(dir).sort();
  expect(files).toHaveLength(2);
  const captured = JSON.parse(readFileSync(join(dir, files[0]!), "utf8")) as { env: string; path: string; headers: Record<string, string>; body: unknown };
  expect(captured.env).toBe("sandbox");
  expect(captured.path).toBe(`/3/device/${TOKEN}`);
  expect(captured.headers.authorization).toMatch(/^bearer [^.]+\.[^.]+\.<signature>$/);
  expect(JSON.stringify(captured.body)).not.toContain("Fix login");
});
