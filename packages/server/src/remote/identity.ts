import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { HOST_ID_BITS } from "@aftermath/contracts";
import { Effect } from "effect";
import type { Sealer } from "../auth/sealed.js";
import { endAllPairings, insertHost, readHost, replaceHostIdentity } from "../db/remote.js";

/*
 * The host identity (remote-access spec, "Host identity and the LAN listener"), made on the first
 * On: `hostId` (128 random bits, base32), an Ed25519 key pair from `node:crypto` and a LAN port
 * chosen once and persisted. The private key is stored sealed with the Keychain data key; nothing
 * here ever logs or returns it. `publicKeyRaw` is the raw 32-byte public key, base64url (the form a
 * client pins).
 */

export interface HostIdentity {
  readonly hostId: string;
  readonly publicKey: KeyObject;
  readonly publicKeyRaw: string;
  readonly sign: (data: Buffer) => Buffer;
  /** The persisted LAN port; 0 until the first listen chose one. */
  readonly port: number;
}

const BITS_PER_BYTE = 8;
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const BASE32_BITS = 5;
const BASE32_MASK = 0b11111;
const PRIVATE_KEY_FORMAT = { format: "der", type: "pkcs8" } as const;
/** `paired_devices.ended_reason` when the host identity is replaced. */
export const IDENTITY_RESET_REASON = "identity-reset";

/** RFC 4648 base32, lower case, unpadded. */
export const base32 = (bytes: Uint8Array): string => {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << BITS_PER_BYTE) | byte;
    bits += BITS_PER_BYTE;
    while (bits >= BASE32_BITS) {
      bits -= BASE32_BITS;
      out += BASE32_ALPHABET[(buffer >>> bits) & BASE32_MASK];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32_ALPHABET[(buffer << (BASE32_BITS - bits)) & BASE32_MASK];
  return out;
};

const rawPublicKey = (key: KeyObject): string => (key.export({ format: "jwk" }) as { x: string }).x;

const identityOf = (row: { hostId: string; port: number }, privateKey: KeyObject): HostIdentity => {
  // A private KeyObject derives its public half without exporting the private bytes.
  const publicKey = createPublicKey(privateKey);
  return {
    hostId: row.hostId,
    publicKey,
    publicKeyRaw: rawPublicKey(publicKey),
    sign: (data) => sign(null, data, privateKey),
    port: row.port,
  };
};

/** The stored identity, opened with the data key; undefined before the first On. */
export const loadIdentity = (sealer: Sealer) =>
  Effect.gen(function* () {
    const row = yield* readHost;
    if (row === undefined) return undefined;
    const der = Buffer.from(sealer.open(row.privateKeySealed));
    const privateKey = createPrivateKey({ key: der, ...PRIVATE_KEY_FORMAT });
    der.fill(0);
    return identityOf(row, privateKey);
  });

const newKeys = (sealer: Sealer) => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const hostId = base32(randomBytes(HOST_ID_BITS / BITS_PER_BYTE));
  const der = privateKey.export(PRIVATE_KEY_FORMAT);
  const privateKeySealed = sealer.seal(der);
  der.fill(0);
  return { privateKey, row: { hostId, publicKey: rawPublicKey(publicKey), privateKeySealed } };
};

/** The stored identity, or a new one written now (port 0: chosen by the first listen). */
export const ensureIdentity = (sealer: Sealer) =>
  Effect.gen(function* () {
    const existing = yield* loadIdentity(sealer);
    if (existing !== undefined) return existing;
    const { privateKey, row } = newKeys(sealer);
    yield* insertHost({ ...row, port: 0 });
    return identityOf({ ...row, port: 0 }, privateKey);
  });

/**
 * The stored host key no longer opens with this data key (the Keychain item was reset): a new
 * identity replaces it, on the same port, and every pairing ends (paired Macs pinned the old key, so
 * they must pair again). The owner is told through `RemoteHostState.problem`.
 */
export const resetIdentity = (sealer: Sealer, port: number) =>
  Effect.gen(function* () {
    const { privateKey, row } = newKeys(sealer);
    yield* replaceHostIdentity(row);
    yield* endAllPairings(IDENTITY_RESET_REASON);
    return identityOf({ ...row, port }, privateKey);
  });
