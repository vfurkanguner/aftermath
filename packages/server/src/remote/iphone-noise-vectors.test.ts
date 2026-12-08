import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { x25519Generate } from "./noise.js";
import { bindingPayload, verifyDeviceBinding } from "./noise-keys.js";

/*
 * iPhone Noise IK initiator (follow-up of the Noise spec): the Swift side (`apps/ios/AftermathKit`)
 * tests its BLAKE2s and Noise against the same cacophony vector as `noise.test.ts`, from its own copy;
 * this keeps the copy byte-identical. And the phone's binding, as `NoiseKeys.sign` makes it (P-256,
 * raw `r ‖ s` over SHA-256 of `"aftermath-noise-key-v1\n" ‖ deviceId ‖ "\n" ‖ base64url(pub)`),
 * verifies on the host with the paired key's algorithm.
 */

const HOST_VECTOR = new URL("./noise-vectors.json", import.meta.url);
const PHONE_VECTOR = new URL("../../../../apps/ios/AftermathKit/Tests/AftermathKitTests/Resources/noise-vectors.json", import.meta.url);

test("the iPhone's Noise vector is the host's, byte for byte", () => {
  expect(readFileSync(PHONE_VECTOR, "utf8")).toBe(readFileSync(HOST_VECTOR, "utf8"));
});

test("a phone's P-256 binding verifies; another device id or key does not", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  // The 65-byte uncompressed point, base64url: how the phone's key is stored on pairing.
  const devicePub = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]).toString("base64url");
  const pub = x25519Generate().publicKey.toString("base64url");
  const deviceId = "dXRlc3QtZGV2aWNlLWlkLTE";
  expect(bindingPayload(deviceId, pub).toString("utf8")).toBe(`aftermath-noise-key-v1\n${deviceId}\n${pub}`);
  const sig = sign("sha256", bindingPayload(deviceId, pub), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  expect(verifyDeviceBinding("p256", devicePub, deviceId, { pub, sig })?.toString("base64url")).toBe(pub);
  expect(verifyDeviceBinding("p256", devicePub, "another-device", { pub, sig })).toBeUndefined();
  expect(verifyDeviceBinding("p256", devicePub, deviceId, { pub: x25519Generate().publicKey.toString("base64url"), sig })).toBeUndefined();
});
