import { createECDH, createHash, createHmac, hkdfSync, timingSafeEqual, type ECDH } from "node:crypto";
import { PAIR_CODE_DIGITS, PAIR_CONTEXT, PAIR_CONTEXT_V2, PAIR_QR_CONTEXT, PUSH_KEY_CONTEXT, REMOTE_FIELD_SEPARATOR, type DeviceKeyAlg } from "@aftermath/contracts";

/*
 * The pairing's comparison code and its commitments (remote-access spec, "Pairing protocol", steps
 * 1, 3 and 5): Bluetooth SSP numeric comparison. Every input is the base64url text that travels on
 * the wire (`hostPub` and `devicePub` are raw Ed25519 keys, the nonces 256 random bits), and `‖` is
 * the `\n` join every signed payload uses. Both sides run exactly these functions.
 */

const B64URL = "base64url";
const UTF8 = "utf8";
const DECIMAL = 10n;

const sha256 = (text: string): Buffer => createHash("sha256").update(text, UTF8).digest();

/** `commit(clientNonce) = SHA-256(clientNonce)`, base64url: sent in `hello`, checked at step 4. */
export const commit = (clientNonce: string): string => sha256(clientNonce).toString(B64URL);

/**
 * The code both Macs show: the first 6 decimal digits of
 * `SHA-256("aftermath-pair-v1" ‖ hostPub ‖ devicePub ‖ hostNonce ‖ clientNonce)`, the digest read as
 * a big-endian integer mod 10^6, zero-padded. Swapping either key changes it.
 */
export const sas = (hostPub: string, devicePub: string, hostNonce: string, clientNonce: string): string => {
  const digest = sha256([PAIR_CONTEXT, hostPub, devicePub, hostNonce, clientNonce].join(REMOTE_FIELD_SEPARATOR));
  const modulus = DECIMAL ** BigInt(PAIR_CODE_DIGITS);
  return (BigInt(`0x${digest.toString("hex")}`) % modulus).toString().padStart(PAIR_CODE_DIGITS, "0");
};

const SAS_MODULUS = DECIMAL ** BigInt(PAIR_CODE_DIGITS);
const codeOf = (digest: Buffer): string => (BigInt(`0x${digest.toString("hex")}`) % SAS_MODULUS).toString().padStart(PAIR_CODE_DIGITS, "0");

/**
 * Pairing v2's code (iPhone spec §5.2): the first 6 decimal digits of
 * `SHA-256("aftermath-pair-v2" ‖ alg ‖ hostPub ‖ devicePub ‖ pushKexPub ‖ hostPushKexPub ‖ hostNonce ‖ clientNonce)`.
 * The key algorithm and both push key-agreement keys are bound, so none can be swapped or downgraded.
 */
export const sasV2 = (f: {
  readonly alg: DeviceKeyAlg;
  readonly hostPub: string;
  readonly devicePub: string;
  readonly pushKexPub: string;
  readonly hostPushKexPub: string;
  readonly hostNonce: string;
  readonly clientNonce: string;
}): string =>
  codeOf(sha256([PAIR_CONTEXT_V2, f.alg, f.hostPub, f.devicePub, f.pushKexPub, f.hostPushKexPub, f.hostNonce, f.clientNonce].join(REMOTE_FIELD_SEPARATOR)));

/**
 * The `qrMac` a phone that scanned the window's QR code sends (iPhone spec §5.2):
 * `base64url(HMAC-SHA256(token bytes, "aftermath-pair-v2-qr" ‖ hostId ‖ alg ‖ devicePub ‖ pushKexPub))`.
 */
export const qrMac = (token: string, f: { readonly hostId: string; readonly alg: DeviceKeyAlg; readonly devicePub: string; readonly pushKexPub: string }): string =>
  createHmac("sha256", Buffer.from(token, B64URL))
    .update([PAIR_QR_CONTEXT, f.hostId, f.alg, f.devicePub, f.pushKexPub].join(REMOTE_FIELD_SEPARATOR), UTF8)
    .digest()
    .toString(B64URL);

/** Constant-time `qrMac` check (both base64url text). */
export const qrMacMatches = (expected: string, got: unknown): boolean => {
  if (typeof got !== "string") return false;
  const a = Buffer.from(expected, UTF8);
  const b = Buffer.from(got, UTF8);
  return a.length === b.length && timingSafeEqual(a, b);
};

const PUSH_KEY_BYTES = 32;

/**
 * The push key both sides derive at pairing (iPhone spec §6.2):
 * `HKDF-SHA256(ikm = ECDH(own private, peer's P-256 point), salt = hostNonce ‖ clientNonce bytes,
 * info = "aftermath-push-v1" ‖ hostId ‖ deviceId)`, 32 bytes.
 */
export const derivePushKey = (f: {
  readonly ownPrivate: ECDH;
  readonly peerPub: string;
  readonly hostNonce: string;
  readonly clientNonce: string;
  readonly hostId: string;
  readonly deviceId: string;
}): Buffer => {
  const shared = f.ownPrivate.computeSecret(Buffer.from(f.peerPub, B64URL));
  const salt = Buffer.concat([Buffer.from(f.hostNonce, B64URL), Buffer.from(f.clientNonce, B64URL)]);
  const info = Buffer.from([PUSH_KEY_CONTEXT, f.hostId, f.deviceId].join(REMOTE_FIELD_SEPARATOR), UTF8);
  return Buffer.from(hkdfSync("sha256", shared, salt, info, PUSH_KEY_BYTES));
};

/** A fresh P-256 key-agreement key (the host's side of the push key), its point base64url. */
export const makePushKex = (): { readonly ecdh: ECDH; readonly pub: string } => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { ecdh, pub: ecdh.getPublicKey().toString(B64URL) };
};

/**
 * The `nonce` claim the client's fresh Google ID token must carry:
 * `base64url(SHA-256("aftermath-pair-v1" ‖ devicePub ‖ hostNonce))`. A token sniffed from another
 * pairing names another device key and host nonce, so it never fits.
 */
export const idTokenNonce = (devicePub: string, hostNonce: string): string =>
  sha256([PAIR_CONTEXT, devicePub, hostNonce].join(REMOTE_FIELD_SEPARATOR)).toString(B64URL);
