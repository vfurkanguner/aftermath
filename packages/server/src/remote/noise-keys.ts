import { hkdfSync, type KeyObject, sign, verify } from "node:crypto";
import type { DeviceKeyAlg } from "@aftermath/contracts";
import { x25519FromPrivate, type X25519KeyPair } from "./noise.js";
import { verifyDeviceSig } from "./signing.js";

/*
 * Noise statics (Noise spec, "Keys"): derived from a Mac's Ed25519 key, never stored, and bound to it
 * by a signature the other side checks against the paired key.
 *
 *   static  = X25519(HKDF-SHA256(ikm = Ed25519 seed, salt = "", info = "aftermath-noise-key-v1", 32))
 *   binding = Sign(edKey, "aftermath-noise-key-v1\n" ‖ id ‖ "\n" ‖ base64url(x25519Pub))
 */

const LABEL = "aftermath-noise-key-v1";
const B64URL = "base64url";
const KEY_BYTES = 32;

/** This Ed25519 key's Noise static. The seed and the derived bytes are zeroed after use. */
export const noiseStaticOf = (ed25519Private: KeyObject): X25519KeyPair => {
  const seed = Buffer.from((ed25519Private.export({ format: "jwk" }) as { d: string }).d, B64URL);
  const derived = Buffer.from(hkdfSync("sha256", seed, Buffer.alloc(0), LABEL, KEY_BYTES));
  seed.fill(0);
  try {
    return x25519FromPrivate(derived);
  } finally {
    derived.fill(0);
  }
};

export const bindingPayload = (id: string, pub: string): Buffer => Buffer.from(`${LABEL}\n${id}\n${pub}`, "utf8");

export interface NoiseBinding {
  /** The X25519 public key, base64url. */
  readonly pub: string;
  /** The Ed25519 (or P-256) signature over `bindingPayload(id, pub)`, base64url. */
  readonly sig: string;
}

/** A Mac's binding for `id` (its host id or device id), signed with its Ed25519 key. */
export const signBinding = (ed25519Private: KeyObject, id: string, pub: Buffer): NoiseBinding => {
  const p = pub.toString(B64URL);
  return { pub: p, sig: sign(null, bindingPayload(id, p), ed25519Private).toString(B64URL) };
};

/** The raw 32-byte key of a well-formed base64url X25519 public key; undefined otherwise. */
export const noisePubBytes = (pub: unknown): Buffer | undefined => {
  if (typeof pub !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(pub)) return undefined;
  const raw = Buffer.from(pub, B64URL);
  return raw.length === KEY_BYTES && raw.toString(B64URL) === pub ? raw : undefined;
};

/** A host's binding, checked against the pinned host key. */
export const verifyHostBinding = (pin: KeyObject, hostId: string, b: { pub?: unknown; sig?: unknown }): Buffer | undefined => {
  const raw = noisePubBytes(b.pub);
  if (raw === undefined || typeof b.sig !== "string") return undefined;
  try {
    return verify(null, bindingPayload(hostId, b.pub as string), pin, Buffer.from(b.sig, B64URL)) ? raw : undefined;
  } catch {
    return undefined;
  }
};

/** A device's binding, checked against its paired key with its stored algorithm. */
export const verifyDeviceBinding = (alg: DeviceKeyAlg, devicePub: string, deviceId: string, b: { pub?: unknown; sig?: unknown }): Buffer | undefined => {
  const raw = noisePubBytes(b.pub);
  if (raw === undefined || typeof b.sig !== "string") return undefined;
  return verifyDeviceSig(alg, devicePub, bindingPayload(deviceId, b.pub as string), b.sig) ? raw : undefined;
};
