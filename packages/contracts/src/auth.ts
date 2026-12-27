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
 * Account sign-in goes through Aftermath's auth Worker (spec 2026-12-11); no provider credential is
 * ever in the app.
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
/** Better Auth's own routes (its `basePath`); the account redirect is `…/oauth2/callback/aftermath`. */
export const BETTER_AUTH_BASE_PATH = "/api/auth";
/** The begin URL's query parameter naming the attempt. */
export const AUTH_ATTEMPT_PARAM = "attempt";
/**
 * Account sign-in (spec 2026-12-11): Aftermath's own auth Worker, an OpenID Connect provider for
 * public clients. Better Auth reaches it through one `genericOAuth` provider (`aftermath`, so the
 * loopback redirect is `…/oauth2/callback/aftermath`), with the Worker's discovery and PKCE.
 */
export const ACCOUNT_PROVIDER_ID = "aftermath";
/** The Worker's client ids: this app (loopback redirects) and the iPhone app. */
export const ACCOUNT_DESKTOP_CLIENT = "aftermath-desktop";
export const ACCOUNT_IOS_CLIENT = "aftermath-ios";
/** The Worker's discovery document, under its URL. */
export const ACCOUNT_DISCOVERY_PATH = "/.well-known/openid-configuration";
/** What the desktop asks for: who the account is, and its Macs in the directory. */
export const ACCOUNT_SCOPES = ["openid", "email", "directory"] as const;
/** The directory's Mac rows (`GET` the list, `PUT`/`DELETE` one by host id). */
export const ACCOUNT_DIRECTORY_PATH = "/directory/macs";
/**
 * Cloud 2: a host admission token (`POST /host-token` with an access token, `{ hostId, nonce }`):
 * `aud` is `aftermath-host:<hostId>` alone, `nonce` the client's SHA-256 of its Noise static
 * (base64url), `typ` `aftermath-host+jwt`, two minutes. What a cloud host or own server admits by.
 */
export const ACCOUNT_HOST_TOKEN_PATH = "/host-token";
/** AFT-546: a one-minute relay ticket for a host Mac's relay room (`{ hostId, role }`). */
export const ACCOUNT_RELAY_TICKET_PATH = "/relay/ticket";
/** Push through the Worker (AFT-552): a signed-in Mac sends one APNs request; the Worker signs it. */
export const ACCOUNT_PUSH_SEND_PATH = "/push/send";
/** Artifacts shared by link. */
export const ACCOUNT_SHARES_PATH = "/shares";
/** Cloud 3: the account's cloud hosts and their lifecycle (`GET`), and `/<id>/wake` (`POST`). */
export const ACCOUNT_CLOUD_HOSTS_PATH = "/cloud/hosts";
/** Cloud 3: usage (`GET`) and spend limits (`PUT`). */
export const ACCOUNT_CLOUD_USAGE_PATH = "/cloud/usage";
export const ACCOUNT_CLOUD_BILLING_PATH = "/cloud/billing";
export const ACCOUNT_CLOUD_LIMITS_PATH = "/cloud/limits";
export const HOST_TOKEN_AUDIENCE_PREFIX = "aftermath-host:";
export const HOST_TOKEN_TYP = "aftermath-host+jwt";
/** The Mac rewrites its directory row this often while signed in (the Worker drops rows unrefreshed for 30 days). */
export const ACCOUNT_DIRECTORY_REFRESH_MS = 24 * 60 * 60 * 1000;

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

/** `account`: the Worker account (or, for a Mac signed in before 2026-12-11, a provider it no longer offers). */
export const AUTH_METHODS = ["account", "passkey"] as const;
export const AuthMethod = Schema.Literals(AUTH_METHODS);
export type AuthMethod = typeof AuthMethod.Type;

/** `link-account`: the signed-in owner connects their Worker account to this Mac's account (the owner's confirmation). */
export const AUTH_PURPOSES = ["sign-in", "add-passkey", "link-account"] as const;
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
 * `expired` (the TTL passed: "Sign-in didn't finish") and `refused` (another account
 * while one is signed in) until the next `AuthStart`; `idle` otherwise (none, cancelled, or finished).
 */
