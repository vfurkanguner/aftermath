import { createHash } from "node:crypto";
import { PAIR_CODE_DIGITS, PAIR_CONTEXT, REMOTE_FIELD_SEPARATOR } from "@aftermath/contracts";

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

/**
 * The `nonce` claim the client's fresh Google ID token must carry:
 * `base64url(SHA-256("aftermath-pair-v1" ‖ devicePub ‖ hostNonce))`. A token sniffed from another
 * pairing names another device key and host nonce, so it never fits.
 */
export const idTokenNonce = (devicePub: string, hostNonce: string): string =>
  sha256([PAIR_CONTEXT, devicePub, hostNonce].join(REMOTE_FIELD_SEPARATOR)).toString(B64URL);
