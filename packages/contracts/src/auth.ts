import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { DbError } from "./errors.js";

/*
 * Sign-in (remote-access spec, "Sign-in (each Mac)"). Browser-safe: Schema only. Better Auth lives
 * in the server, on the loopback listener; the ceremony runs in the system browser. The renderer
 * starts an attempt, hands its URL to the desktop main (`openAuthUrl`) and learns the outcome from
 * `AuthState` (who is signed in: never a token) and `AuthAttempt` (whether an attempt is open or
 * did not finish). Nothing here ever carries a session token, an ID token or an attempt id, except
 * `AuthStart`'s URL, which only the renderer and the main see.
 */

/** A sign-in attempt lives this long; an attempt not finished by then binds nothing. */
export const AUTH_ATTEMPT_TTL_MS = 10 * 60 * 1000;
/**
 * Better Auth's session lifetime: the longest a cookie may carry (RFC 6265bis caps Max-Age at 400
 * days; Better Auth refuses more). A session lasts until sign-out regardless (owner): Aftermath reads
 * "signed in" from its own binding, never from Better Auth's `expiresAt`.
 */
export const SESSION_LIFETIME_S = 400 * 24 * 60 * 60;
/** The ceremony routes on the loopback listener (`/auth/begin`, `/auth/done`). */
export const AUTH_CEREMONY_PREFIX = "/auth/";
export const AUTH_BEGIN_PATH = "/auth/begin";
export const AUTH_DONE_PATH = "/auth/done";
/** Better Auth's own routes (its `basePath`); the Google redirect is `…/oauth2/callback/google`. */
export const BETTER_AUTH_BASE_PATH = "/api/auth";
/** The begin URL's query parameter naming the attempt. */
export const AUTH_ATTEMPT_PARAM = "attempt";
/** The Google provider id (`genericOAuth`), and so the redirect URI's last segment. */
export const GOOGLE_PROVIDER_ID = "google";
/** Google's OIDC discovery document (PKCE and issuer validation come from it). */
export const GOOGLE_DISCOVERY_URL = "https://accounts.google.com/.well-known/openid-configuration";
/** Sign in with Apple (`genericOAuth`, amendment 2026-12-10): its provider id and discovery document. */
export const APPLE_PROVIDER_ID = "apple";
export const APPLE_DISCOVERY_URL = "https://appleid.apple.com/.well-known/openid-configuration";
/** Apple's authorize endpoint: the only place the owner's relay may send the browser. */
export const APPLE_AUTHORIZE_PREFIX = "https://appleid.apple.com/auth/authorize";
/** The relay's two routes (`infra/apple-relay`). */
export const APPLE_RELAY_START_PATH = "/apple/start";
export const APPLE_RELAY_CALLBACK_PATH = "/apple/callback";
/** Magic links (Better Auth's magic-link plugin): a link lives this long, and is single-use. */
export const MAGIC_LINK_TTL_S = 10 * 60;
/** The magic-link verify route (Better Auth's, under `BETTER_AUTH_BASE_PATH`). */
export const MAGIC_LINK_VERIFY_PATH = "/api/auth/magic-link/verify";
/** "Verify email": Aftermath's own single-use link for a signed-in owner (a ceremony route). */
export const VERIFY_EMAIL_PATH = "/auth/verify-email";
/** Sends (links and test mails together) per address, and per Mac, in `EMAIL_RATE_WINDOW_MS`. */
export const EMAIL_RATE_PER_ADDRESS = 3;
export const EMAIL_RATE_PER_MAC = 10;
export const EMAIL_RATE_WINDOW_MS = 10 * 60 * 1000;
/** Cloudflare Email Sending's REST API (amendment 2026-12-10). */
export const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";

/**
 * Passkeys (Task 3): the relying party is `localhost` (an RP ID has no port, so the port changing
 * per launch does not matter); the origin a ceremony must come from is exactly
 * `http://localhost:<current port>`.
 */
export const PASSKEY_RP_ID = "localhost";
/** Better Auth's passkey routes (its passkey plugin, under `BETTER_AUTH_BASE_PATH`). */
export const PASSKEY_API_PREFIX = "/api/auth/passkey";
/** The ceremony page's script bundle (`@simplewebauthn/browser`; not the React app). */
export const AUTH_CEREMONY_SCRIPT_PATH = "/auth/assets/ceremony.js";
/** Passkey-first sign-up: the self-asserted name and email the page asks for, at most this long. */
export const PASSKEY_NAME_MAX = 100;
export const PASSKEY_EMAIL_MAX = 254;

export const AUTH_METHODS = ["google", "passkey", "apple", "magic-link"] as const;
export const AuthMethod = Schema.Literals(AUTH_METHODS);
export type AuthMethod = typeof AuthMethod.Type;

/**
 * `link-google` / `link-apple`: the signed-in owner links that provider (the owner's confirmation);
 * `verify-email`: the signed-in owner proves their email (a magic-link round of Aftermath's own).
 */
export const AUTH_PURPOSES = ["sign-in", "add-passkey", "link-google", "link-apple", "verify-email"] as const;
export const AuthPurpose = Schema.Literals(AUTH_PURPOSES);
export type AuthPurpose = typeof AuthPurpose.Type;

/** Who is signed in on this Mac; only these four fields ever reach the renderer. */
export const AuthState = Schema.Struct({
  signedIn: Schema.Boolean,
  name: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  method: Schema.NullOr(AuthMethod),
});
export type AuthState = typeof AuthState.Type;

/**
 * The renderer's view of the newest attempt: `pending` while the browser ceremony may still finish;
 * `expired` (the TTL passed: "Sign-in didn't finish") and `refused` (an account that is not this
 * Mac's owner) until the next `AuthStart`; `idle` otherwise (none, cancelled, or finished).
 */
