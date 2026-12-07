import { createECDH, createPrivateKey, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { HOST_PROOF_CONTEXT, PAIR_PROTOCOL_VERSION_V2, REMOTE_FIELD_SEPARATOR } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { openPushEnvelope, sealPushEnvelope } from "../push/envelope.js";
import { derivePushKey, qrMac, sasV2 } from "./sas.js";
import { canonicalRequest, verifyDeviceSig } from "./signing.js";

/*
 * iPhone spec §10: cross-language vectors. Fixed keys and nonces give the values the Swift side
 * (`apps/ios/AftermathKit`) must reproduce from the same file: canonical request bytes, the host
 * proof, a P-256 request signature, the v2 code, the QR MAC, the push key and a push envelope.
 * `UPDATE_VECTORS=1` rewrites the file (the ECDSA signature is random, so it is only re-made then).
 */

const FILE = new URL("../../../../apps/ios/AftermathKit/Tests/AftermathKitTests/Resources/vectors-v1.json", import.meta.url);
const B64URL = "base64url";
const hex = (h: string) => Buffer.from(h, "hex");

const ED25519_PKCS8_PREFIX = "302e020100300506032b657004220420";
const HOST_SEED = hex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60");
const DEVICE_D = hex("c9afa9d845ba75166b5c215767b1d6934e50c3db36e89b127b8a622b120f6721");
const PHONE_KEX_D = hex("1f2e3d4c5b6a79881f2e3d4c5b6a79881f2e3d4c5b6a79881f2e3d4c5b6a7988");
const HOST_KEX_D = hex("0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9");

const hostKey = createPrivateKey({ key: Buffer.concat([hex(ED25519_PKCS8_PREFIX), HOST_SEED]), format: "der", type: "pkcs8" });
const hostPub = (hostKey.export({ format: "jwk" }) as { x: string }).x;

const ecdh = (d: Buffer) => {
  const e = createECDH("prime256v1");
  e.setPrivateKey(d);
  return e;
};
const device = ecdh(DEVICE_D);
const devicePoint = device.getPublicKey();
const devicePub = devicePoint.toString(B64URL);
const deviceKey = createPrivateKey({
  key: { kty: "EC", crv: "P-256", d: DEVICE_D.toString(B64URL), x: devicePoint.subarray(1, 33).toString(B64URL), y: devicePoint.subarray(33).toString(B64URL) },
  format: "jwk",
});
const phoneKex = ecdh(PHONE_KEX_D);
const hostKex = ecdh(HOST_KEX_D);

const hostId = "mazpxkyvryu5uz6u2yjn45woqy";
const deviceId = "dXRlc3QtZGV2aWNlLWlkLTE";
const hostNonce = Buffer.alloc(32, 0x11).toString(B64URL);
const clientNonce = Buffer.alloc(32, 0x22).toString(B64URL);
const qrToken = Buffer.alloc(16, 0x33).toString(B64URL);
const request = { hostId, method: "GET", pathAndQuery: "/rpc", ts: "1765000000000", nonce: Buffer.alloc(16, 0x44).toString(B64URL) };
const challenge = "phone-challenge-1";
const pushKey = derivePushKey({ ownPrivate: hostKex, peerPub: phoneKex.getPublicKey().toString(B64URL), hostNonce, clientNonce, hostId, deviceId });
const envelopeNonce = Buffer.alloc(12, 0x55);
const envelopePlain = JSON.stringify({ v: 1, kind: "approval", hostId, hostName: "Studio", threadId: "t1", title: "aftermath · Fix login", body: "Needs approval: Bash `npm test`", ts: 1765000000000 });

const computed = () => ({
  version: 1,
  inputs: {
    hostSeed: HOST_SEED.toString(B64URL),
    deviceD: DEVICE_D.toString(B64URL),
    phoneKexD: PHONE_KEX_D.toString(B64URL),
    hostKexD: HOST_KEX_D.toString(B64URL),
    hostId,
    deviceId,
    hostNonce,
    clientNonce,
    qrToken,
    request,
    challenge,
    envelopeNonce: envelopeNonce.toString(B64URL),
    envelopePlain,
    pairUrl: `aftermath://pair?v=${PAIR_PROTOCOL_VERSION_V2}&h=${hostId}&k=${hostPub}&n=Studio+%C2%B7+Mac&a=192.168.1.20%3A52345%2C100.101.102.103%3A52345&t=${qrToken}`,
  },
  expected: {
    hostPub,
    devicePub,
    phoneKexPub: phoneKex.getPublicKey().toString(B64URL),
    hostKexPub: hostKex.getPublicKey().toString(B64URL),
    canonical: canonicalRequest(request).toString(B64URL),
    hostProofSig: sign(null, Buffer.from([HOST_PROOF_CONTEXT, hostId, challenge].join(REMOTE_FIELD_SEPARATOR), "utf8"), hostKey).toString(B64URL),
    sas: sasV2({
      alg: "p256",
      hostPub,
      devicePub,
      pushKexPub: phoneKex.getPublicKey().toString(B64URL),
      hostPushKexPub: hostKex.getPublicKey().toString(B64URL),
      hostNonce,
      clientNonce,
    }),
    qrMac: qrMac(qrToken, { hostId, alg: "p256", devicePub, pushKexPub: phoneKex.getPublicKey().toString(B64URL) }),
    pushKey: pushKey.toString(B64URL),
    envelope: sealPushEnvelope(pushKey, deviceId, envelopePlain, envelopeNonce),
  },
});

const signRequest = () => sign("sha256", canonicalRequest(request), { key: deviceKey, dsaEncoding: "ieee-p1363" }).toString(B64URL);

test("the iPhone vectors file matches what the host computes", () => {
  const now = computed();
  if (process.env.UPDATE_VECTORS === "1" || !existsSync(FILE)) {
    mkdirSync(new URL(".", FILE), { recursive: true });
    writeFileSync(FILE, `${JSON.stringify({ ...now, expected: { ...now.expected, requestSig: signRequest() } }, null, 2)}\n`);
  }
  const file = JSON.parse(readFileSync(FILE, "utf8")) as ReturnType<typeof computed> & { expected: { requestSig: string } };
  const { requestSig, ...rest } = file.expected;
  expect({ ...file, expected: rest }).toEqual(now);
  // The stored P-256 signature (ECDSA is randomized) verifies as a phone's would.
  expect(verifyDeviceSig("p256", devicePub, canonicalRequest(request), requestSig)).toBe(true);
  expect(openPushEnvelope(pushKey, deviceId, now.expected.envelope)).toBe(envelopePlain);
});
