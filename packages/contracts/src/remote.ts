import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { DbError } from "./errors.js";

/*
 * Remote access (remote-access spec, "Host identity and the LAN listener", "Signed connections",
 * "Pairing protocol"). Browser-safe: Schema and constants only. Every number and wire string of the
 * spec lives here, named. The LAN listener is plain HTTP/WS (owner: "Yerel ağda şifresiz bağlantı
 * olur."); what keeps a sniffer out is the Ed25519 signature on every request and upgrade.
 */

// ---------------------------------------------------------------- values (spec)

/** A signed request's `Aftermath-Ts` may differ from the host's clock by at most this much. */
export const REMOTE_TS_SKEW_MS = 30 * 1000;
/** A request nonce is remembered (and refused again) for this long. */
export const REMOTE_NONCE_TTL_MS = 60 * 1000;
/** LAN caps: unauthenticated requests (connections not yet authenticated) in flight at once. */
export const LAN_UNAUTH_IN_FLIGHT_MAX = 16;
/** LAN caps: a request's headers must arrive within this long. */
export const LAN_HEADER_TIMEOUT_MS = 5 * 1000;
/** LAN caps: sockets one paired device may hold open at once. */
export const LAN_SOCKETS_PER_DEVICE = 8;
/** A revoke, an ungrant or a sign-out reaches live sockets and the advert within this long. */
export const REMOTE_REVOKE_REACH_MS = 1000;
/** A host on the same LAN is discovered within this long. */
export const REMOTE_DISCOVERY_MS = 3 * 1000;
/** The pairing window (Task 5): open this long, one pending request, closed by 3 refusals. */
export const PAIRING_WINDOW_MS = 2 * 60 * 1000;
export const PAIRING_PENDING_MAX = 1;
export const PAIRING_REFUSALS_MAX = 3;
/** `hostId`: this many random bits, base32 (RFC 4648 alphabet, lower case, unpadded). */
export const HOST_ID_BITS = 128;
/** A request nonce: this many random bits (base64url on the wire). */
export const REMOTE_NONCE_BITS = 128;
/** The `/hello` challenge (`c`): 1..this many characters. */
export const HELLO_CHALLENGE_MAX = 256;
/** The production LAN bind (all interfaces); the port is chosen once and persisted. */
export const LAN_BIND_HOST = "0.0.0.0";

// ---------------------------------------------------------------- wire strings (spec, exact)

export const HOST_PROOF_CONTEXT = "aftermath-host-v1";
export const REQUEST_SIG_CONTEXT = "aftermath-req-v1";
export const PAIR_CONTEXT = "aftermath-pair-v1";
/** The fields of a signed payload are joined by this (the spec's `‖`). */
export const REMOTE_FIELD_SEPARATOR = "\n";
export const HEADER_DEVICE = "Aftermath-Device";
export const HEADER_TS = "Aftermath-Ts";
export const HEADER_NONCE = "Aftermath-Nonce";
export const HEADER_SIG = "Aftermath-Sig";
/** `GET /hello?c=<clientChallenge>` → `{ hostId, sig }`: the host proves its key first. */
export const HELLO_PATH = "/hello";
export const HELLO_CHALLENGE_PARAM = "c";
/** The pairing WebSocket (Task 5); unsigned, served only while the owner holds the window open. */
export const PAIR_PATH = "/pair";
/** Bonjour: the service type and the TXT record, exactly `v=1` and `id=<hostId>`. */
export const BONJOUR_SERVICE_TYPE = "_aftermath._tcp";
export const BONJOUR_TXT_VERSION = "1";

// ---------------------------------------------------------------- copy

/** Plan-chosen copy (owner may reword). */
export const REMOTE_COPY = {
  signInFirst: "Sign in to turn on remote access",
} as const;

// ---------------------------------------------------------------- schemas

/**
 * A pairing request waiting for the host owner (Task 5 fills it): the account as the client states
 * it, whether Google verified it, the class, the device and the comparison code.
 */
export const PairingRequest = Schema.Struct({
  id: Schema.String,
  accountName: Schema.String,
  email: Schema.NullOr(Schema.String),
  verified: Schema.Boolean,
  kind: Schema.Literals(["owner", "person"]),
  deviceName: Schema.String,
  code: Schema.String,
});
export type PairingRequest = typeof PairingRequest.Type;

export const RemoteConnected = Schema.Struct({
  accountId: Schema.String,
  name: Schema.String,
  deviceName: Schema.String,
});
export type RemoteConnected = typeof RemoteConnected.Type;

/**
 * The host side of remote access, for its owner's Settings. `hostId`, `hostPub` and `port` exist
 * once the identity was made (the first On) and stay while Off; `hostPub` is the host's Ed25519
 * public key (raw 32 bytes, base64url), the key `/hello` proofs verify against.
 */
export const RemoteHostState = Schema.Struct({
  on: Schema.Boolean,
  hostId: Schema.NullOr(Schema.String),
  hostPub: Schema.NullOr(Schema.String),
  port: Schema.NullOr(Schema.Number),
  hostName: Schema.String,
  pairing: Schema.NullOr(Schema.Struct({ closesAt: Schema.Number, pending: Schema.NullOr(PairingRequest) })),
  connected: Schema.Array(RemoteConnected),
});
export type RemoteHostState = typeof RemoteHostState.Type;

/** Remote access needs this Mac's owner signed in. */
export class NotSignedIn extends Schema.TaggedError<NotSignedIn>()("NotSignedIn", {}) {}

/**
 * Remote access could not start: no Keychain data key to seal the host key with (the standalone
 * server), or the LAN port could not be bound.
 */
export const REMOTE_UNAVAILABLE_REASONS = ["no-keychain", "listen-failed"] as const;
export class RemoteUnavailable extends Schema.TaggedError<RemoteUnavailable>()("RemoteUnavailable", {
  reason: Schema.Literals(REMOTE_UNAVAILABLE_REASONS),
}) {}

/** Host-only (access management): served on the loopback app, never to a remote caller. */
export const RemoteRpcs = RpcGroup.make(
  /** Turns the LAN listener and the advert on or off; On needs the owner signed in. */
  Rpc.make("SetRemoteAccess", {
    payload: { on: Schema.Boolean },
    error: Schema.Union([NotSignedIn, RemoteUnavailable, DbError]),
  }),
  /** Emits at once, then on every change. */
  Rpc.make("WatchRemoteHost", { payload: {}, success: RemoteHostState, error: DbError, stream: true }),
);
