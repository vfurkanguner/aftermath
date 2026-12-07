import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/*
 * The push envelope (iPhone spec §6.3): what only the phone can read. AES-256-GCM with the device's
 * push key, a fresh 12-byte nonce, AAD = the device id; on the wire `base64url(nonce ‖ ciphertext ‖
 * tag)` in the APNs payload's `e` key. The phone's Notification Service Extension opens it.
 */

const CIPHER = "aes-256-gcm";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const B64URL = "base64url";

export const sealPushEnvelope = (key: Uint8Array, deviceId: string, plaintext: string, nonce: Uint8Array = randomBytes(NONCE_BYTES)): string => {
  if (key.length !== KEY_BYTES) throw new Error("push key: wrong length");
  if (nonce.length !== NONCE_BYTES) throw new Error("push nonce: wrong length");
  const cipher = createCipheriv(CIPHER, key, nonce);
  cipher.setAAD(Buffer.from(deviceId, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString(B64URL);
};

/** The reverse, for tests and the host's own checks; throws on any mismatch. */
export const openPushEnvelope = (key: Uint8Array, deviceId: string, sealed: string): string => {
  const raw = Buffer.from(sealed, B64URL);
  if (raw.length < NONCE_BYTES + TAG_BYTES) throw new Error("push envelope: too short");
  const decipher = createDecipheriv(CIPHER, key, raw.subarray(0, NONCE_BYTES));
  decipher.setAAD(Buffer.from(deviceId, "utf8"));
  decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
  return Buffer.concat([decipher.update(raw.subarray(NONCE_BYTES, raw.length - TAG_BYTES)), decipher.final()]).toString("utf8");
};
