import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { DbError } from "./errors.js";
import { Glance, LivePrefs } from "./glance.js";

/*
 * Push to the iPhone (iPhone spec §6, §8, milestone M4). Browser-safe: Schema only. The host Mac
 * sends to APNs itself with the owner's .p8 key; the alert Apple sees is a fixed placeholder, and the
 * real text travels sealed in `e` (the push envelope, `PushPlaintext` below) for the phone's
 * Notification Service Extension to open. `/rpc-once` is how a notification's Approve / Deny reaches
 * the host without opening the app.
 */

/** Metrics 2: `board-report`: the daily board report's headline and summary (owner devices only, the cards switch). */
export const PUSH_KINDS = ["approval", "approval-resolved", "turn-finished", "turn-failed", "card-stuck", "board-report"] as const;
export const PushKind = Schema.Literals(PUSH_KINDS);
export type PushKind = typeof PushKind.Type;

/** Which APNs gateway a registration belongs to (a debug build gets sandbox tokens). */
export const PUSH_ENVS = ["sandbox", "production"] as const;
export const PushEnv = Schema.Literals(PUSH_ENVS);
export type PushEnv = typeof PushEnv.Type;

/** An APNs device token: hex, 32 bytes today; a little room for Apple to grow it. */
export const APNS_TOKEN_PATTERN = /^[0-9a-fA-F]{64,200}$/;
export const ApnsToken = Schema.String.check(Schema.isPattern(APNS_TOKEN_PATTERN));

/** A Live Activity's token: hex, longer than a device's. */
export const LIVE_TOKEN_PATTERN = /^[0-9a-fA-F]{64,512}$/;
export const LiveToken = Schema.String.check(Schema.isPattern(LIVE_TOKEN_PATTERN));

/** The envelope's plaintext version. */
export const PUSH_PLAINTEXT_VERSION = 1;

/** What only the phone reads (AES-256-GCM with the device's push key, AAD = the device id). */
export const PushPlaintext = Schema.Struct({
  v: Schema.Literal(PUSH_PLAINTEXT_VERSION),
  kind: PushKind,
  hostId: Schema.String,
  hostName: Schema.String,
  projectName: Schema.optionalKey(Schema.String),
  threadId: Schema.optionalKey(Schema.String),
  threadTitle: Schema.optionalKey(Schema.String),
  cardId: Schema.optionalKey(Schema.String),
  /** An approval's request id: Approve / Deny answer it through `/rpc-once`. */
  requestId: Schema.optionalKey(Schema.String),
  /**
   * An approval that is a question (`AskUserQuestion`) or a plan (`ExitPlanMode`): it needs the
   * app, so the phone shows it without Approve / Deny (a bare approve would skip the question).
   */
  asks: Schema.optionalKey(Schema.Literals(["question", "plan"])),
  title: Schema.String,
  body: Schema.String,
  /** Epoch ms the host made it. */
  ts: Schema.Number,
  /** What runs on the host now, for the phone's widgets; left out when there is no room. */
  glance: Schema.optionalKey(Glance),
});
export type PushPlaintext = typeof PushPlaintext.Type;

/** Per-device switches, all on by default (spec §6.5). */
export const PushPrefs = Schema.Struct({ approvals: Schema.Boolean, turns: Schema.Boolean, cards: Schema.Boolean });
export type PushPrefs = typeof PushPrefs.Type;
export const PUSH_PREFS_DEFAULT: PushPrefs = { approvals: true, turns: true, cards: true };

/** What the phone's settings and the host's own Settings show about push on this host. */
export const ApnsStatus = Schema.Struct({
  /** The owner's APNs key is set (the host sends with it). */
  configured: Schema.Boolean,
  keyId: Schema.NullOr(Schema.String),
  teamId: Schema.NullOr(Schema.String),
  /** The app's bundle id (the APNs topic). */
  bundleId: Schema.String,
  /** The host's own Settings only: phones registered for push (never their tokens). */
  registered: Schema.Number,
  /** The names of the owner's own phones among them. Absent from an older server. */
  phones: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Signed in to an account: pushes go through the account's auth Worker (no key needed here). */
  relay: Schema.optional(Schema.Boolean),
});
export type ApnsStatus = typeof ApnsStatus.Type;