export const AUTH_ATTEMPT_STATUSES = ["idle", "pending", "expired", "refused"] as const;
export const AuthAttemptState = Schema.Struct({ status: Schema.Literals(AUTH_ATTEMPT_STATUSES) });
export type AuthAttemptState = typeof AuthAttemptState.Type;

/**
 * The ways in the auth Worker offers (its discovery's `aftermath_providers`): the app's own sign-in
 * screens show one button per way and hand the choice to the Worker as its `provider` hint, so the
 * browser goes straight to Apple or Google, or sends the email link at once.
 */
export const ACCOUNT_PROVIDERS = ["apple", "google", "email"] as const;
export const AccountProvider = Schema.Literals(ACCOUNT_PROVIDERS);
export type AccountProvider = typeof AccountProvider.Type;
/** The Worker's hint parameters on `/authorize`: which way in, and the address an email link goes to. */
export const ACCOUNT_PROVIDER_PARAM = "provider";
export const ACCOUNT_LOGIN_HINT_PARAM = "login_hint";
/** An email address the sign-in screens send a link to, at most this long (as the Worker's form). */
export const ACCOUNT_EMAIL_MAX = 254;

export const SignInOptions = Schema.Struct({
  /** Account sign-in is offered: this build (or this run) knows the auth Worker's URL. */
  account: Schema.Boolean,
  /** This Mac has an owner account: only that account can sign in now. */
  ownerExists: Schema.Boolean,
  /** The account signed in here has its Worker account connected (false when signed out). */
  accountLinked: Schema.Boolean,
  /** This Mac holds a Worker refresh token: it is in the account's directory, and phones of the account are admitted. */
  accountConnected: Schema.Boolean,
  /** The ways in the Worker offers, once read from its discovery; absent until then (show them all). */
  providers: Schema.optionalKey(Schema.Array(AccountProvider)),
});
export type SignInOptions = typeof SignInOptions.Type;

/**
 * Why an attempt cannot start: no auth Worker in this build, a method or purpose not open now,
 * another process holds `localhost` on the server's port (`::1`), where the browser could send it,
 * or a passkey or account link is asked for while this Mac is not signed in.
 */
export const AUTH_UNAVAILABLE_REASONS = ["account-not-set-up", "method-unavailable", "localhost-taken", "not-signed-in"] as const;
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
 * it is the account's last way to sign in (its only passkey, with no Worker account connected).
 */
export const PASSKEY_DELETE_REFUSALS = ["not-signed-in", "not-found", "last-credential"] as const;
export class PasskeyDeleteRefused extends Schema.TaggedError<PasskeyDeleteRefused>()("PasskeyDeleteRefused", {
  reason: Schema.Literals(PASSKEY_DELETE_REFUSALS),
}) {}

export const AuthRpcs = RpcGroup.make(
  /** Opens a single-use attempt (`AUTH_ATTEMPT_TTL_MS`) and returns `http://localhost:<port>/auth/begin?attempt=<id>`. */
  Rpc.make("AuthStart", {
    payload: {
      method: AuthMethod,
      purpose: Schema.optionalKey(AuthPurpose),
      /** Account sign-in only: the way in the owner picked on the app's sign-in screen. */
      provider: Schema.optionalKey(AccountProvider),
      /** With `provider: "email"`: the address the Worker sends the link to. */
      email: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(ACCOUNT_EMAIL_MAX))),
    },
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
  /** Ends this Mac's session (every Better Auth session row goes), its directory row and its Worker token. */
  Rpc.make("SignOut", { payload: {}, error: DbError }),
  /** The signed-in account's passkeys (empty when signed out). */
  Rpc.make("ListPasskeys", { payload: {}, success: Schema.Array(PasskeyInfo), error: DbError }),
  /** Deletes one of the signed-in account's passkeys, never its last way to sign in. */
  Rpc.make("DeletePasskey", { payload: { id: Schema.String }, error: Schema.Union([PasskeyDeleteRefused, DbError]) }),
);
