import { createPublicKey, type KeyObject, randomBytes, verify } from "node:crypto";
import { type ClientRequestArgs, request as httpRequest } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { HELLO_CHALLENGE_PARAM, HELLO_PATH, REMOTE_DIAL_TIMEOUT_MS, REMOTE_TS_SKEW_MS } from "@aftermath/contracts";
import { DialError, dialDetached, type RemoteRoute, type RemoteDialerShape } from "./dialer.js";
import { type EncryptedDuplex, NoiseRefused } from "./noise-duplex.js";
import { hostProofPayload } from "./signing.js";

/*
 * The host proves its pinned key before this Mac sends it anything signed (remote-access spec,
 * "Signed connections": "Host proof first"). `/hello` answers end their connection, so the proof
 * runs on a connection of its own; the signed connection that follows is dialed to the **literal
 * address the proof reached** (fix round 1, M1), never re-resolved, so a name that resolves to
 * several addresses cannot land the signed request on one that was never proven.
 *
 * What an answer means (fix round 1, I1):
 * - `ok`: the pinned host, at this address;
 * - `mismatch`: an answer naming **this** host id whose signature fails against the pin: the host's
 *   identity changed (or a spoofer at this address). Nothing signed is sent to it;
 * - `unreachable`: anything else (no connection, a non-200 such as the host's `/hello` rate limit, a
 *   body that is not a proof, another host id: a stale address now held by another Mac). The
 *   address is skipped and the link dials again with backoff; none of these is ever final.
 * - `clock-skew`: the pinned host, but its `Date` differs from this Mac's clock beyond the skew.
 *
 * When a `mismatch` is final (Task 8, the rule): only at an address this host **proved before**
 * (`trusted`: the pairing's address and every address that has since passed the proof, the link's
 * last good addresses). A mismatch anywhere else (an address only Bonjour named) is a spoofed advert
 * or a stranger: skipped like `unreachable`, never final. So a LAN peer that advertises the host's id
 * and drains the real host's `/hello` (its rate limit) can delay the link, never end it.
 */

/*
 * Noise spec, "Client": with `secure`, every connection here (the proof's and the signed one) is
 * wrapped in Noise IK right after the dial, before a byte of HTTP. A host that drops the handshake
 * is `noise-refused`: when no route worked and one refused, `provenConnection` throws `NoiseRefused`
 * (the link then registers its static again, in plaintext, whose own proof classifies a reset host).
 */
/** Wraps a freshly dialed socket in Noise; rejects `NoiseRefused` when the host drops the handshake. */
export type Secure = (socket: Duplex) => Promise<EncryptedDuplex>;

const B64URL = "base64url";
const CHALLENGE_BYTES = 32;
const HTTP_OK = 200;
/** A `/hello` answer is a small JSON object; anything bigger is not a proof. */
const HELLO_MAX_BYTES = 4 * 1024;

export type ProofResult =
  | { readonly kind: "ok"; readonly address: string }
  | { readonly kind: "mismatch" }
  | { readonly kind: "unreachable" }
  /** Another host id answered: this address now belongs to another Mac (no longer trusted, Task 8 fix round 1 M3). */
  | { readonly kind: "foreign" }
  | { readonly kind: "clock-skew"; readonly address: string }
  /** Reached, but the host dropped the Noise handshake (it does not hold this static, or it is another key). */
  | { readonly kind: "noise-refused" };

export const pinKeyOf = (hostPub: string): KeyObject => createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: hostPub }, format: "jwk" });

/** One GET over an already-dialed socket: status, `Date` and a bounded body. */
const getOver = (socket: Duplex, route: RemoteRoute, path: string): Promise<{ status: number; date: string | undefined; body: string }> =>
  new Promise((resolve, reject) => {
    const req = httpRequest({
      method: "GET",
      host: route.address,
      port: route.port,
      path,
      createConnection: (() => socket) as unknown as ClientRequestArgs["createConnection"],
      timeout: REMOTE_DIAL_TIMEOUT_MS,
    });
    req.once("timeout", () => req.destroy(new DialError({ reason: "timeout" })));
    req.once("error", reject);
    req.once("response", (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > HELLO_MAX_BYTES) req.destroy(new DialError({ reason: "refused" }));
        else chunks.push(c);
      });
      res.once("end", () => resolve({ status: res.statusCode ?? 0, date: res.headers.date, body: Buffer.concat(chunks).toString("utf8") }));
      res.once("error", reject);
    });
    req.end();
  });

