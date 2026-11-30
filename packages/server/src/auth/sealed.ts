import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { DATA_KEY_BYTES } from "@aftermath/contracts";

/*
 * Secrets at rest (remote-access spec): a value the server must keep on disk (a session token, a
 * private key) is sealed with the Keychain-held data key the desktop hands over in its config
 * message. AES-256-GCM with a fresh 12-byte IV per seal; the sealed form is
 * `v1.<iv>.<ciphertext>.<tag>`, each part base64url. Errors never carry the value or the key.
 */

const CIPHER = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const VERSION = "v1";
const SEP = ".";
const PARTS = 4;
const ENCODING = "base64url";

export interface Sealer {
  /** A fresh IV every call: sealing the same value twice gives two different strings. */
  readonly seal: (plain: Uint8Array) => string;
  /** Throws (without naming the value) on a wrong version, a malformed part or a failed tag. */
  readonly open: (sealed: string) => Uint8Array;
}

export const makeSealer = (dataKey: Buffer): Sealer => {
  if (dataKey.length !== DATA_KEY_BYTES) throw new Error(`the data key must be ${DATA_KEY_BYTES} bytes`);
  // A private copy: the caller's buffer may be reused or zeroed.
  const key = Buffer.from(dataKey);
  return {
    seal: (plain) => {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(CIPHER, key, iv);
      const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [VERSION, iv.toString(ENCODING), ct.toString(ENCODING), tag.toString(ENCODING)].join(SEP);
    },
    open: (sealed) => {
      const parts = sealed.split(SEP);
      if (parts.length !== PARTS || parts[0] !== VERSION) throw new Error("sealed value: unknown format");
      const iv = Buffer.from(parts[1] ?? "", ENCODING);
      const ct = Buffer.from(parts[2] ?? "", ENCODING);
      const tag = Buffer.from(parts[3] ?? "", ENCODING);
      if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error("sealed value: malformed");
      const decipher = createDecipheriv(CIPHER, key, iv);
      decipher.setAuthTag(tag);
      try {
        return new Uint8Array(Buffer.concat([decipher.update(ct), decipher.final()]));
      } catch {
        throw new Error("sealed value: does not open with this key");
      }
    },
  };
};