export const AUTH_ATTEMPT_STATUSES = ["idle", "pending", "expired", "refused"] as const;
export const AuthAttemptState = Schema.Struct({ status: Schema.Literals(AUTH_ATTEMPT_STATUSES) });
export type AuthAttemptState = typeof AuthAttemptState.Type;

export const SignInOptions = Schema.Struct({
  /** A Google OAuth client is saved (Settings → Sign-in). */
  google: Schema.Boolean,
  /** This Mac has an owner account: only that account can sign in now. */
  ownerExists: Schema.Boolean,
  /** The account signed in here has a Google account linked (false when signed out). */
  accountHasGoogle: Schema.Boolean,
  /** An Apple Services ID and key are saved. */
  apple: Schema.Boolean,
  /** A Cloudflare Email Sending account, token and sender are saved. */
  magicLink: Schema.Boolean,
  /** "Allow sign-up": Apple and magic link may make the first owner. */
  allowSignUp: Schema.Boolean,
  /** The account signed in here has an Apple ID linked (false when signed out). */
  accountHasApple: Schema.Boolean,
  /** The owner's email is verified (magic-link sign-in needs it); false with no owner. */
  ownerEmailVerified: Schema.Boolean,
});
export type SignInOptions = typeof SignInOptions.Type;

/**
 * Why an attempt cannot start: no Google client saved, a method this build does not offer yet,
 * another process holds `localhost` on the server's port (`::1`), where the browser could send it,
 * or a passkey is to be added while this Mac is not signed in.
 */
export const AUTH_UNAVAILABLE_REASONS = [
  "google-not-set-up",
  "method-unavailable",
  "localhost-taken",
  "not-signed-in",
  "apple-not-set-up",
  "email-not-set-up",
  /** No owner yet and "Allow sign-up" is off (Apple, magic link). */
  "sign-up-off",
  /** Magic-link sign-in to an owner whose email is not verified yet. */
  "email-not-verified",
  /** No owner yet and the typed email is not an address. */
  "email-invalid",
] as const;
export class AuthUnavailable extends Schema.TaggedError<AuthUnavailable>()("AuthUnavailable", {
  reason: Schema.Literals(AUTH_UNAVAILABLE_REASONS),
}) {}

/** One passkey of the signed-in account (Settings → Sign-in). Its credential id is public. */
export const PasskeyInfo = Schema.Struct({
  id: Schema.String,
  credentialId: Schema.String,
  createdAt: Schema.NullOr(Schema.String),
});
export type PasskeyInfo = typeof PasskeyInfo.Type;

/**
 * Why a passkey was not deleted: nobody is signed in, it is not one of the signed-in account's, or
 * it is the account's last way to sign in (its only passkey, with no Google account linked).
 */
export const PASSKEY_DELETE_REFUSALS = ["not-signed-in", "not-found", "last-credential"] as const;
export class PasskeyDeleteRefused extends Schema.TaggedError<PasskeyDeleteRefused>()("PasskeyDeleteRefused", {
  reason: Schema.Literals(PASSKEY_DELETE_REFUSALS),
}) {}

/** Why a test email was not sent (Settings → Sign-in → Email). `detail`: Cloudflare's code and message, never the token. */
export const EMAIL_SEND_FAILURES = ["not-set-up", "invalid-address", "rate-limited", "rejected", "unreachable"] as const;
export class EmailSendFailed extends Schema.TaggedError<EmailSendFailed>()("EmailSendFailed", {
  reason: Schema.Literals(EMAIL_SEND_FAILURES),
  detail: Schema.NullOr(Schema.String),
}) {}

export const AuthRpcs = RpcGroup.make(
  /**
   * Opens a single-use attempt (`AUTH_ATTEMPT_TTL_MS`) and returns `http://localhost:<port>/auth/begin?attempt=<id>`.
   * `email`: magic-link sign-up's address (with an owner, the owner's is used and this is ignored).
   */
  Rpc.make("AuthStart", {
    payload: { method: AuthMethod, purpose: Schema.optionalKey(AuthPurpose), email: Schema.optionalKey(Schema.String) },
    success: Schema.Struct({ url: Schema.String }),
    error: Schema.Union([AuthUnavailable, DbError]),
  }),
  /** Ends the open attempt, if any: it binds nothing from now on. */
  Rpc.make("AuthCancel", { payload: {}, error: DbError }),
  /** Emits at once, then on every sign-in and sign-out. */
  Rpc.make("AuthState", { payload: {}, success: AuthState, error: DbError, stream: true }),
  /** Emits at once, then on every attempt change. */
  Rpc.make("AuthAttempt", { payload: {}, success: AuthAttemptState, error: DbError, stream: true }),
  Rpc.make("GetSignInOptions", { payload: {}, success: SignInOptions, error: DbError }),
  /** Ends this Mac's session (every Better Auth session row goes). */
  Rpc.make("SignOut", { payload: {}, error: DbError }),
  /** The signed-in account's passkeys (empty when signed out). */
  Rpc.make("ListPasskeys", { payload: {}, success: Schema.Array(PasskeyInfo), error: DbError }),
  /** Deletes one of the signed-in account's passkeys, never its last way to sign in. */
  Rpc.make("DeletePasskey", { payload: { id: Schema.String }, error: Schema.Union([PasskeyDeleteRefused, DbError]) }),
  /** "Allow sign-up" (off by default): whether Apple and magic link may make the first owner. */
  Rpc.make("SetAllowSignUp", { payload: { allow: Schema.Boolean }, error: DbError }),
  /** Settings → Sign-in → Email: one test mail to `to`, rate-limited like links. */
  Rpc.make("SendTestEmail", { payload: { to: Schema.String }, error: Schema.Union([EmailSendFailed, DbError]) }),
);