/** The host's proof at `route`, on a connection of its own. */
export const proveHost = async (o: {
  readonly dialer: RemoteDialerShape;
  readonly route: RemoteRoute;
  readonly hostId: string;
  readonly pin: KeyObject;
  readonly now: () => number;
  readonly secure?: Secure | undefined;
}): Promise<ProofResult> => {
  let socket: Duplex;
  try {
    socket = await dialDetached(o.dialer, o.route);
  } catch {
    return { kind: "unreachable" };
  }
  const address = (socket as Socket).remoteAddress ?? o.route.address;
  if (o.secure !== undefined) {
    try {
      socket = await o.secure(socket);
    } catch (e) {
      return e instanceof NoiseRefused ? { kind: "noise-refused" } : { kind: "unreachable" };
    }
  }
  const c = randomBytes(CHALLENGE_BYTES).toString(B64URL);
  try {
    const answer = await getOver(socket, o.route, `${HELLO_PATH}?${HELLO_CHALLENGE_PARAM}=${c}`);
    if (answer.status !== HTTP_OK) return { kind: "unreachable" };
    const json = JSON.parse(answer.body) as { hostId?: unknown; sig?: unknown };
    // Another host id at this address: a stale address, not this host's identity.
    if (json.hostId !== o.hostId) return { kind: "foreign" };
    if (typeof json.sig !== "string" || !verify(null, hostProofPayload(o.hostId, c), o.pin, Buffer.from(json.sig, B64URL))) return { kind: "mismatch" };
    const hostNow = answer.date === undefined ? Number.NaN : Date.parse(answer.date);
    if (Number.isFinite(hostNow) && Math.abs(hostNow - o.now()) > REMOTE_TS_SKEW_MS) return { kind: "clock-skew", address };
    return { kind: "ok", address };
  } catch {
    return { kind: "unreachable" };
  } finally {
    socket.destroy();
  }
};

export class IdentityChanged extends Error {}
export class ClockSkew extends Error {}

/**
 * A new connection to the host, proven first, dialed to the proven literal address. Tries each
 * route in turn. Throws `IdentityChanged` when no address worked and a trusted one answered with
 * this host id and a failing proof; `ClockSkew` when the host was reached but the clocks differ; a `DialError`
 * otherwise (transient).
 */
export const provenConnection = async (o: {
  readonly dialer: RemoteDialerShape;
  readonly routes: readonly RemoteRoute[];
  readonly hostId: string;
  readonly pin: KeyObject;
  readonly now: () => number;
  /** The addresses this host proved before: a failing proof there is final (see the rule above). */
  readonly trusted: (route: RemoteRoute) => boolean;
  /** An address that answered with another host id (it was reassigned): the caller stops trusting it. */
  readonly onForeign?: (route: RemoteRoute) => void;
  readonly secure?: Secure | undefined;
}): Promise<{ readonly socket: Duplex; readonly route: RemoteRoute; readonly proven: RemoteRoute }> => {
  let mismatched = false;
  let skewed = false;
  let refused = false;
  for (const route of o.routes) {
    const proof = await proveHost({ ...o, route });
    if (proof.kind === "mismatch") {
      if (o.trusted(route)) mismatched = true;
      continue;
    }
    if (proof.kind === "clock-skew") {
      skewed = true;
      continue;
    }
    if (proof.kind === "foreign") {
      o.onForeign?.(route);
      continue;
    }
    if (proof.kind === "noise-refused") {
      refused = true;
      continue;
    }
    if (proof.kind === "unreachable") continue;
    // The literal the proof reached keeps the route's kind (a MagicDNS name proves at a tailnet literal).
    // A relay route keeps its host id (the room); its "address" is the relay itself.
    const proven: RemoteRoute = route.kind === "relay" ? route : { kind: route.kind, address: proof.address, port: route.port };
    try {
      const dialed = await dialDetached(o.dialer, proven);
      const socket = o.secure === undefined ? dialed : await o.secure(dialed);
      return { socket, route, proven };
    } catch (e) {
      // The proven address went away between the proof and the dial: the next route.
      if (e instanceof NoiseRefused) refused = true;
    }
  }
  if (mismatched) throw new IdentityChanged();
  if (skewed) throw new ClockSkew();
  if (refused) throw new NoiseRefused("the host refused the handshake");
  throw new DialError({ reason: "unresolved" });
};