/** A Key ID and a Team ID are ten upper-case letters or digits. */
export const APNS_ID_PATTERN = /^[A-Z0-9]{10}$/;
/** A .p8 file is a few hundred bytes; anything past this is not one. */
export const APNS_P8_MAX = 4096;

/** `SetApnsKey` refused the key: a malformed id, or a .p8 that is not a P-256 private key. */
export class ApnsKeyInvalid extends Schema.TaggedError<ApnsKeyInvalid>()("ApnsKeyInvalid", {
  reason: Schema.Literals(["key-id", "team-id", "p8"]),
}) {}

/** A push RPC from a caller that is not a paired device (this Mac's own window has no registration). */
export class PushNotADevice extends Schema.TaggedError<PushNotADevice>()("PushNotADevice", {}) {}

/** The data key is missing (the standalone server): nothing can be sealed, so no APNs key. */
export class PushUnavailable extends Schema.TaggedError<PushUnavailable>()("PushUnavailable", {}) {}

export const PushRpcs = RpcGroup.make(
  /** The caller's own registration (`open`): a new token replaces the old one. */
  Rpc.make("RegisterPush", { payload: { token: ApnsToken, env: PushEnv }, error: Schema.Union([PushNotADevice, DbError]) }),
  Rpc.make("UnregisterPush", { payload: {}, error: Schema.Union([PushNotADevice, DbError]) }),
  Rpc.make("SetPushPrefs", { payload: { prefs: PushPrefs }, error: Schema.Union([PushNotADevice, DbError]) }),
  /** The caller's switches and whether this host can send at all (`configured`). */
  Rpc.make("GetPushPrefs", {
    payload: {},
    success: Schema.Struct({ prefs: PushPrefs, registered: Schema.Boolean, configured: Schema.Boolean, /** Absent from an older host. */ live: Schema.optionalKey(LivePrefs) }),
    error: Schema.Union([PushNotADevice, DbError]),
  }),
  /**
   * The caller's Live Activity: `startToken` lets the host start one, `token` changes the one that
   * shows (null: it is gone). Only what is given changes.
   */
  Rpc.make("SetLiveActivity", {
    payload: { startToken: Schema.optionalKey(LiveToken), token: Schema.optionalKey(Schema.NullOr(LiveToken)), prefs: Schema.optionalKey(LivePrefs) },
    error: Schema.Union([PushNotADevice, DbError]),
  }),
  /** What runs on this host now, as the caller may see it. */
  Rpc.make("ReadGlance", { payload: {}, success: Schema.NullOr(Glance), error: Schema.Union([PushNotADevice, DbError]) }),
  /** Host-only: the owner's APNs key, sealed at rest. */
  Rpc.make("SetApnsKey", {
    payload: { keyId: Schema.String, teamId: Schema.String, p8: Schema.String.check(Schema.isMaxLength(APNS_P8_MAX)) },
    error: Schema.Union([ApnsKeyInvalid, PushUnavailable, DbError]),
  }),
  Rpc.make("ClearApnsKey", { payload: {}, error: DbError }),
  Rpc.make("GetApnsStatus", { payload: {}, success: ApnsStatus, error: DbError }),
);

// ---------------------------------------------------------------- APNs

