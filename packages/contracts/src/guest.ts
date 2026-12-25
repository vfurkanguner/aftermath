import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { DbError, NotFound } from "./errors.js";

/*
 * Cloud 4c: per-chat guest links. The chat's owner
 * makes a link for ONE chat. The first browser that opens it is bound to it (a browser secret the
 * host keeps only as a hash); every other browser is refused. A link expires (the owner picks how
 * long, 24 h by default) and can be revoked. A guest has no account.
 *
 * A guest reads the chat's messages (the people's messages and the agent's replies) and nothing
 * else: no diffs, files, tool calls, approvals, terminals, attachments, other chats or the board.
 * A guest's message is held: the owner sees it with Send / Dismiss, and only Send makes it a turn,
 * attributed "guest via <owner>".
 *
 * The access guard knows a third kind of caller, `Guest`: it is refused every tag except
 * `GUEST_TAGS` (`guestMayCall`), whatever the tag's `REMOTE_ACCESS` class says.
 */

/** Default link lifetime: 24 h. */
export const GUEST_LINK_DEFAULT_HOURS = 24;
/** The lifetimes the owner picks from (hours). */
export const GUEST_LINK_HOURS = [1, 24, 24 * 7] as const;
/** The longest a link may live (hours). */
export const GUEST_LINK_MAX_HOURS = 24 * 30;
/** The longest message a guest may propose (characters). */
export const GUEST_MESSAGE_MAX_CHARS = 8000;
/** How many held messages one link may have waiting at once. */
export const GUEST_HELD_MAX = 20;

/** The path the guest's browser opens (`/guest/<token>`), and the guest's RPC socket and claim. */
export const GUEST_PATH_PREFIX = "/guest";
export const GUEST_CLAIM_PATH = "/guest-api/claim";
export const GUEST_RPC_PATH = "/guest-api/rpc";
/** The page's own files (`apps/web/dist/guest`): the same for every link, nothing of the chat or the host. */
export const GUEST_ASSETS_PATH = "/guest-assets";
/** The cookie that carries the bound browser's secret. */
export const GUEST_COOKIE = "aftermath_guest";

/** The two tags a guest may call: read the chat, propose a message. */
export const GUEST_TAGS: ReadonlySet<string> = new Set(["GuestReadChat", "GuestProposeMessage"]);
export const guestMayCall = (tag: string): boolean => GUEST_TAGS.has(tag);

/** Exact copy. */
export const GUEST_COPY = {
  attribution: "guest via {owner}",
  heldTitle: "Guest message",
  send: "Send",
  dismiss: "Dismiss",
  createLink: "Share with a guest",
  revoke: "Revoke",
  expired: "This guest link has expired or was revoked.",
  otherBrowser: "This guest link is already open in another browser.",
  waiting: "Sent to the owner. It is posted when they accept it.",
  unreachable: "No other device can reach this Mac yet. Turn on Remote access in Settings to share this link.",
  unreachableSameUser:
    "Guests can reach this Mac only over Tailscale, where \"Only my Tailscale devices\" refuses them. Turn that off, or reach the local network too, in Settings › Remote access to share this link.",
  unreachableHost: "Guest links are not available on this host yet.",
  thisMacOnly: "This Mac only",
} as const;
export const guestAttribution = (owner: string): string => GUEST_COPY.attribution.replace("{owner}", owner);

export const GuestLink = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
  revokedAt: Schema.NullOr(Schema.Number),
  /** A browser opened it (and so it is bound to that browser). */
  bound: Schema.Boolean,
});
export type GuestLink = typeof GuestLink.Type;

/**
 * Why a new guest link has no URL another device opens: remote access is off (no route at all),
 * the only routes are tailnet ones that "Only my Tailscale devices" refuses a guest on, or the host
 * (a cloud or own server) serves no route a guest's browser reaches.
 */
