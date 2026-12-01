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

export const AUTH_METHODS = ["google", "passkey"] as const;
export const AuthMethod = Schema.Literals(AUTH_METHODS);
export type AuthMethod = typeof AuthMethod.Type;

export const AUTH_PURPOSES = ["sign-in", "add-passkey"] as const;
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
});
export type SignInOptions = typeof SignInOptions.Type;

/**
 * Why an attempt cannot start: no Google client saved, a method this build does not offer yet, or
 * another process holds `localhost` on the server's port (`::1`), where the browser could send it.
 */
export const AUTH_UNAVAILABLE_REASONS = ["google-not-set-up", "method-unavailable", "localhost-taken"] as const;
export class AuthUnavailable extends Schema.TaggedError<AuthUnavailable>()("AuthUnavailable", {
  reason: Schema.Literals(AUTH_UNAVAILABLE_REASONS),
}) {}

export const AuthRpcs = RpcGroup.make(
  /** Opens a single-use attempt (`AUTH_ATTEMPT_TTL_MS`) and returns `http://localhost:<port>/auth/begin?attempt=<id>`. */
  Rpc.make("AuthStart", {
    payload: { method: AuthMethod, purpose: Schema.optionalKey(AuthPurpose) },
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
);
