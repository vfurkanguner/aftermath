import { generateKeyPairSync, sign } from "node:crypto";
import { expect, test } from "vite-plus/test";
import { verifyDeviceSig } from "./signing.js";

/** iPhone spec §4: a device signature is checked with the stored algorithm, in its one wire form. */

const B64URL = "base64url";
const payload = Buffer.from("aftermath-req-v1\nhost\nGET\n/rpc\n1\nnonce", "utf8");

const p256 = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, B64URL), Buffer.from(jwk.y, B64URL)]);
  return { privateKey, pub: point.toString(B64URL), point };
};

test("P-256: a raw r‖s signature over SHA-256 verifies; a DER one, another payload or another key does not", () => {
  const k = p256();
  const raw = sign("sha256", payload, { key: k.privateKey, dsaEncoding: "ieee-p1363" }).toString(B64URL);
  const der = sign("sha256", payload, { key: k.privateKey, dsaEncoding: "der" }).toString(B64URL);
  expect(verifyDeviceSig("p256", k.pub, payload, raw)).toBe(true);
  expect(verifyDeviceSig("p256", k.pub, payload, der)).toBe(false);
  expect(verifyDeviceSig("p256", k.pub, Buffer.from("other"), raw)).toBe(false);
  expect(verifyDeviceSig("p256", p256().pub, payload, raw)).toBe(false);
});

test("P-256: a compressed or off-curve point is refused, never thrown", () => {
  const k = p256();
  const raw = sign("sha256", payload, { key: k.privateKey, dsaEncoding: "ieee-p1363" }).toString(B64URL);
  const compressed = Buffer.concat([Buffer.from([2 + (k.point[64]! & 1)]), k.point.subarray(1, 33)]).toString(B64URL);
  const offCurve = Buffer.from(k.point);
  offCurve[64] = offCurve[64]! ^ 1;
  expect(verifyDeviceSig("p256", compressed, payload, raw)).toBe(false);
  expect(verifyDeviceSig("p256", offCurve.toString(B64URL), payload, raw)).toBe(false);
  expect(verifyDeviceSig("p256", k.pub, payload, "not base64url!")).toBe(false);
});

test("the stored algorithm decides: an Ed25519 device's key never verifies as P-256, nor the reverse", () => {
  const ed = generateKeyPairSync("ed25519");
  const edPub = (ed.publicKey.export({ format: "jwk" }) as { x: string }).x;
  const edSig = sign(null, payload, ed.privateKey).toString(B64URL);
  expect(verifyDeviceSig("ed25519", edPub, payload, edSig)).toBe(true);
  expect(verifyDeviceSig("p256", edPub, payload, edSig)).toBe(false);
  const k = p256();
  const raw = sign("sha256", payload, { key: k.privateKey, dsaEncoding: "ieee-p1363" }).toString(B64URL);
  expect(verifyDeviceSig("ed25519", k.pub, payload, raw)).toBe(false);
});
