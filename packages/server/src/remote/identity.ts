import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { HOST_ID_BITS } from "@aftermath/contracts";
import { Data, Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { Sealer } from "../auth/sealed.js";
import { endAllPairings, insertHost, readHost, replaceHostIdentity } from "../db/remote.js";
import type { X25519KeyPair } from "./noise.js";
import { type NoiseBinding, noiseStaticOf, signBinding } from "./noise-keys.js";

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
  /** Noise spec: the host's X25519 static, derived from the host key (never stored). */
  readonly noise: X25519KeyPair;
  /** That static, bound to `hostId` by the host key (the `/noise-key` answer). */
  readonly noiseBinding: NoiseBinding;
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
  const noise = noiseStaticOf(privateKey);
  return {
    hostId: row.hostId,
    publicKey,
    publicKeyRaw: rawPublicKey(publicKey),
    sign: (data) => sign(null, data, privateKey),
    port: row.port,
    noise,
    noiseBinding: signBinding(privateKey, row.hostId, noise.publicKey),
  };
};

/** The stored host key does not open with this data key (or is not a key): the one cause for a reset. */
export class KeyUnopenable extends Data.TaggedError("KeyUnopenable")<{}> {}

/**
 * The stored identity, opened with the data key; undefined before the first On. Only the key's own
 * opening fails `KeyUnopenable`; a database failure stays a defect (never a reason to reset).
 */
export const loadIdentity = (sealer: Sealer) =>
  Effect.gen(function* () {
    const row = yield* readHost;
    if (row === undefined) return undefined;
    const privateKey = yield* Effect.try({
      try: () => {
        const der = Buffer.from(sealer.open(row.privateKeySealed));
        try {
          return createPrivateKey({ key: der, ...PRIVATE_KEY_FORMAT });
        } finally {
          der.fill(0);
        }
      },
      catch: () => new KeyUnopenable(),
    });
    return identityOf(row, privateKey);
  });

/** A new key pair, sealed; a new `hostId` unless `keepHostId` names the one to keep. */
const newKeys = (sealer: Sealer, keepHostId?: string) => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const hostId = keepHostId ?? base32(randomBytes(HOST_ID_BITS / BITS_PER_BYTE));
  const der = privateKey.export(PRIVATE_KEY_FORMAT);
  const privateKeySealed = sealer.seal(der);
  der.fill(0);
  return { privateKey, row: { hostId, publicKey: rawPublicKey(publicKey), privateKeySealed } };
};

/**
 * The stored identity, or a new one written now (port 0: chosen by the first listen). `hostId`: the
 * id the control plane gave a cloud host, which runs under it.
 */
export const ensureIdentity = (sealer: Sealer, hostId?: string) =>
  Effect.gen(function* () {
    const existing = yield* loadIdentity(sealer);
    if (existing !== undefined) return existing;
    const { privateKey, row } = newKeys(sealer, hostId);
    yield* insertHost({ ...row, port: 0 });
    return identityOf({ ...row, port: 0 }, privateKey);
  });

/**
 * The stored host key no longer opens with this data key (the Keychain item was reset): a new key
 * pair replaces it, on the same port, and every pairing ends (paired Macs pinned the old key, so
 * they must pair again). The owner is told through `RemoteHostState.problem`.
 *
 * The **host id stays** (Task 8): a paired Mac that dials the address it last reached then gets an
 * answer naming its host's id and failing its pin, which it shows as "identity changed" and never
 * signs toward. With a new id the answer would read as a stale address held by another Mac, and the
 * paired Mac would redial forever without telling its user. The id is a name, not the credential:
 * the pin is the key.
 */
export const resetIdentity = (sealer: Sealer, port: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const current = yield* readHost;
    const { privateKey, row } = newKeys(sealer, current?.hostId);
    // One transaction: a new key never stands beside pairings made with the old one.
    yield* sql.withTransaction(Effect.andThen(replaceHostIdentity(row), endAllPairings(IDENTITY_RESET_REASON))).pipe(Effect.orDie);
    return identityOf({ ...row, port }, privateKey);
  });
