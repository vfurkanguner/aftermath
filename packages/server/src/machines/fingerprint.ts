import { createHash } from "node:crypto";

/*
 * A host key's fingerprint, for "saved and new fingerprints side by side" (Cloud 2): SHA-256 of the
 * raw public key, the first 20 bytes in base32 (RFC 4648, upper case), as 8 groups of 4. Long enough
 * that two keys never share one by chance, short enough to compare by eye.
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BYTES = 20;
const GROUP = 4;

const base32 = (bytes: Uint8Array): string => {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
};

/** The fingerprint of a base64url public key (a Noise static or an Ed25519 host key). */
export const fingerprintOf = (pubB64url: string): string => {
  const digest = createHash("sha256").update(Buffer.from(pubB64url, "base64url")).digest().subarray(0, BYTES);
  return (base32(digest).match(new RegExp(`.{1,${GROUP}}`, "g")) ?? []).join(" ");
};
