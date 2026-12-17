/*
 * The relay protocol (AFT-546), independent of where the relay runs: a Durable Object on the auth
 * Worker is one thin host of it, the standalone Node service (`node.ts`) another. Both run
 * `room.ts`; only the sockets and the clock differ.
 *
 * One room per host Mac, at `GET <relay>/relay/<hostId>` (a WebSocket upgrade):
 *
 * - The Mac opens its **control** socket with a host ticket (`?ticket=`). It stays open and idle
 *   (hibernating, on the Durable Object); a newer control socket replaces the older one.
 * - A device opens a **client** socket with a client ticket. The room answers on the control socket
 *   `{"t":"open","sid","key"}` and the Mac opens a **data** socket with `?sid=&key=` (no ticket: the
 *   key, handed over the Mac's admitted control socket, is the proof). The room then tells the
 *   client `{"t":"ready"}` and from there forwards binary messages between the two, untouched.
 * - Every byte forwarded is Noise IK ciphertext the two ends made: the relay holds no key, reads
 *   nothing and stores nothing but presence (who is connected) and the pending rendezvous.
 *
 * Tickets are short-lived ES256 JWTs the auth Worker signs (`typ` below, `aud` naming the room's
 * host), minted only for a trusted device: the Mac's own account, or an account the Mac has listed
 * as paired or invited (see the Worker's `/relay/ticket`). Anything without one is closed at once.
 */

/** Rooms live at `<relay origin>/relay/<hostId>`. */
export const RELAY_PATH_PREFIX = "/relay/";
export const RELAY_TICKET_TYP = "aftermath-relay+jwt";
export const RELAY_AUDIENCE_PREFIX = "aftermath-relay:";
/** A ticket only opens a socket: it is checked at the upgrade, so a minute is plenty. */
export const RELAY_TICKET_TTL_S = 60;
/** Host ids, as the directory accepts them. */
export const RELAY_HOST_ID = /^[A-Za-z0-9_-]{8,128}$/;
export const RELAY_SID = /^[A-Za-z0-9_-]{16,64}$/;
/** A data socket's one-time key (32 random bytes, base64url). */
export const RELAY_KEY = /^[A-Za-z0-9_-]{43}$/;

/** The host id of a room path segment (still percent-encoded); null for a bad escape or a malformed id. Never throws. */
export const relayHostIdOf = (segment: string): string | null => {
  try {
    const id = decodeURIComponent(segment);
    return RELAY_HOST_ID.test(id) ? id : null;
  } catch {
    return null;
  }
};

export type RelayRole = "host" | "client";

/** What a verified ticket says. */
export interface RelayTicket {
  /** The account it was minted for. */
  readonly sub: string;
  readonly hostId: string;
  readonly role: RelayRole;
  readonly exp: number;
}

/** Relay → control socket: a device waits; open a data socket with this `sid` and `key`. */
export interface OpenMessage {
  readonly t: "open";
  readonly sid: string;
  readonly key: string;
}
/**
 * Relay → client: the Mac's data socket is paired; binary may flow both ways. `signal: true` (AFT-551)
 * says this room also forwards `signal` text between the two ends; a room without it closes a
 * session that sends text, so a device sends `signal` only after a `ready` that says so.
 */
export interface ReadyMessage {
  readonly t: "ready";
  readonly signal?: boolean;
}
/** Control → relay: the Mac will not take this device (closes it). */
export interface RefuseMessage {
  readonly t: "refuse";
  readonly sid: string;
}
/**
 * Client ⇄ data socket, as text (AFT-551): the direct path's candidate exchange. The room forwards
 * it to the paired other end untouched (at most `RELAY_MAX_SIGNAL` bytes); what `d` says is the two
 * ends' business (`packages/server/src/remote/direct/`). It carries addresses and a path token, never keys.
 */
export interface SignalMessage {
  readonly t: "signal";
  readonly d: unknown;
}
export type RelayMessage = OpenMessage | ReadyMessage | RefuseMessage | SignalMessage;

/** The largest `signal` message the room forwards. */
export const RELAY_MAX_SIGNAL = 4 * 1024;
/** `signal` messages one socket of a session may send (the exchange needs one each way); one more ends the session. */
export const RELAY_MAX_SIGNALS = 2;

/** WebSocket close codes the room uses (4000–4999: application). */
export const RELAY_CLOSE = {
  /** No ticket, a bad or expired one, another room's, or a wrong data key. */
  stranger: 4401,
  /** A client came while the Mac's control socket is not connected. */
  hostOffline: 4404,
  /** A client waited longer than `RELAY_PAIR_TIMEOUT_MS` for the Mac. */
  timeout: 4408,
  /** A newer control socket took over. */
  replaced: 4409,
  /** The other end of a paired session closed. */
  peerGone: 4410,
  /** The Mac refused the device. */
  refused: 4403,
  /** The connection carried more than `RELAY_CONNECTION_BYTE_CAP`. */
  byteCap: 4413,
  /** A message larger than `RELAY_MAX_MESSAGE`, text on a data path other than a `signal`, or binary before `ready`. */
  protocol: 4400,
  /** Too many sessions in this room, or too many connects for this account. */
  busy: 4429,
} as const;

/** Sessions (paired or waiting) one room holds at once. */
export const RELAY_MAX_SESSIONS = 32;
/** A waiting client is dropped when the Mac has not paired it within this long. */
export const RELAY_PAIR_TIMEOUT_MS = 15 * 1000;
/** The largest WebSocket message the room forwards (a coalesced batch is at most `RELAY_COALESCE_MAX_BYTES`). */
export const RELAY_MAX_MESSAGE = 128 * 1024;
/**
 * Bytes one side of a session may send (each direction is counted on its own sending socket, so a
 * session carries at most twice this) before the room ends it; the device reconnects.
 */
export const RELAY_CONNECTION_BYTE_CAP = 1024 * 1024 * 1024;
/** Connects one account may make to the standalone relay per minute (the Worker limits ticket minting instead). */
export const RELAY_CONNECTS_PER_ACCOUNT_PER_MINUTE = 60;

/**
 * Senders batch outgoing frames for this long before one WebSocket message (`coalesce.ts`): a
 * Durable Object bills each incoming message (at 20:1), and a stream of agent tokens would
 * otherwise send one message per token.
 */
export const RELAY_COALESCE_MS = 40;
/** A batch is sent at once when it reaches this size. */
export const RELAY_COALESCE_MAX_BYTES = 64 * 1024;

export const parseRelayMessage = (text: string): RelayMessage | null => {
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value !== "object" || value === null) return null;
    const m = value as Record<string, unknown>;
    if (m.t === "ready") return m.signal === true ? { t: "ready", signal: true } : { t: "ready" };
    if (m.t === "signal" && "d" in m) return { t: "signal", d: m.d };
    if (m.t === "open" && typeof m.sid === "string" && typeof m.key === "string") return { t: "open", sid: m.sid, key: m.key };
    if (m.t === "refuse" && typeof m.sid === "string") return { t: "refuse", sid: m.sid };
    return null;
  } catch {
    return null;
  }
};

/** The room URL for `hostId` under a relay origin (`https://…` or `wss://…`), as a WebSocket URL. */
export const relayRoomUrl = (relayUrl: string, hostId: string, query: Record<string, string>): string => {
  const url = new URL(relayUrl);
  url.protocol = url.protocol === "http:" || url.protocol === "ws:" ? "ws:" : "wss:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${RELAY_PATH_PREFIX}${encodeURIComponent(hostId)}`;
  url.search = new URLSearchParams(query).toString();
  return url.toString();
};