export const GUEST_UNREACHABLE = ["remote-off", "same-user-only", "host"] as const;
export type GuestUnreachable = (typeof GUEST_UNREACHABLE)[number];
export const guestUnreachableCopy = (reason: GuestUnreachable): string =>
  reason === "host" ? GUEST_COPY.unreachableHost : reason === "same-user-only" ? GUEST_COPY.unreachableSameUser : GUEST_COPY.unreachable;

/**
 * What `CreateGuestLink` answers: the link, its secret token (shown once; the host keeps a hash),
 * and the URLs a guest on another device opens it at, built by the host that owns the chat from
 * the addresses its listener answers on (LAN, then tailnet). Empty when none is reachable (remote
 * access off, ...): `unreachable` says why, so the owner is told what to do.
 */
export const CreatedGuestLink = Schema.Struct({
  link: GuestLink,
  token: Schema.String,
  urls: Schema.Array(Schema.String),
  unreachable: Schema.NullOr(Schema.Literals(GUEST_UNREACHABLE)),
});
export type CreatedGuestLink = typeof CreatedGuestLink.Type;

export const HELD_STATES = ["held", "sent", "dismissed"] as const;
export const HeldGuestMessage = Schema.Struct({
  id: Schema.String,
  linkId: Schema.String,
  threadId: Schema.String,
  text: Schema.String,
  createdAt: Schema.Number,
  state: Schema.Literals(HELD_STATES),
});
export type HeldGuestMessage = typeof HeldGuestMessage.Type;

/** One line of the chat as a guest sees it: text only. */
export const GuestChatLine = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
});
export type GuestChatLine = typeof GuestChatLine.Type;

export const GuestChat = Schema.Struct({
  title: Schema.String,
  lines: Schema.Array(GuestChatLine),
  /** The guest's own proposals still waiting for the owner. */
  waiting: Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String })),
  expiresAt: Schema.Number,
});
export type GuestChat = typeof GuestChat.Type;

export class GuestMessageRejected extends Schema.TaggedError<GuestMessageRejected>()("GuestMessageRejected", {
  reason: Schema.Literals(["empty", "too-long", "too-many"]),
}) {}

export const GuestRpcs = RpcGroup.make(
  /** The owner makes a guest link for one chat; `hours` defaults to 24 (at most `GUEST_LINK_MAX_HOURS`). */
  Rpc.make("CreateGuestLink", {
    payload: { threadId: Schema.String, hours: Schema.optionalKey(Schema.Number) },
    success: CreatedGuestLink,
    error: Schema.Union([NotFound, DbError]),
  }),
  /** The chat's links (live and ended). */
  Rpc.make("ListGuestLinks", {
    payload: { threadId: Schema.String },
    success: Schema.Array(GuestLink),
    error: Schema.Union([NotFound, DbError]),
  }),
  /** Ends a link at once; its browser's next call is refused. */
  Rpc.make("RevokeGuestLink", { payload: { linkId: Schema.String }, success: Schema.Void, error: Schema.Union([NotFound, DbError]) }),
  /** The chat's held guest messages (state `held` only). */
  Rpc.make("ListHeldGuestMessages", {
    payload: { threadId: Schema.String },
    success: Schema.Array(HeldGuestMessage),
    error: Schema.Union([NotFound, DbError]),
  }),
  /** The owner's Send: the held message becomes a turn, attributed "guest via <owner>". */
  Rpc.make("SendGuestMessage", { payload: { id: Schema.String }, success: Schema.Void, error: Schema.Union([NotFound, DbError]) }),
  /** The owner's Dismiss: the held message is dropped. */
  Rpc.make("DismissGuestMessage", { payload: { id: Schema.String }, success: Schema.Void, error: Schema.Union([NotFound, DbError]) }),
  /** Guest only: the bound chat's messages (text only). Any other caller: `NotFound`. */
  Rpc.make("GuestReadChat", { payload: {}, success: GuestChat, error: Schema.Union([NotFound, DbError]) }),
  /** Guest only: propose a message; it waits for the owner's Send. */
  Rpc.make("GuestProposeMessage", {
    payload: { text: Schema.String },
    success: HeldGuestMessage,
    error: Schema.Union([NotFound, DbError, GuestMessageRejected]),
  }),
);