export const APNS_HOSTS: Readonly<Record<PushEnv, string>> = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};
/** Apple accepts a provider token for an hour and refuses a new one more often than every 20 min. */
export const APNS_JWT_TTL_MS = 40 * 60_000;
/** The app's bundle id (the APNs topic); `AFTERMATH_IOS_BUNDLE_ID` overrides it for forks. */
export const IOS_BUNDLE_ID_DEFAULT = "co.getaftermath.ios";
/** APNs refuses a payload over 4 KB; bodies are cut to stay under it. */
export const APNS_PAYLOAD_MAX = 4096;
/** The plaintext's title and body are cut to these before sealing. */
export const PUSH_TITLE_MAX = 120;
export const PUSH_BODY_MAX = 600;
/** The `apns-collapse-id` is at most 64 bytes; ours is a 32-char hash. */
export const PUSH_COLLAPSE_ID_CHARS = 32;
/** `aps.thread-id`: a 16-char hash of host and thread. */
export const PUSH_THREAD_ID_CHARS = 16;
/** Notification categories the phone registers. */
export const PUSH_CATEGORY = { approval: "APPROVAL", turn: "TURN" } as const;
/** The approval category's actions. */
export const PUSH_ACTION = { approve: "APPROVE", deny: "DENY" } as const;

// ---------------------------------------------------------------- /rpc-once

/** A notification action's one signed RPC (spec §6.4), over plain HTTP. */
export const RPC_ONCE_PATH = "/rpc-once";
export const RPC_ONCE_BODY_MAX = 16 * 1024;
/**
 * `POST /rpc-once?b=<base64url SHA-256 of the body>`: the request signature covers the path and
 * query only, so the body's digest goes there and the host checks it (a Deny can't become an Approve).
 */
export const RPC_ONCE_DIGEST_PARAM = "b";
/**
 * The tags `/rpc-once` serves, for a notification's and a Live Activity's buttons; `RespondToApproval`
 * only with `approve` or `deny` (never approve-always). `AnswerQuestion` names an offered answer by its
 * place; `TryAgain` goes on after a failed turn; `SetLiveActivity` is the phone's new activity token.
 */
export const RPC_ONCE_TAGS = ["RespondToApproval", "AnswerQuestion", "InterruptTurn", "TryAgain", "SetLiveActivity"] as const;
/** The Live Activity's type on the phone, and what its topic adds to the bundle id. */
export const LIVE_ATTRIBUTES_TYPE = "ThreadsAttributes";
export const LIVE_TOPIC_SUFFIX = ".push-type.liveactivity";
export const RPC_ONCE_DECISIONS = ["approve", "deny"] as const;
/** `/rpc-once`'s refusal tags beyond the RPC's own (`ApprovalNotPending`, `NotFound`, …). */
export const RPC_ONCE_REFUSED = "RpcOnceRefused";

// ---------------------------------------------------------------- copy

/** Plan-chosen copy (owner may reword); the spec's examples are kept exactly. */
export const PUSH_COPY = {
  // what Apple sees (spec §6.3, exact)
  placeholderTitle: "Aftermath",
  placeholderBody: "New activity",
  // the sealed text
  needsApproval: "Needs approval: {what}",
  needsAnswer: "Asks you a question",
  needsPlan: "Wants you to review its plan",
  answered: "Answered",
  turnFinished: "Turn finished",
  turnFailed: "Turn failed",
  cardStuck: "Card stuck: {title} · needs you",
  // host Settings → Remote access → iPhone notifications
  sectionTitle: "iPhone notifications",
  sectionNote: "Your iPhone gets notifications from this Mac through Apple's push service. Paste an APNs key (.p8) from your Apple Developer account. Apple sees only encrypted text.",
  keyIdLabel: "Key ID",
  teamIdLabel: "Team ID",
  p8Label: "Key (.p8)",
  p8Placeholder: "Paste the contents of AuthKey_<Key ID>.p8",
  save: "Save key",
  clear: "Remove key",
  configured: "Key {keyId} is set · {count} iPhone(s) registered",
  notConfigured: "No key: iPhones paired with this Mac get no notifications.",
  /** Signed in, no key: pushes go through the account's auth Worker (AFT-552). */
  relayed: "Through your Aftermath account · {count} iPhone(s) registered",
  invalidKeyId: "The Key ID is 10 letters or digits.",
  invalidTeamId: "The Team ID is 10 letters or digits.",
  invalidP8: "That is not an APNs key (.p8).",
  unavailable: "This Mac can't store keys right now.",
  saveFailed: "Could not save the key. Try again.",
} as const;
