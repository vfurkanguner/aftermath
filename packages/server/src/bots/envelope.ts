import { createCipheriv, createDecipheriv, diffieHellman, hkdfSync, randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { type X25519KeyPair, x25519Generate, x25519PublicKey } from "../remote/noise.js";

/*
 * What a Mac and its owner's cloud host leave for each other at the account's server (`cover-mac.ts`,
 * `cover-host.ts`): sealed to the other's X25519 key with a key made for this one alone, so the server
 * keeps bytes it cannot read; and with the sender's own key, so it cannot write one either. `about` is
 * bound in: a bundle does not open as a result, nor one Mac's as another's.
 */

const LABEL = "aftermath-bot-cover-v1";
const PUB = 32;
const IV = 12;
const TAG = 16;
/** Far above what fits in one; a bomb ends here. */
const OPEN_MAX = 64 * 1024 * 1024;

const dh = (mine: X25519KeyPair, other: Buffer): Buffer => diffieHellman({ privateKey: mine.privateKey, publicKey: x25519PublicKey(other) });
/** `once`: the key made for this envelope; `from`, `to`: whose it is. */
const keyOf = (shared: ReadonlyArray<Buffer>, once: Buffer, from: Buffer, to: Buffer, about: string): Buffer =>
  Buffer.from(hkdfSync("sha256", Buffer.concat([...shared]), Buffer.concat([once, from, to]), `${LABEL}\n${about}`, 32));

export const sealTo = (mine: X25519KeyPair, to: Buffer, about: string, text: string): string => {
  const once = x25519Generate();
  const key = keyOf([dh(once, to), dh(mine, to)], once.publicKey, mine.publicKey, to, about);
  const iv = randomBytes(IV);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(gzipSync(Buffer.from(text, "utf8"))), cipher.final()]);
  return Buffer.concat([once.publicKey, iv, cipher.getAuthTag(), body]).toString("base64url");
};
export const keyOfText = (pub: string): Buffer => Buffer.from(pub, "base64url");

/** Null: not for this key, not from that one, not about this, or changed on the way. */
export const openSealed = (mine: X25519KeyPair, from: Buffer, about: string, sealed: string): string | null => {
  try {
    const raw = Buffer.from(sealed, "base64url");
    const once = raw.subarray(0, PUB);
    const key = keyOf([dh(mine, once), dh(mine, from)], once, from, mine.publicKey, about);
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(PUB, PUB + IV));
    decipher.setAuthTag(raw.subarray(PUB + IV, PUB + IV + TAG));
    return gunzipSync(Buffer.concat([decipher.update(raw.subarray(PUB + IV + TAG)), decipher.final()]), { maxOutputLength: OPEN_MAX }).toString("utf8");
  } catch {
    return null;
  }
};
