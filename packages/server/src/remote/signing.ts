import { createPublicKey, verify } from "node:crypto";
import {
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_SIG,
  HEADER_TS,
  HOST_PROOF_CONTEXT,
  REMOTE_FIELD_SEPARATOR,
  REMOTE_NONCE_BITS,
  REMOTE_TS_SKEW_MS,
  REQUEST_SIG_CONTEXT,
} from "@aftermath/contracts";
import { Data, Effect } from "effect";
import type { PairedDeviceRow } from "../db/remote.js";
import type { NonceCache } from "./nonce-cache.js";

/*
 * Signed connections (remote-access spec): every LAN request and upgrade carries `Aftermath-Device`,
 * `Aftermath-Ts` (unix ms), `Aftermath-Nonce` (128 random bits, base64url) and `Aftermath-Sig`
 * (Ed25519 by the device key, base64url) over `"aftermath-req-v1" ‖ hostId ‖ method ‖ path+query ‖
 * ts ‖ nonce`, `‖` a `\n` join. The host checks, in this order: the device is paired and not
 * revoked and neither is its account; `|ts − now| ≤ 30 s`; the nonce is unseen in 60 s; the
 * signature. Every failure is the same `Unauthorized` (the listener answers a bare 401): which
 * check failed is never told.
 */

export interface RemoteCaller {
  readonly deviceId: string;
  readonly accountId: string;
  /** The account's name, fixed by the host (attribution: "by {name} (remote)"). */
  readonly name: string;
  readonly isOwner: boolean;
}

/**
 * `unpaired`: the device is known but ended (revoked, or its account), and the request was signed with
 * its key: only the key holder learns it (remote access fix round 1, I2b). Every other refusal: none.
 */
export class Unauthorized extends Data.TaggedError("Unauthorized")<{ readonly unpaired?: boolean }> {}

const UTF8 = "utf8";
const B64URL = "base64url";
const NONCE_BYTES = REMOTE_NONCE_BITS / 8;
const ED25519_SIG_BYTES = 64;
const ED25519_KEY_BYTES = 32;
/** Unix ms, decimal, no sign or leading zero (at most 16 digits: far beyond any real clock). */
const TS = /^[1-9][0-9]{0,15}$/;
const B64URL_TEXT = /^[A-Za-z0-9_-]+$/;
/** A device id: what pairing hands out (Task 5), bounded so a header cannot grow a lookup. */
const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export const canonicalRequest = (f: {
  readonly hostId: string;
  readonly method: string;
  readonly pathAndQuery: string;
  readonly ts: string;
  readonly nonce: string;
}): Buffer => Buffer.from([REQUEST_SIG_CONTEXT, f.hostId, f.method, f.pathAndQuery, f.ts, f.nonce].join(REMOTE_FIELD_SEPARATOR), UTF8);

export const hostProofPayload = (hostId: string, clientChallenge: string): Buffer =>
  Buffer.from([HOST_PROOF_CONTEXT, hostId, clientChallenge].join(REMOTE_FIELD_SEPARATOR), UTF8);

/** Exactly `bytes` bytes of canonical base64url, else undefined. */
const decodeB64url = (text: string, bytes: number): Buffer | undefined => {
  if (!B64URL_TEXT.test(text)) return undefined;
  const decoded = Buffer.from(text, B64URL);
  return decoded.length === bytes && decoded.toString(B64URL) === text ? decoded : undefined;
};

/** One header's single value (a repeated header is refused). */
type Headers = Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;
const single = (headers: Headers, name: string): string | undefined => {
  const value = headers[name.toLowerCase()];
  return typeof value === "string" ? value : undefined;
};

export interface Verifier {
  readonly verifyRequest: (headers: Headers, method: string, pathAndQuery: string) => Effect.Effect<RemoteCaller, Unauthorized>;
}

export const makeVerifier = (deps: {
  readonly hostId: string;
  readonly findDevice: (deviceId: string) => Effect.Effect<PairedDeviceRow | undefined>;
  /** An ended device's key (revoked, or its account revoked), for the `unpaired` answer. */
  readonly findEnded?: ((deviceId: string) => Effect.Effect<{ readonly devicePub: string } | undefined>) | undefined;
  readonly nonces: NonceCache;
  readonly now: () => number;
  /**
   * The server's boot time: an older `ts` is refused. The nonce set lives in memory, so without this
   * a request sniffed in the 30 s before a restart could be replayed once after it.
   */
  readonly notBefore: number;
}): Verifier => ({
  verifyRequest: (headers, method, pathAndQuery) =>
    Effect.gen(function* () {
      const deviceId = single(headers, HEADER_DEVICE);
      const ts = single(headers, HEADER_TS);
      const nonce = single(headers, HEADER_NONCE);
      const sigText = single(headers, HEADER_SIG);
      if (deviceId === undefined || ts === undefined || nonce === undefined || sigText === undefined) return yield* new Unauthorized({});
      if (!DEVICE_ID.test(deviceId)) return yield* new Unauthorized({});
      // 1. Paired, not revoked; its account not revoked.
      const device = yield* deps.findDevice(deviceId);
      if (device === undefined) {
        // An ended device signing with its own key, inside the clock window, is told so (and only it).
        const ended = deps.findEnded === undefined ? undefined : yield* deps.findEnded(deviceId);
        const endedNow = deps.now();
        if (ended !== undefined && TS.test(ts) && Math.abs(Number(ts) - endedNow) <= REMOTE_TS_SKEW_MS) {
          const endedSig = decodeB64url(sigText, ED25519_SIG_BYTES);
          if (endedSig !== undefined && decodeB64url(ended.devicePub, ED25519_KEY_BYTES) !== undefined) {
            const endedKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: ended.devicePub }, format: "jwk" });
            if (verify(null, canonicalRequest({ hostId: deps.hostId, method, pathAndQuery, ts, nonce }), endedKey, endedSig)) return yield* new Unauthorized({ unpaired: true });
          }
        }
        return yield* new Unauthorized({});
      }
      // From here on, synchronous: the nonce check and its record cannot interleave with another
      // request's.
      const now = deps.now();
      // 2. |ts − now| ≤ 30 s.
      if (!TS.test(ts) || Math.abs(Number(ts) - now) > REMOTE_TS_SKEW_MS || Number(ts) < deps.notBefore) return yield* new Unauthorized({});
      // 3. The nonce is unseen in the last 60 s.
      if (decodeB64url(nonce, NONCE_BYTES) === undefined || deps.nonces.seen(deviceId, nonce, now)) return yield* new Unauthorized({});
      // 4. The signature.
      const sig = decodeB64url(sigText, ED25519_SIG_BYTES);
      const pubBytes = decodeB64url(device.devicePub, ED25519_KEY_BYTES);
      if (sig === undefined || pubBytes === undefined) return yield* new Unauthorized({});
      const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: device.devicePub }, format: "jwk" });
      const payload = canonicalRequest({ hostId: deps.hostId, method, pathAndQuery, ts, nonce });
      if (!verify(null, payload, key, sig)) return yield* new Unauthorized({});
      deps.nonces.record(deviceId, nonce, now);
      return { deviceId: device.deviceId, accountId: device.accountId, name: device.name, isOwner: device.isOwner } satisfies RemoteCaller;
    }),
});
