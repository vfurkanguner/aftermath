import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ACCOUNT_DESKTOP_CLIENT,
  ACCOUNT_DIRECTORY_REFRESH_MS,
  ACCOUNT_LOGIN_HINT_PARAM,
  ACCOUNT_PROVIDER_ID,
  ACCOUNT_PROVIDER_PARAM,
  ACCOUNT_PROVIDERS,
  type AccountProvider,
  ACCOUNT_SCOPES,
  AUTH_ATTEMPT_PARAM,
  AUTH_BEGIN_PATH,
  AUTH_CEREMONY_SCRIPT_PATH,
  AUTH_DONE_PATH,
  type AuthAttemptState,
  type AuthMethod,
  type AuthPurpose,
  type AuthState,
  AuthUnavailable,
  DB_FILE,
  PASSKEY_API_PREFIX,
  PASSKEY_EMAIL_MAX,
  PASSKEY_NAME_MAX,
  PasskeyDeleteRefused,
  type PasskeyInfo,
  type SharedBoard,
  type SignInOptions,
} from "@aftermath/contracts";
import { COVER_KEY, type CoverKept } from "../bots/cover-data.js";
import ceremonyScript from "virtual:aftermath-ceremony-bundle";
import { Context, Data, Deferred, Effect, Layer, Option, PubSub, Stream, SubscriptionRef } from "effect";
import type { BootSecrets } from "../boot.js";
import { type AccountClient, type CloudHostRow, type DirectoryRow, type Fetch, type MacRow, makeAccountClient, type PushSend } from "./account-client.js";
import {
  ACCOUNT_CALLBACK_PATH,
  AUTH_TABLES,
  type AuthHooks,
  type BetterAuthInstance,
  CORE_CALLBACK_PATH,
  FLOW_HEADER,
  type FlowProof,
  makeBetterAuth,
  type PasskeyTarget,
} from "./better-auth.js";
import { type Attempt, type AttemptHint, type AttemptPurpose, makeAttemptMap } from "./attempts.js";
import {
  CEREMONY_HEADERS,
  ceremonyPage,
  HTTP_FOUND,
  HTTP_GONE,
  HTTP_METHOD_NOT_ALLOWED,
  HTTP_NOT_FOUND,
  HTTP_OK,
  PAGE_COPY,
  PASSKEY_PAGE_CSP,
  type PasskeyMode,
  passkeyPage,
  SCRIPT_HEADERS,
  type WorkerDoneResult,
  workerDoneUrl,
} from "./ceremony-page.js";

/*
 * Sign-in on this Mac (remote-access spec, "Sign-in (each Mac)"). Owns Better Auth, the attempt
 * map and the two answers the rest of the server reads: who the owner is, and whether this Mac is
 * signed in. Local use never depends on it (owner): only remote access asks `signedIn`.
 *
 * The owner rule (owner request 2026-12-25; until then the first account owned the Mac for good):
 * the Mac belongs to the account that signed in on it last. While one is signed in no other can
 * sign in; after a sign-out any account can, and the Mac is then its own. Nothing of the account
 * before reaches it any more: its sign-out ended every pairing, deleted its directory row and
 * revoked its token, and phones are admitted for the signed-in account only.
 *
 * The Aftermath account (spec 2026-12-11): sign-in goes through the auth Worker (`AFTERMATH_AUTH_URL`;
 * none: no account sign-in at all). The Worker refresh token the code exchange returns is kept only
 * when its attempt binds, in the Keychain through the desktop main (`secrets.accountToken`). While
 * one is held this Mac keeps its row in the account's directory fresh (at sign-in, on a change of its
 * row, daily); sign-out deletes the row, revokes the token and forgets it.
 * The attempt rule: a session is made only for a callback that carries a live attempt's cookie
 * (set by `/auth/begin`) AND the OAuth `state` of the flow that attempt began, and is bound to it;
 * a session made any other way is deleted at once. Over HTTP only that callback reaches Better Auth.
 * The browser keeps nothing: `/auth/done` clears every cookie this flow set.
 *
 * Passkeys (Task 3): the four passkey routes are opened in `handleApi` on purpose, each behind the
 * same rule: the request carries the cookie of a live passkey attempt the app started (the cookie's
 * value is a key minted at `/auth/begin`, never the attempt id), it comes from this origin when a
 * browser says where it comes from, and the attempt's mode allows the route. A registration is for
 * the account signed in here (`add-passkey`), or for a new account only while this Mac has no owner
 * (passkey-first sign-up); a sign-in only while there is an owner. A verify request must carry the
 * challenge of the options this attempt was last handed, and the hooks see that challenge as the
 * flow. Origin checking of the WebAuthn response is Better Auth's, pinned to this server's origin.
 */

/** HttpOnly cookie `/auth/begin` sets: the attempt the browser's ceremony belongs to. */
export const ATTEMPT_COOKIE = "aftermath_auth_attempt";
/**
 * The attempt's key rides only to the paths that need it (RFC 8252: cookies ignore the port, so a
 * `Path=/` cookie would reach every other `localhost` app's every path): the account callback, the
 * passkey routes and `/auth/done`. One cookie name per path: a response keeps one cookie per name
 * (Effect's `Cookies`), so two paths of one name would collapse into one. `/auth/done` expires all.
 */
const PASSKEY_ATTEMPT_COOKIE = "aftermath_auth_passkey";
const DONE_ATTEMPT_COOKIE = "aftermath_auth_done";
type CookieSlot = AuthMethod | "done";
const ATTEMPT_COOKIES: Readonly<Record<CookieSlot, { name: string; path: string }>> = {
  account: { name: ATTEMPT_COOKIE, path: ACCOUNT_CALLBACK_PATH },
  passkey: { name: PASSKEY_ATTEMPT_COOKIE, path: PASSKEY_API_PREFIX },
  done: { name: DONE_ATTEMPT_COOKIE, path: AUTH_DONE_PATH },
};
const OUR_COOKIE = /^aftermath_auth_/;
/** The passkey routes this server answers, and what each is for. */
const PASSKEY_ROUTES: Readonly<Record<string, { method: "GET" | "POST"; kind: "register" | "authenticate"; step: "options" | "verify" }>> = {
  [`${PASSKEY_API_PREFIX}/generate-register-options`]: { method: "GET", kind: "register", step: "options" },
  [`${PASSKEY_API_PREFIX}/verify-registration`]: { method: "POST", kind: "register", step: "verify" },
  [`${PASSKEY_API_PREFIX}/generate-authenticate-options`]: { method: "GET", kind: "authenticate", step: "options" },
  [`${PASSKEY_API_PREFIX}/verify-authentication`]: { method: "POST", kind: "authenticate", step: "verify" },
};
/** A passkey verify body is a WebAuthn response (a few KiB); anything larger is refused unread. */
const PASSKEY_BODY_MAX_BYTES = 64 * 1024;
const HTTP_BAD_REQUEST = 400;
const HTTP_PAYLOAD_TOO_LARGE = 413;
/** Better Auth's session cookies (`<prefix>.session_token`, `.session_data`): never handed to the passkey page. */
const SESSION_COOKIE = /^\s*(?:__Secure-|__Host-)?better-auth\.session_/;
/** The passkey page's script failed or the ceremony was cancelled (`/auth/done?error=`). */
const PASSKEY_FAILED = "passkey_failed";
/** Cookies `/auth/done` clears: ours and every Better Auth cookie (any prefix spelling). */
const CLEARED_COOKIE = /^(?:__Secure-|__Host-)?better-auth\.|^aftermath_auth_attempt$/;
const SECRET_BYTES = 32;
const MS_PER_SECOND = 1000;
const SECRET_KEY = "secret";
/**
 * Review M2: Better Auth's connection never waits on a lock. `node:sqlite` waits synchronously, on
 * the one event-loop thread the app's own connection also runs on, so a wait could only end in
 * SQLITE_BUSY after freezing the whole server. With 0 a collision fails at once; the callback then
 * ends as "Sign-in didn't finish" (`handleApi`), and the user signs in again. The other direction
 * cannot block: this connection never holds a lock across an await (the adapter runs autocommit
 * statements, `transaction: false`, and `inSavepoint` is synchronous).
 */
const BUSY_TIMEOUT_MS = 0;
/** `validateUserInfo` refusals (another account while one is signed in, a link for someone else); `/auth/done?error=` carries them. */
const NOT_OWNER = "not_owner";
/** The callback ended anywhere but `/auth/done` (Better Auth's error page, a 5xx, an exception). */
const CALLBACK_FAILED = "callback_failed";
const ATTEMPT_DEAD = "attempt_not_live";
/** OAuth's "the person said no" (RFC 6749 §4.1.2.1): a cancelled login, `/auth/done?error=` carries it on. */
const ACCESS_DENIED = "access_denied";
/**
 * Better Auth's answer when a Worker account meets a local account it may not link to by itself
 * (implicit linking is off), as a passkey owner's own address: refused like `not_owner`.
 */
const ACCOUNT_NOT_LINKED = "account_not_linked";
const REFUSED_CODES: ReadonlySet<string> = new Set([NOT_OWNER, ACCOUNT_NOT_LINKED]);
/** `auth_meta`: the host id of the directory row this Mac last wrote (deleted at sign-out even with remote access off). */
const DIRECTORY_HOST_KEY = "directory_host_id";
/** `auth_meta`: the account (`auth_user` id) that signed in on this Mac last: its owner. Absent: the first account made. */
const OWNER_KEY = "owner_user_id";
const SIGNED_OUT: AuthState = { signedIn: false, name: null, email: null, method: null };

export interface Owner {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  /** The Worker account (`sub`) connected to the owner, if any. */
  readonly accountSub: string | null;
}

/** The signed-in account has no Worker account here (or there is no auth Worker): no fresh ID token. */
export class NoAccount extends Data.TaggedError("NoAccount")<{}> {}
/** The fresh ID token round ended without a token (cancelled, expired, refused, replaced). */
export class Cancelled extends Data.TaggedError("Cancelled")<{}> {}

/** The account signed in on this Mac, as a pairing client states it. */
export interface SignedInAccount {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly accountSub: string | null;
}

export interface AuthServiceShape {
  readonly state: Stream.Stream<AuthState>;
  readonly attempt: Stream.Stream<AuthAttemptState>;
  readonly owner: Effect.Effect<Option.Option<Owner>>;
  readonly signedIn: Effect.Effect<boolean>;
  /** The account signed in here, if any. */
  readonly account: Effect.Effect<SignedInAccount | undefined>;
  /**
   * A fresh Worker ID token for a pairing, its `nonce` claim exactly `nonce` (remote-access spec,
   * "Pairing protocol", step 3): a short system-browser round as the signed-in account. `url` is the
   * single-use `/auth/begin` URL the renderer opens; `token` waits for the callback. Never stored.
   */
  readonly freshIdToken: (nonce: string) => Effect.Effect<{ readonly url: string; readonly token: Effect.Effect<string, Cancelled> }, NoAccount>;
  /**
   * What a pairing client's or a phone's Worker ID token is checked against: the Worker's discovery
   * document (undefined: no auth Worker, nobody is verified).
   */
  readonly accountVerification: Effect.Effect<{ readonly discoveryUrl: string | undefined }>;
  /**
   * The Worker account (`sub`) of the account signed in here, while this Mac holds its Worker token:
   * a phone signed in to it is admitted (spec 2026-12-11). Undefined otherwise.
   */
  readonly connectedAccount: Effect.Effect<{ readonly sub: string; readonly userId: string; readonly name: string; readonly email: string } | undefined>;
  /**
   * Remote access hands over how to read this Mac's directory row (undefined while it has none to
   * show: remote access off), and calls `directoryChanged` when the row may have changed.
   */
  readonly setDirectoryRow: (row: () => MacRow | undefined) => void;
  readonly directoryChanged: () => void;
  /** Fires whenever this Mac's directory row is successfully published to the auth Worker. */
  readonly onDirectoryPublished?: (cb: () => void) => () => void;
  /**
   * Cloud 2 (Machines): a host admission token for a cloud host or server (`/host-token`), and the
   * account's directory (its Macs, cloud hosts and servers). Undefined without a Worker token.
   */
  readonly machineHostToken: (hostId: string, nonce: string) => Effect.Effect<string | undefined>;
  /**
   * AFT-546: a one-minute relay ticket for `hostId`'s room and the relay origin to use it on
   * (`/relay/ticket`); undefined without a Worker token, or when the Worker refused (not this
   * account's Mac, not listed by it).
   */
  readonly relayTicket?: (hostId: string, role: "host" | "client") => Promise<{ readonly ticket: string; readonly url: string } | undefined>;
  /** AFT-546: whether this Mac holds a Worker token now (the relay is tried only then). */
  readonly accountConnected?: () => boolean;
  readonly directoryMachines: Effect.Effect<readonly DirectoryRow[] | undefined>;
  /** Deletes a machine's row from the account's directory; false: it could not be; undefined: no account here. */
  readonly removeDirectoryMachine: (hostId: string) => Effect.Effect<boolean | undefined>;
  /** Cloud 3: the control plane's view of the account's cloud hosts (never dials one). */
  readonly cloudHosts: Effect.Effect<readonly CloudHostRow[] | undefined>;
  /** Shared boards: the account's organizations' boards for a `remoteKey` (undefined: not signed in or unread). */
  readonly sharedBoards: (remote: string) => Effect.Effect<readonly SharedBoard[] | undefined>;
  /** Cloud 3: wakes a cloud host through the control plane (a person opened it). */
  readonly wakeCloudHost: (hostId: string) => Effect.Effect<Awaited<ReturnType<AccountClient["wakeCloudHost"]>>>;
  /** Cloud 3: creates / removes a cloud host on the control plane (undefined: not signed in). */
  readonly createCloudHost: (...args: Parameters<AccountClient["createCloudHost"]>) => Effect.Effect<Awaited<ReturnType<AccountClient["createCloudHost"]>> | undefined>;
  readonly sleepCloudHost: (hostId: string) => Effect.Effect<Awaited<ReturnType<AccountClient["sleepCloudHost"]>> | undefined>;
  readonly removeCloudHost: (hostId: string) => Effect.Effect<Awaited<ReturnType<AccountClient["removeCloudHost"]>> | undefined>;
  readonly cloudUsage: Effect.Effect<unknown>;
  readonly cloudBilling: (teamId?: string) => Effect.Effect<unknown>;
  readonly cloudBillingRequest: (...args: Parameters<AccountClient["cloudBillingRequest"]>) => Effect.Effect<Awaited<ReturnType<AccountClient["cloudBillingRequest"]>> | undefined>;
  /** Cloud 4d: the team's signed policy (unchecked; null: none; undefined: not signed in or unreadable). */
  readonly teamPolicyToken: (teamId: string) => Effect.Effect<string | null | undefined>;
  /** Settings › Organization: a teams call as the signed-in account (undefined: not signed in or unreachable). */
  readonly teamsRequest: (...args: Parameters<AccountClient["teamsRequest"]>) => Effect.Effect<Awaited<ReturnType<AccountClient["teamsRequest"]>>>;
  readonly setCloudLimit: (period: "daily" | "weekly" | "monthly", usd: number | null) => Effect.Effect<Awaited<ReturnType<AccountClient["setCloudLimit"]>> | undefined>;
  /** Push through the Worker (AFT-552): true while this Mac holds a Worker token (pushes go through it). */
  readonly pushRelayReady: Effect.Effect<boolean>;
  /** One push through the Worker; undefined when not signed in or the Worker did not answer. */
  readonly pushSend: (push: PushSend) => Effect.Effect<Awaited<ReturnType<AccountClient["pushSend"]>>>;
  /** `AccountClient.hookRequest`; undefined when no account is signed in on this Mac. */
  readonly hookRequest: (...args: Parameters<AccountClient["hookRequest"]>) => Effect.Effect<Awaited<ReturnType<AccountClient["hookRequest"]>> | undefined>;
  /** `AccountClient.coverRequest`; undefined when no account is signed in on this Mac. */
  readonly coverRequest: (...args: Parameters<AccountClient["coverRequest"]>) => Effect.Effect<Awaited<ReturnType<AccountClient["coverRequest"]>> | undefined>;
  /** `AccountClient.shareRequest`; undefined when no account is signed in on this Mac. */
  readonly shareRequest: (...args: Parameters<AccountClient["shareRequest"]>) => Effect.Effect<Awaited<ReturnType<AccountClient["shareRequest"]>> | undefined>;
  /** One element per sign-out (Tasks 4 and 10 end remote access on it). */
  readonly onSignOut: Stream.Stream<void>;
  /** `hint`: account sign-in's way in (and an email link's address), from the app's sign-in screens. */
  readonly start: (method: AuthMethod, purpose: AuthPurpose, hint?: AttemptHint) => Effect.Effect<{ url: string }, AuthUnavailable>;
  readonly cancel: Effect.Effect<void>;
  readonly options: Effect.Effect<SignInOptions>;
  readonly signOut: Effect.Effect<void>;
  /** The signed-in account's passkeys (empty when signed out). */
  readonly listPasskeys: Effect.Effect<readonly PasskeyInfo[]>;
  /** Deletes one of the signed-in account's passkeys; never the account's last way to sign in. */
  readonly deletePasskey: (id: string) => Effect.Effect<void, PasskeyDeleteRefused>;
  /**
   * The loopback listener's port, once bound: Better Auth's origin is `http://localhost:<port>`.
   * `localhostTaken`: another process holds `::1:<port>` (a browser trying `::1` first would hand it
   * the callback), so no sign-in starts.
   */
  readonly setPort: (port: number, localhostTaken: boolean) => void;
  /** `/api/auth/*` (Better Auth). */
  readonly handleApi: (request: Request) => Promise<Response>;
  /** `/auth/*` (the ceremony pages). */
  readonly handleCeremony: (request: Request) => Promise<Response>;
}

export class AuthService extends Context.Service<AuthService, AuthServiceShape>()("aftermath/AuthService") {}

export interface AuthServiceConfig {
  readonly dataDir: string;
  readonly secrets: BootSecrets | undefined;
  /** The auth Worker's URL (`AFTERMATH_AUTH_URL`); undefined: no account sign-in anywhere. */
  readonly authUrl: string | undefined;
  readonly attemptTtlMs: number | undefined;
  /** E2E only: while this file exists, storing a passkey fails. */
  readonly failPasskeyInsertFile?: string | undefined;
  /** Unit tests: the Worker client's `fetch` (refresh, revoke, directory). */
  readonly fetch?: Fetch | undefined;
  /** Unit tests: the daily directory refresh's period. */
  readonly directoryRefreshMs?: number | undefined;
}

const parseCookies = (header: string | null): Map<string, string> => {
  const out = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    out.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return out;
};

/** The attempt cookie's value on a Better Auth route (the passkey routes' or the callback's): the ceremony key `/auth/begin` minted. */
const attemptKeyOf = (cookie: string | null): string | undefined => {
  const cookies = parseCookies(cookie);
  return cookies.get(PASSKEY_ATTEMPT_COOKIE) ?? cookies.get(ATTEMPT_COOKIE);
};


/** The WebAuthn challenge a passkey response signed (its `clientDataJSON`), if it parses. */
const challengeOf = (body: unknown): string | undefined => {
  const clientDataJSON = (body as { response?: { response?: { clientDataJSON?: unknown } } } | null)?.response?.response?.clientDataJSON;
  if (typeof clientDataJSON !== "string") return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8")) as { challenge?: unknown };
    return typeof parsed.challenge === "string" && parsed.challenge !== "" ? parsed.challenge : undefined;
  } catch {
    return undefined;
  }
};

/** The OAuth `state` of the authorization URL Better Auth built. */
const stateOfUrl = (raw: string): string | undefined => {
  try {
    return new URL(raw).searchParams.get("state") ?? undefined;
  } catch {
    return undefined;
  }
};

const expiredCookie = (name: string, path = "/"): string => `${name}=; Path=${path}; Max-Age=0; HttpOnly; SameSite=Lax`;

/**
 * Runs `work` atomically on `db`, inside or outside a transaction: a Better Auth hook runs while its
 * adapter may hold one open on the same connection, where `BEGIN` would fail.
 */
const SAVEPOINT = "aftermath_auth";
const inSavepoint = (db: DatabaseSync, work: () => void): void => {
  db.exec(`SAVEPOINT ${SAVEPOINT}`);
  try {
    work();
    db.exec(`RELEASE ${SAVEPOINT}`);
  } catch (error) {
    db.exec(`ROLLBACK TO ${SAVEPOINT}; RELEASE ${SAVEPOINT}`);
    throw error;
  }
};

/** A request's headers without any flow value it brought (only `handleApi` sets one, after checking it). */
const withoutFlow = (headers: Headers): Headers => {
  const out = new Headers(headers);
  out.delete(FLOW_HEADER);
  return out;
};

const notFound = (): Response => new Response(null, { status: HTTP_NOT_FOUND });

const page = (status: number, html: string, extra: [string, string][] = []): Response => {
  const headers = new Headers(CEREMONY_HEADERS);
  headers.set("content-type", "text/html; charset=utf-8");
  for (const [name, value] of extra) headers.append(name, value);
  return new Response(html, { status, headers });
};

interface PairWaiter {
  readonly attempt: Attempt;
  /** The `nonce` claim the token must carry. */
  readonly nonce: string;
  /** PKCE (S256): the verifier for the code exchange. */
  readonly verifier: string;
  readonly deferred: Deferred.Deferred<string, Cancelled>;
}

/** The pairing round's authorization code flow, by hand (Better Auth never sees it, nor stores the token). */
const PAIR_SCOPE = "openid email";
const PKCE_VERIFIER_BYTES = 32;
const OAUTH_STATE_BYTES = 32;
const OIDC_FETCH_TIMEOUT_MS = 10_000;
export const authServiceLayer = (config: AuthServiceConfig) =>
  Layer.effect(
    AuthService,
    Effect.gen(function* () {
      // Its own connection to the (already migrated) database: Better Auth's adapter takes a
      // `node:sqlite` handle. WAL lets both connections read; writes wait `BUSY_TIMEOUT_MS`.
      const db = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const handle = new DatabaseSync(join(config.dataDir, DB_FILE));
          handle.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
          return handle;
        }),
        (handle) => Effect.sync(() => handle.close()),
      );
      const sealer = config.secrets?.sealer;
      const tokens = config.secrets?.accountToken;
      const authUrl = config.authUrl;
      const log = (line: string): void => console.error(line);
      /** The Worker client (refresh, revoke, directory); none without an auth Worker or a token store. */
      const worker: AccountClient | undefined =
        authUrl === undefined || tokens === undefined ? undefined : makeAccountClient({ authUrl, tokens, log, fetch: config.fetch });
      const discoveryUrl = worker?.discoveryUrl;

      // The Better Auth secret: random per install, sealed with the data key. Without a data key
      // (the standalone server) it lives for this process only.
      const secret = ((): string => {
        if (sealer === undefined) return randomBytes(SECRET_BYTES).toString("hex");
        const row = db.prepare(`SELECT value FROM auth_meta WHERE key = ?`).get(SECRET_KEY) as { value: string } | undefined;
        if (row !== undefined) {
          try {
            return Buffer.from(sealer.open(row.value)).toString("utf8");
          } catch {
            // Sealed under a data key that is gone: a new secret (old state cookies just fail).
          }
        }
        const fresh = randomBytes(SECRET_BYTES).toString("hex");
        db.prepare(`INSERT INTO auth_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
          SECRET_KEY,
          sealer.seal(Buffer.from(fresh, "utf8")),
        );
        return fresh;
      })();

      /** The owner: the account that signed in here last (before any did: the first with a way to sign in), and its Worker account. */
      const readOwner = (): Owner | undefined => {
        const row = db
          .prepare(
            `SELECT u.id AS userId, u.name AS name, u.email AS email,
               (SELECT a.accountId FROM ${AUTH_TABLES.account} a WHERE a.userId = u.id AND a.providerId = ? ORDER BY a.rowid LIMIT 1) AS accountSub
             FROM ${AUTH_TABLES.user} u
             WHERE EXISTS (SELECT 1 FROM ${AUTH_TABLES.passkey} p WHERE p.userId = u.id)
                OR EXISTS (SELECT 1 FROM ${AUTH_TABLES.account} a WHERE a.userId = u.id)
                OR EXISTS (SELECT 1 FROM auth_meta m WHERE m.key = 'magic_owner' AND m.value = u.id)
             ORDER BY u.id = (SELECT m.value FROM auth_meta m WHERE m.key = ?) DESC, u.rowid LIMIT 1`,
          )
          .get(ACCOUNT_PROVIDER_ID, OWNER_KEY) as { userId: string; name: string; email: string; accountSub: string | null } | undefined;
        return row === undefined ? undefined : { ...row };
      };

      const readState = (): AuthState => {
        const row = db
          .prepare(
            `SELECT b.method AS method, u.name AS name, u.email AS email
             FROM auth_binding b
             JOIN ${AUTH_TABLES.session} s ON s.id = b.session_id
             JOIN ${AUTH_TABLES.user} u ON u.id = s.userId
             ORDER BY b.bound_at DESC LIMIT 1`,
          )
          .get() as { method: string; name: string; email: string } | undefined;
        // A binding made by a provider this app no longer offers (before 2026-12-11) reads as `account`.
        return row === undefined ? SIGNED_OUT : { signedIn: true, name: row.name, email: row.email, method: row.method === "passkey" ? "passkey" : "account" };
      };

      /** The account signed in on this Mac (its binding), if any. */
      const readSignedInUser = (): { userId: string; name: string; email: string } | undefined => {
        const row = db
          .prepare(
            `SELECT u.id AS userId, u.name AS name, u.email AS email
             FROM auth_binding b
             JOIN ${AUTH_TABLES.session} s ON s.id = b.session_id
             JOIN ${AUTH_TABLES.user} u ON u.id = s.userId
             ORDER BY b.bound_at DESC LIMIT 1`,
          )
          .get() as { userId: string; name: string; email: string } | undefined;
        return row === undefined ? undefined : { ...row };
      };

      /**
       * What a live passkey attempt may do now: add a passkey to the signed-in account, sign up
       * passkey-first (no owner yet and no auth Worker: the first owner is made by a passkey only when
       * account sign-in is not offered), or sign in (an owner exists). Undefined: nothing.
       */
      const modeOf = (attempt: Attempt): PasskeyMode | undefined => {
        if (attempt.method !== "passkey") return undefined;
        if (attempt.purpose === "add-passkey") return readSignedInUser() === undefined ? undefined : "add";
        if (attempt.purpose !== "sign-in") return undefined;
        if (readOwner() !== undefined) return "authenticate";
        return authUrl === undefined ? "register" : undefined;
      };

      /**
       * An owner made before 2026-12-11 whose only way in was a provider this app no longer offers
       * (Google, Apple, an email link): no passkey and no Worker account. A Worker sign-in with the
       * owner's own verified email claims it (Better Auth's implicit link by email, allowed by
       * `validate` for this owner only), so signing out never locks such an owner out of the Mac.
       */
      const claimable = (owner: Owner): boolean =>
        authUrl !== undefined &&
        owner.accountSub === null &&
        db.prepare(`SELECT 1 FROM ${AUTH_TABLES.passkey} WHERE userId = ? LIMIT 1`).get(owner.userId) === undefined;

      const accountSubOf = (userId: string): string | undefined =>
        (
          db.prepare(`SELECT accountId FROM ${AUTH_TABLES.account} WHERE userId = ? AND providerId = ? LIMIT 1`).get(userId, ACCOUNT_PROVIDER_ID) as
            | { accountId: string }
            | undefined
        )?.accountId;

      /**
       * Who may connect a Worker account now: the owner, signed in here, with none connected yet,
       * while there is an auth Worker. Starting it signed in is the owner's confirmation.
       */
      const linkTarget = (): { userId: string; email: string } | undefined => {
        const me = readSignedInUser();
        const owner = readOwner();
        if (authUrl === undefined || me === undefined || owner === undefined || me.userId !== owner.userId) return undefined;
        if (accountSubOf(me.userId) !== undefined) return undefined;
        return { userId: me.userId, email: me.email };
      };

      const userIdsNow = (): Set<string> =>
        new Set((db.prepare(`SELECT id FROM ${AUTH_TABLES.user}`).all() as { id: string }[]).map((r) => r.id));

      /**
       * Review I1: a passkey-first sign-up that failed after its account was made (the passkey insert,
       * the session) leaves no account behind. Better Auth's sqlite adapter runs without transactions,
       * so the account row is already committed; any account this request made that has no passkey
       * and no provider account is removed. (`readOwner` also ignores such an account meanwhile.)
       */
      const dropAccountsWithoutCredential = (before: Set<string>): void => {
        inSavepoint(db, () => {
          for (const id of userIdsNow()) {
            if (before.has(id)) continue;
            db.prepare(
              `DELETE FROM ${AUTH_TABLES.user} WHERE id = ?
                 AND NOT EXISTS (SELECT 1 FROM ${AUTH_TABLES.passkey} WHERE userId = ?)
                 AND NOT EXISTS (SELECT 1 FROM ${AUTH_TABLES.account} WHERE userId = ?)`,
            ).run(id, id, id);
          }
        });
      };

      const stateRef = yield* SubscriptionRef.make<AuthState>(readState());
      const attemptRef = yield* SubscriptionRef.make<AuthAttemptState>({ status: "idle" });
      const signOuts = yield* PubSub.unbounded<void>();
      yield* Effect.addFinalizer(() => PubSub.shutdown(signOuts));
      const publishState = (): void => {
        const next = readState();
        const current = SubscriptionRef.getUnsafe(stateRef);
        if (JSON.stringify(next) !== JSON.stringify(current)) Effect.runSync(SubscriptionRef.set(stateRef, next));
      };

      // ---- the directory row (spec 2026-12-11): written at sign-in, on a change, daily; deleted at sign-out
      let rowOf: () => MacRow | undefined = () => undefined;
      const directoryPublishedListeners = new Set<() => void>();
      /** The row last written, as JSON (a change writes again), and when. */
      let written: { key: string; at: number } | undefined;
      let syncing: Promise<void> = Promise.resolve();
      const directoryRefreshMs = config.directoryRefreshMs ?? ACCOUNT_DIRECTORY_REFRESH_MS;
      const rememberHost = (hostId: string): void => {
        db.prepare(`INSERT INTO auth_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(DIRECTORY_HOST_KEY, hostId);
      };
      const syncDirectory = (force: boolean): Promise<void> => {
        const run = async (): Promise<void> => {
          if (worker === undefined || tokens?.get() == null || readSignedInUser() === undefined) return;
          const row = rowOf();
          if (row === undefined) {
            // Remote access went off after this Mac wrote its row: the row goes, so phones stop
            // dialing routes nothing answers on (a row from an earlier run ages out at the Worker).
            const hostId = written === undefined ? undefined : (db.prepare(`SELECT value FROM auth_meta WHERE key = ?`).get(DIRECTORY_HOST_KEY) as { value: string } | undefined)?.value;
            if (hostId !== undefined && (await worker.deleteMac(hostId))) written = undefined;
            return;
          }
          const key = JSON.stringify(row);
          if (!force && written?.key === key && Date.now() - written.at < directoryRefreshMs) return;
          if (await worker.putMac(row)) {
            written = { key, at: Date.now() };
            rememberHost(row.hostId);
            for (const listener of directoryPublishedListeners) listener();
          }
        };
        syncing = syncing.then(run, run).catch(() => undefined);
        return syncing;
      };
      if (worker !== undefined) {
        const daily = setInterval(() => void syncDirectory(true), directoryRefreshMs);
        daily.unref();
        yield* Effect.addFinalizer(() => Effect.sync(() => clearInterval(daily)));
      }
      /** The cloud host lets go of the bots that go on there: without the account this Mac could not call them back. */
      const leaveNoBots = async (): Promise<void> => {
        const raw = (db.prepare(`SELECT value FROM settings WHERE key = ?`).get(COVER_KEY) as { value: string } | undefined)?.value;
        const kept = raw === undefined ? undefined : (JSON.parse(raw) as CoverKept);
        if (worker === undefined || kept?.on !== true) return;
        if ((await worker.coverRequest("DELETE", `/${kept.macId}`)).status !== 200) return log("[account] the bots in the cloud were not called back");
        db.prepare(`UPDATE settings SET value = ? WHERE key = ?`).run(JSON.stringify({ ...kept, on: false, bots: [] }), COVER_KEY);
      };
      /** Sign-out's account part: the directory row goes (with the token still valid), then the token is revoked and forgotten. */
      const disconnectAccount = async (): Promise<void> => {
        await syncing;
        if (worker === undefined) {
          tokens?.set(null);
          return;
        }
        if (tokens?.get() != null) {
          const hostId =
            rowOf()?.hostId ?? (db.prepare(`SELECT value FROM auth_meta WHERE key = ?`).get(DIRECTORY_HOST_KEY) as { value: string } | undefined)?.value;
          if (hostId !== undefined && !(await worker.deleteMac(hostId))) log("[account] this Mac's directory row was not deleted");
          await leaveNoBots().catch(() => log("[account] the bots in the cloud were not called back"));
        }
        await worker.revoke();
        written = undefined;
      };

      /**
       * The pairing ID token round in progress (at most one: the attempt map keeps one attempt). Its
       * attempt settling any way but a token (cancel, expiry, refusal, a newer attempt) fails it.
       */
      let pairWaiter: PairWaiter | undefined;
      const settlePairWaiter = (token: string | undefined): void => {
        const waiter = pairWaiter;
        if (waiter === undefined) return;
        pairWaiter = undefined;
        Deferred.doneUnsafe(waiter.deferred, token === undefined ? Effect.fail(new Cancelled()) : Effect.succeed(token));
      };
      const attempts = makeAttemptMap(config.attemptTtlMs, (state) => {
        Effect.runSync(SubscriptionRef.set(attemptRef, state));
        if (pairWaiter !== undefined && pairWaiter.attempt.status !== "pending") settlePairWaiter(undefined);
      });
      /** Every new attempt ends the pairing round in progress (the map keeps only the newest). */
      const openAttempt = (method: AuthMethod, purpose: AttemptPurpose, hint?: AttemptHint): Attempt => {
        settlePairWaiter(undefined);
        return attempts.open(method, purpose, hint);
      };

      // Review I1: a callback counts only with the attempt's cookie AND that attempt's own flow
      // `state`; a stolen cookie with another flow, or a flow with no live attempt, never binds.
      const liveFor = (proof: FlowProof) => attempts.liveFor(attemptKeyOf(proof.cookie), proof.state);
      /** The Worker refresh token a code exchange returned, kept until its attempt binds (or another replaces it). */
      let pendingToken: { attemptId: string; token: string } | undefined;
      /** The attempt bound: its Worker token (if it brought one) is now this Mac's. */
      const keepToken = (attempt: Attempt): void => {
        const pending = pendingToken;
        pendingToken = undefined;
        if (pending === undefined || pending.attemptId !== attempt.id || tokens === undefined) return;
        tokens.set(pending.token);
        worker?.reset();
        written = undefined;
        void syncDirectory(true);
      };
      const hooks: AuthHooks = {
        passkeyTarget: (cookie): PasskeyTarget | undefined => {
          const attempt = attempts.live(attemptKeyOf(cookie));
          if (attempt === undefined) return undefined;
          const mode = modeOf(attempt);
          if (mode === "register") return { kind: "new" };
          if (mode !== "add") return undefined;
          const user = readSignedInUser();
          return user === undefined ? undefined : { kind: "existing", ...user };
        },
        validate: ({ action, providerId, sub, userId, proof }) => {
          const attempt = liveFor(proof);
          if (attempt === undefined) return ATTEMPT_DEAD;
          // Review R2: a link happens only in the explicit link flow, for the signed-in owner, or as
          // the claim of a legacy owner (below) by a sign-in.
          if (action === "link-account") {
            if (attempt.purpose === "sign-in") {
              const owner = readOwner();
              return providerId === ACCOUNT_PROVIDER_ID && owner !== undefined && owner.userId === userId && claimable(owner) ? undefined : NOT_OWNER;
            }
            const target = attempt.purpose === "link-account" ? linkTarget() : undefined;
            return providerId === ACCOUNT_PROVIDER_ID && target !== undefined && userId === target.userId ? undefined : NOT_OWNER;
          }
          if (attempt.purpose !== "sign-in") return NOT_OWNER;
          const owner = readOwner();
          if (owner === undefined) return undefined;
          if (providerId !== ACCOUNT_PROVIDER_ID || sub === undefined) return NOT_OWNER;
          // Any account signs in once nobody is signed in: a sign-out ended all the last one had here.
          const me = readSignedInUser();
          return me === undefined || accountSubOf(me.userId) === sub ? undefined : NOT_OWNER;
        },
        accountLinked: (account, proof) => {
          const attempt = liveFor(proof);
          if (attempt === undefined || attempt.purpose !== "link-account" || account.providerId !== ACCOUNT_PROVIDER_ID) return;
          attempts.bind(attempt.id);
          keepToken(attempt);
        },
        // Adding a passkey never signs anyone in: only a sign-in attempt makes a session.
        mayCreateSession: (proof) => liveFor(proof)?.purpose === "sign-in",
        sessionCreated: (session, proof) => {
          const attempt = liveFor(proof);
          // The owner rule, once more: while one account is signed in, no other's session binds.
          const me = readSignedInUser();
          const mayBind = me === undefined || me.userId === session.userId;
          if (attempt === undefined || attempt.purpose !== "sign-in" || !mayBind) {
            db.prepare(`DELETE FROM ${AUTH_TABLES.session} WHERE id = ?`).run(session.id);
            return;
          }
          // One signed-in session per Mac: this one replaces any earlier.
          inSavepoint(db, () => {
            db.prepare(`DELETE FROM ${AUTH_TABLES.session} WHERE id <> ?`).run(session.id);
            db.prepare(`INSERT INTO auth_binding (session_id, method, bound_at) VALUES (?, ?, ?)`).run(
              session.id,
              attempt.method,
              new Date().toISOString(),
            );
            // The Mac is this account's from now on.
            db.prepare(`INSERT INTO auth_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(OWNER_KEY, session.userId);
          });
          attempts.bind(attempt.id);
          keepToken(attempt);
          publishState();
        },
        workerToken: (token, proof) => {
          const attempt = liveFor(proof);
          if (attempt === undefined || attempt.method !== "account" || (attempt.purpose !== "sign-in" && attempt.purpose !== "link-account")) return;
          pendingToken = { attemptId: attempt.id, token };
        },
      };

      let port: number | undefined;
      let localhostTaken = false;
      let built: { key: string; auth: BetterAuthInstance } | undefined;
      const authInstance = (): BetterAuthInstance | undefined => {
        if (port === undefined) return undefined;
        const origin = `http://localhost:${port}`;
        const key = JSON.stringify([origin, discoveryUrl ?? null]);
        if (built?.key !== key) {
          built = {
            key,
            auth: makeBetterAuth({
              origin,
              secret,
              db,
              accountDiscoveryUrl: discoveryUrl ?? null,
              hooks,
              failPasskeyInsertFile: config.failPasskeyInsertFile,
            }),
          };
        }
        return built.auth;
      };

      const attemptCookies = (attempt: Attempt, sameSite: "Lax" | "Strict"): [string, string][] => {
        const ttlS = Math.max(1, Math.ceil((attempt.expiresAt - Date.now()) / MS_PER_SECOND));
        const slot: CookieSlot = attempt.method;
        return [ATTEMPT_COOKIES[slot], ATTEMPT_COOKIES.done].map(({ name, path }) => [
          "set-cookie",
          `${name}=${attempt.key ?? ""}; Path=${path}; Max-Age=${ttlS}; HttpOnly; SameSite=${sameSite}`,
        ]);
      };

      /** `/auth/begin` for a passkey attempt: the ceremony page, in the mode the attempt allows now. */
      const beginPasskey = (attempt: Attempt): Response => {
        const mode = modeOf(attempt);
        if (mode === undefined || authInstance() === undefined) {
          attempts.fail(attempt.id);
          return page(HTTP_GONE, ceremonyPage(PAGE_COPY.didntFinish, PAGE_COPY.didntFinishNote));
        }
        const user = mode === "add" ? readSignedInUser() : undefined;
        const html = passkeyPage(
          mode,
          {
            script: AUTH_CEREMONY_SCRIPT_PATH,
            done: AUTH_DONE_PATH,
            registerOptions: `${PASSKEY_API_PREFIX}/generate-register-options`,
            verifyRegistration: `${PASSKEY_API_PREFIX}/verify-registration`,
            authenticateOptions: `${PASSKEY_API_PREFIX}/generate-authenticate-options`,
            verifyAuthentication: `${PASSKEY_API_PREFIX}/verify-authentication`,
          },
          { name: PASSKEY_NAME_MAX, email: PASSKEY_EMAIL_MAX },
          user === undefined ? undefined : `${user.name} · ${user.email}`,
        );
        // Same-site fetches only (the page's own): `Strict` is enough and narrower.
        const response = page(HTTP_OK, html, attemptCookies(attempt, "Strict"));
        response.headers.set("content-security-policy", PASSKEY_PAGE_CSP);
        return response;
      };

      /**
       * The ways in the Worker offers (its discovery's `aftermath_providers`), read once in the
       * background; `undefined` until then or when it could not be read (the screens show them all).
       */
      let offeredProviders: readonly AccountProvider[] | undefined;
      /** `idle` (read it on the next options call), `reading`, or `read` (a document came back: never again). */
      let providersRead: "idle" | "reading" | "read" = "idle";
      const readProviders = (): void => {
        if (providersRead !== "idle" || discoveryUrl === undefined) return;
        providersRead = "reading";
        void fetch(discoveryUrl, { signal: AbortSignal.timeout(OIDC_FETCH_TIMEOUT_MS) })
          .then((response) => (response.ok ? (response.json() as Promise<{ aftermath_providers?: unknown }>) : null))
          .then((doc) => {
            const listed = doc?.aftermath_providers;
            if (Array.isArray(listed)) offeredProviders = ACCOUNT_PROVIDERS.filter((p) => listed.includes(p));
            // A Worker that does not list them is asked once; an unreachable one again later.
            providersRead = doc === null ? "idle" : "read";
          })
          .catch(() => {
            providersRead = "idle";
          });
      };
      /** The Worker's `/authorize` URL with the attempt's hints: straight to Apple or Google, or the link sent at once. */
      const withHints = (location: string, hint: AttemptHint): string => {
        if (hint.provider === undefined) return location;
        const url = new URL(location);
        url.searchParams.set(ACCOUNT_PROVIDER_PARAM, hint.provider);
        if (hint.provider === "email" && hint.email !== undefined) url.searchParams.set(ACCOUNT_LOGIN_HINT_PARAM, hint.email);
        return url.toString();
      };

      const pairRedirectUri = (): string => `http://localhost:${port}${ACCOUNT_CALLBACK_PATH}`;
      /** The Worker's authorize and token endpoints (its discovery document). */
      const pairEndpoints = async (): Promise<{ authorize: string; token: string } | null> => {
        if (discoveryUrl === undefined) return null;
        const response = await fetch(discoveryUrl, { signal: AbortSignal.timeout(OIDC_FETCH_TIMEOUT_MS) }).catch(() => null);
        if (response === null || !response.ok) return null;
        const doc = (await response.json().catch(() => null)) as { authorization_endpoint?: unknown; token_endpoint?: unknown } | null;
        if (typeof doc?.authorization_endpoint !== "string" || typeof doc.token_endpoint !== "string") return null;
        return { authorize: doc.authorization_endpoint, token: doc.token_endpoint };
      };

      /** `/auth/begin` for a pairing round: straight to the Worker, with the waiter's nonce and PKCE. */
      const beginPair = async (attempt: Attempt): Promise<Response> => {
        const waiter = pairWaiter;
        const endpoints = await pairEndpoints();
        if (waiter === undefined || waiter.attempt !== attempt || endpoints === null || port === undefined) {
          attempts.fail(attempt.id);
          return page(HTTP_GONE, ceremonyPage(PAGE_COPY.didntFinish, PAGE_COPY.didntFinishNote));
        }
        const state = randomBytes(OAUTH_STATE_BYTES).toString("base64url");
        attempts.setState(attempt.id, state);
        const target = new URL(endpoints.authorize);
        target.searchParams.set("response_type", "code");
        target.searchParams.set("client_id", ACCOUNT_DESKTOP_CLIENT);
        target.searchParams.set("redirect_uri", pairRedirectUri());
        target.searchParams.set("scope", PAIR_SCOPE);
        target.searchParams.set("state", state);
        target.searchParams.set("nonce", waiter.nonce);
        target.searchParams.set("code_challenge", createHash("sha256").update(waiter.verifier).digest("base64url"));
        target.searchParams.set("code_challenge_method", "S256");
        const headers = new Headers(CEREMONY_HEADERS);
        headers.set("location", target.toString());
        for (const [name, value] of attemptCookies(attempt, "Lax")) headers.append(name, value);
        return new Response(null, { status: HTTP_FOUND, headers });
      };

      /** The Worker's redirect back for a pairing round: the code exchanged here, the ID token handed to the waiter. */
      const pairCallback = async (attempt: Attempt, url: URL): Promise<Response> => {
        const waiter = pairWaiter;
        const code = url.searchParams.get("code");
        let token: string | undefined;
        if (waiter !== undefined && waiter.attempt === attempt && code !== null && code !== "") {
          const endpoints = await pairEndpoints();
          const answer =
            endpoints === null
              ? null
              : await fetch(endpoints.token, {
                  method: "POST",
                  headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
                  body: new URLSearchParams({
                    grant_type: "authorization_code",
                    code,
                    redirect_uri: pairRedirectUri(),
                    client_id: ACCOUNT_DESKTOP_CLIENT,
                    code_verifier: waiter.verifier,
                  }),
                  signal: AbortSignal.timeout(OIDC_FETCH_TIMEOUT_MS),
                }).catch(() => null);
          const body = answer?.ok === true ? ((await answer.json().catch(() => null)) as { id_token?: unknown; refresh_token?: unknown } | null) : null;
          if (typeof body?.id_token === "string" && body.id_token !== "") token = body.id_token;
          // The round's own refresh token is not wanted (this Mac keeps the sign-in's): ended at once.
          if (typeof body?.refresh_token === "string" && body.refresh_token !== "") void revokeStray(body.refresh_token);
        }
        const headers = new Headers(CEREMONY_HEADERS);
        if (token === undefined) {
          attempts.fail(attempt.id);
          const error = url.searchParams.get("error") === ACCESS_DENIED ? ACCESS_DENIED : CALLBACK_FAILED;
          headers.set("location", `${AUTH_DONE_PATH}?error=${error}`);
        } else {
          settlePairWaiter(token);
          attempts.bind(attempt.id);
          headers.set("location", AUTH_DONE_PATH);
        }
        return new Response(null, { status: HTTP_FOUND, headers });
      };

      /** Revokes a refresh token this Mac does not keep (best effort). */
      const revokeStray = async (refreshToken: string): Promise<void> => {
        if (discoveryUrl === undefined) return;
        const response = await fetch(discoveryUrl, { signal: AbortSignal.timeout(OIDC_FETCH_TIMEOUT_MS) }).catch(() => null);
        const doc = response?.ok === true ? ((await response.json().catch(() => null)) as { revocation_endpoint?: unknown } | null) : null;
        if (typeof doc?.revocation_endpoint !== "string") return;
        await fetch(doc.revocation_endpoint, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ client_id: ACCOUNT_DESKTOP_CLIENT, token: refreshToken, token_type_hint: "refresh_token" }),
          signal: AbortSignal.timeout(OIDC_FETCH_TIMEOUT_MS),
        }).catch(() => null);
      };

      const begin = async (url: URL): Promise<Response> => {
        const attempt = attempts.begin(url.searchParams.get(AUTH_ATTEMPT_PARAM) ?? "");
        if (attempt === undefined) return page(HTTP_GONE, ceremonyPage(PAGE_COPY.didntFinish, PAGE_COPY.didntFinishNote));
        if (attempt.purpose === "pair") return beginPair(attempt);
        if (attempt.method === "passkey") return beginPasskey(attempt);
        const auth = authInstance();
        if (auth === undefined || authUrl === undefined) {
          attempts.fail(attempt.id);
          return page(HTTP_GONE, ceremonyPage(PAGE_COPY.unavailable, PAGE_COPY.didntFinishNote));
        }
        // In-process: no Better Auth route but the callback is reachable over HTTP (`handleApi`).
        let started: Response | null;
        if (attempt.purpose === "link-account") {
          // Review R2: the explicit link, for the signed-in owner only (checked again at the callback).
          const target = linkTarget();
          const link = (auth.api as unknown as Record<string, (args: unknown) => Promise<Response>>).aftermathLinkProvider;
          started =
            target === undefined || link === undefined
              ? null
              : await link({
                  body: { providerId: ACCOUNT_PROVIDER_ID, ...target, callbackURL: AUTH_DONE_PATH, errorCallbackURL: AUTH_DONE_PATH },
                  headers: new Headers(),
                  asResponse: true,
                }).catch(() => null);
        } else if (attempt.purpose === "sign-in") {
          started = await auth.api
            .signInSocial({
              body: { provider: ACCOUNT_PROVIDER_ID, callbackURL: AUTH_DONE_PATH, errorCallbackURL: AUTH_DONE_PATH, disableRedirect: true },
              headers: new Headers(),
              asResponse: true,
            })
            .catch(() => null);
        } else {
          started = null;
        }
        const body = started === null ? null : ((await started.json().catch(() => null)) as { url?: unknown } | null);
        const location = typeof body?.url === "string" ? body.url : undefined;
        const state = location === undefined ? undefined : stateOfUrl(location);
        if (started === null || !started.ok || location === undefined || state === undefined) {
          attempts.fail(attempt.id);
          return page(HTTP_GONE, ceremonyPage(PAGE_COPY.didntFinish, PAGE_COPY.didntFinishNote));
        }
        // The flow this attempt began: its callback must carry exactly this state.
        attempts.setState(attempt.id, state);
        const headers = new Headers(CEREMONY_HEADERS);
        headers.set("location", attempt.purpose === "sign-in" ? withHints(location, attempt.hint) : location);
        for (const cookie of started.headers.getSetCookie()) headers.append("set-cookie", cookie);
        // The Worker's redirect back is a cross-site top-level navigation: `Lax` lets it carry the cookie.
        for (const [name, value] of attemptCookies(attempt, "Lax")) headers.append(name, value);
        return new Response(null, { status: HTTP_FOUND, headers });
      };

      const done = (request: Request, url: URL): Response => {
        const cookies = parseCookies(request.headers.get("cookie"));
        const clear: [string, string][] = [
          ...[...cookies.keys()].filter((name) => CLEARED_COOKIE.test(name) && !OUR_COOKIE.test(name)).map((name): [string, string] => ["set-cookie", expiredCookie(name)]),
          // Each on its own path, whether or not this request carried it (only the done one reaches here).
          ...Object.values(ATTEMPT_COOKIES).map(({ name, path }): [string, string] => ["set-cookie", expiredCookie(name, path)]),
        ];
        const key = cookies.get(DONE_ATTEMPT_COOKIE);
        const attempt = key === undefined ? undefined : attempts.peek(key);
        // A sign-in that went through the Worker ends on the Worker's branded page: here it is only
        // a redirect, after the attempt is settled and every cookie cleared. A passkey ceremony
        // never left this origin, so its result page stays here (as does everything without a Worker).
        const toWorker = authUrl !== undefined && (attempt === undefined || attempt.method === "account");
        const end = (result: WorkerDoneResult, status: number, html: () => string): Response => {
          if (!toWorker) return page(status, html(), clear);
          const headers = new Headers(CEREMONY_HEADERS);
          headers.set("location", workerDoneUrl(authUrl, result));
          for (const [name, value] of clear) headers.append(name, value);
          return new Response(null, { status: HTTP_FOUND, headers });
        };
        if (attempt?.status === "bound" && attempt.purpose === "add-passkey") {
          // A passkey ceremony: always this origin's own page.
          return page(HTTP_OK, ceremonyPage(PAGE_COPY.passkeyAdded, PAGE_COPY.passkeyAddedNote), clear);
        }
        if (attempt?.status === "bound" && attempt.purpose === "pair") {
          return end("pair-verified", HTTP_OK, () => ceremonyPage(PAGE_COPY.pairVerified, PAGE_COPY.pairVerifiedNote));
        }
        if (attempt?.status === "bound" && attempt.purpose === "link-account") {
          return end("linked", HTTP_OK, () => ceremonyPage(PAGE_COPY.accountLinked, PAGE_COPY.accountLinkedNote));
        }
        if (attempt?.status === "bound") {
          return end("signed-in", HTTP_OK, () => {
            const state = SubscriptionRef.getUnsafe(stateRef);
            const who = state.signedIn ? `${state.name ?? ""} · ${state.email ?? ""}` : undefined;
            return ceremonyPage(PAGE_COPY.signedIn, PAGE_COPY.signedInNote, who);
          });
        }
        const error = url.searchParams.get("error") ?? "";
        if (REFUSED_CODES.has(error) && attempt !== undefined && attempt.status === "pending") {
          attempts.refuse(attempt.id);
          return end("refused", HTTP_OK, () => ceremonyPage(PAGE_COPY.refused, PAGE_COPY.refusedNote));
        }
        if (attempt !== undefined && attempt.status === "pending") attempts.fail(attempt.id);
        return end(error === ACCESS_DENIED ? "cancelled" : "failed", HTTP_GONE, () => ceremonyPage(PAGE_COPY.didntFinish, PAGE_COPY.didntFinishNote));
      };

      /**
       * The passkey routes (opened on purpose; see the header). Every refusal is a bare 404, the
       * same as a closed route: a caller learns nothing about attempts.
       */
      const passkeyApi = async (request: Request, url: URL): Promise<Response> => {
        const route = PASSKEY_ROUTES[url.pathname];
        if (route === undefined || request.method !== route.method || port === undefined) return notFound();
        // A browser says where a request comes from: only this origin's own page may call these.
        const origin = `http://localhost:${port}`;
        const fetchSite = request.headers.get("sec-fetch-site");
        const from = request.headers.get("origin");
        if ((fetchSite !== null && fetchSite !== "same-origin") || (from !== null && from !== origin)) return notFound();
        const key = attemptKeyOf(request.headers.get("cookie"));
        const attempt = attempts.live(key);
        const mode = attempt === undefined ? undefined : modeOf(attempt);
        if (attempt === undefined || mode === undefined) return notFound();
        if ((route.kind === "authenticate") !== (mode === "authenticate")) return notFound();
        const auth = authInstance();
        if (auth === undefined) return new Response(null, { status: HTTP_GONE });
        const headers = withoutFlow(request.headers);

        if (route.step === "options") {
          const response = await auth.handler(new Request(url, { method: "GET", headers })).catch(() => null);
          if (response === null) return new Response(null, { status: HTTP_GONE });
          const text = await response.text();
          if (!response.ok) return new Response(text, { status: response.status, headers: response.headers });
          let challenge: unknown;
          try {
            challenge = (JSON.parse(text) as { challenge?: unknown }).challenge;
          } catch {
            challenge = undefined;
          }
          if (typeof challenge !== "string" || challenge === "") return new Response(null, { status: HTTP_GONE });
          // This attempt's flow is now this challenge (a retry hands out a new one, which replaces it).
          attempts.setState(attempt.id, challenge);
          return new Response(text, { status: response.status, headers: response.headers });
        }

        if (Number(request.headers.get("content-length") ?? "0") > PASSKEY_BODY_MAX_BYTES) return new Response(null, { status: HTTP_PAYLOAD_TOO_LARGE });
        const text = await request.text();
        if (Buffer.byteLength(text) > PASSKEY_BODY_MAX_BYTES) return new Response(null, { status: HTTP_PAYLOAD_TOO_LARGE });
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          return new Response(null, { status: HTTP_BAD_REQUEST });
        }
        // The response must sign the challenge this attempt was last handed, nothing else.
        const challenge = challengeOf(body);
        if (challenge === undefined || attempts.liveFor(key, challenge) !== attempt) return notFound();
        headers.set(FLOW_HEADER, challenge);
        headers.set("content-type", "application/json");
        headers.delete("content-length");
        // Only what the ceremony needs goes on: a registration makes a session only for a new account.
        const response = (body as { response?: unknown }).response;
        const forwarded = route.kind === "register" ? { response, createSession: mode === "register" } : { response };
        const signUp = route.kind === "register" && mode === "register";
        const before = signUp ? userIdsNow() : undefined;
        const answer = await auth.handler(new Request(url, { method: "POST", headers, body: JSON.stringify(forwarded) })).catch(() => null);
        if ((answer === null || !answer.ok) && before !== undefined) dropAccountsWithoutCredential(before);
        if (answer === null) return new Response(null, { status: HTTP_GONE });
        if (!answer.ok) return new Response(await answer.text(), { status: answer.status, headers: answer.headers });
        // A new session binds in the session hook; an added passkey ends its attempt here.
        if (mode === "add") attempts.bind(attempt.id);
        // The answer names the session (its token too): the page gets `{ ok: true }`, and of the
        // cookies only Better Auth's own bookkeeping ones (`/auth/done` takes them back). The session
        // cookie is dropped (review M3): nothing uses it, and `Path=/` would reach every localhost app.
        const out = new Headers({ "content-type": "application/json", "cache-control": "no-store" });
        for (const cookie of answer.headers.getSetCookie()) if (!SESSION_COOKIE.test(cookie)) out.append("set-cookie", cookie);
        return new Response(JSON.stringify({ ok: true }), { status: HTTP_OK, headers: out });
      };

      return {
        state: SubscriptionRef.changes(stateRef),
        attempt: SubscriptionRef.changes(attemptRef),
        owner: Effect.sync(() => Option.fromNullishOr(readOwner())),
        signedIn: Effect.sync(() => readState().signedIn),
        account: Effect.sync(() => {
          const me = readSignedInUser();
          return me === undefined ? undefined : { ...me, accountSub: accountSubOf(me.userId) ?? null };
        }),
        freshIdToken: (nonce) =>
          Effect.suspend(() => {
            const me = readSignedInUser();
            if (me === undefined || discoveryUrl === undefined || accountSubOf(me.userId) === undefined || port === undefined || localhostTaken) {
              return Effect.fail(new NoAccount());
            }
            const attempt = openAttempt("account", "pair");
            const waiter: PairWaiter = {
              attempt,
              nonce,
              verifier: randomBytes(PKCE_VERIFIER_BYTES).toString("base64url"),
              deferred: Deferred.makeUnsafe<string, Cancelled>(),
            };
            pairWaiter = waiter;
            const token = Deferred.await(waiter.deferred).pipe(
              // The pairing gave up waiting: the round ends too (its attempt binds nothing).
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  if (pairWaiter === waiter && attempt.status === "pending") attempts.cancel();
                }),
              ),
            );
            return Effect.succeed({ url: `http://localhost:${port}${AUTH_BEGIN_PATH}?${AUTH_ATTEMPT_PARAM}=${attempt.id}`, token });
          }),
        accountVerification: Effect.sync(() => ({ discoveryUrl })),
        connectedAccount: Effect.sync(() => {
          if (discoveryUrl === undefined || tokens?.get() == null) return undefined;
          const me = readSignedInUser();
          const sub = me === undefined ? undefined : accountSubOf(me.userId);
          return me === undefined || sub === undefined ? undefined : { sub, userId: me.userId, name: me.name, email: me.email };
        }),
        setDirectoryRow: (row) => {
          rowOf = row;
          void syncDirectory(false);
        },
        directoryChanged: () => void syncDirectory(false),
        onDirectoryPublished: (cb) => {
          directoryPublishedListeners.add(cb);
          return () => {
            directoryPublishedListeners.delete(cb);
          };
        },
        machineHostToken: (hostId, nonce) =>
          Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.hostToken(hostId, nonce))),
        relayTicket: (hostId, role) => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.relayTicket(hostId, role)),
        accountConnected: () => worker !== undefined && tokens?.get() != null,
        directoryMachines: Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.listMachines())),
        removeDirectoryMachine: (hostId) =>
          Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.deleteMac(hostId))),
        cloudHosts: Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.listCloudHosts())),
        sharedBoards: (remote) => Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.sharedBoards(remote))),
        wakeCloudHost: (hostId) => Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.wakeCloudHost(hostId))),
        createCloudHost: (name, size) => Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.createCloudHost(name, size))),
        cloudBilling: (teamId) => Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.cloudBilling(teamId))),
        cloudBillingRequest: (...args) => Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.cloudBillingRequest(...args))),
        cloudUsage: Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.cloudUsage())),
        teamsRequest: (method, path, body) =>
          Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.teamsRequest(method, path, body))),
        teamPolicyToken: (teamId) =>
          Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.teamPolicyToken(teamId))),
        setCloudLimit: (period, usd) => Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.setCloudLimit(period, usd))),
        sleepCloudHost: (hostId) => Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.sleepCloudHost(hostId))),
        removeCloudHost: (hostId) => Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.removeCloudHost(hostId))),
        pushRelayReady: Effect.sync(() => worker !== undefined && tokens?.get() != null),
        hookRequest: (...args) => Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.hookRequest(...args))),
        coverRequest: (...args) => Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.coverRequest(...args))),
        shareRequest: (...args) => Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.shareRequest(...args))),
        pushSend: (push) => Effect.promise(() => (worker === undefined || tokens?.get() == null ? Promise.resolve(undefined) : worker.pushSend(push))),
        onSignOut: Stream.fromPubSub(signOuts),
        start: (method, purpose, hint = {}) =>
          Effect.suspend(() => {
            const unavailable = (reason: AuthUnavailable["reason"]) => Effect.fail(new AuthUnavailable({ reason }));
            if (method === "account") {
              if (purpose !== "sign-in" && purpose !== "link-account") return unavailable("method-unavailable");
              if (authUrl === undefined) return unavailable("account-not-set-up");
              // Linking is for the signed-in owner with no Worker account yet (`/auth/begin` and the callback check again).
              if (purpose === "link-account" && readSignedInUser() === undefined) return unavailable("not-signed-in");
              if (purpose === "link-account" && linkTarget() === undefined) return unavailable("method-unavailable");
            } else {
              if (purpose !== "sign-in" && purpose !== "add-passkey") return unavailable("method-unavailable");
              // A passkey is added only to the account signed in here (`/auth/begin` checks again).
              if (purpose === "add-passkey" && readSignedInUser() === undefined) return unavailable("not-signed-in");
              // Passkey-first sign-up only while there is no account sign-in (spec Goal 1).
              if (purpose === "sign-in" && readOwner() === undefined && authUrl !== undefined) return unavailable("method-unavailable");
            }
            if (port === undefined) return Effect.fail(new AuthUnavailable({ reason: "method-unavailable" }));
            if (localhostTaken) return Effect.fail(new AuthUnavailable({ reason: "localhost-taken" }));
            // Hints only steer account sign-in; an email hint only with the email way in.
            const kept: AttemptHint =
              method !== "account" || purpose !== "sign-in" || hint.provider === undefined
                ? {}
                : hint.provider === "email" && hint.email !== undefined && hint.email.trim() !== ""
                  ? { provider: "email", email: hint.email.trim() }
                  : { provider: hint.provider };
            const attempt = openAttempt(method, purpose, kept);
            return Effect.succeed({ url: `http://localhost:${port}${AUTH_BEGIN_PATH}?${AUTH_ATTEMPT_PARAM}=${attempt.id}` });
          }),
        cancel: Effect.sync(() => attempts.cancel()),
        options: Effect.sync(() => {
          const me = readSignedInUser();
          const owner = readOwner();
          readProviders();
          return {
            ...(offeredProviders === undefined ? {} : { providers: offeredProviders }),
            account: authUrl !== undefined,
            ownerExists: owner !== undefined,
            accountLinked: me !== undefined && accountSubOf(me.userId) !== undefined,
            accountConnected: authUrl !== undefined && me !== undefined && tokens?.get() != null,
          } satisfies SignInOptions;
        }),
        listPasskeys: Effect.sync(() => {
          const me = readSignedInUser();
          if (me === undefined) return [];
          const rows = db
            .prepare(`SELECT id, credentialID AS credentialId, createdAt FROM ${AUTH_TABLES.passkey} WHERE userId = ? ORDER BY createdAt, rowid`)
            .all(me.userId) as { id: string; credentialId: string; createdAt: unknown }[];
          return rows.map((r) => ({ id: r.id, credentialId: r.credentialId, createdAt: r.createdAt === null ? null : String(r.createdAt) }));
        }),
        // Review R3: one of the signed-in account's passkeys, never its last way to sign in.
        deletePasskey: (id) =>
          Effect.suspend(() => {
            const me = readSignedInUser();
            if (me === undefined) return Effect.fail(new PasskeyDeleteRefused({ reason: "not-signed-in" }));
            let refusal: PasskeyDeleteRefused["reason"] | undefined;
            inSavepoint(db, () => {
              const mine = db.prepare(`SELECT 1 FROM ${AUTH_TABLES.passkey} WHERE id = ? AND userId = ?`).get(id, me.userId);
              if (mine === undefined) {
                refusal = "not-found";
                return;
              }
              const count = Number((db.prepare(`SELECT count(*) AS n FROM ${AUTH_TABLES.passkey} WHERE userId = ?`).get(me.userId) as { n: number }).n);
              // Only a Worker account still signs in here (an old provider's account row does not).
              const accounts = authUrl === undefined ? 0 : accountSubOf(me.userId) === undefined ? 0 : 1;
              if (count <= 1 && accounts === 0) {
                refusal = "last-credential";
                return;
              }
              db.prepare(`DELETE FROM ${AUTH_TABLES.passkey} WHERE id = ? AND userId = ?`).run(id, me.userId);
            });
            return refusal === undefined ? Effect.void : Effect.fail(new PasskeyDeleteRefused({ reason: refusal }));
          }),
        signOut: Effect.gen(function* () {
          // The directory row and the Worker token go first, while the token still works.
          yield* Effect.promise(() => disconnectAccount().catch(() => log("[account] disconnecting at sign-out failed")));
          yield* Effect.sync(() => {
            inSavepoint(db, () => db.exec(`DELETE FROM auth_binding; DELETE FROM ${AUTH_TABLES.session};`));
            publishState();
          });
          yield* PubSub.publish(signOuts, undefined);
        }),
        setPort: (bound, taken) => {
          port = bound;
          localhostTaken = taken;
        },
        // Review I1: an allowlist. Over HTTP only the account callback (GET, at the loopback redirect
        // URI) reaches Better Auth; every other `/api/auth/*` route, the core callback path
        // included, answers 404. `/auth/begin` starts the flow in-process. A route is opened here only
        // on purpose, behind its own guard.
        handleApi: async (request) => {
          const url = new URL(request.url);
          if (PASSKEY_ROUTES[url.pathname] !== undefined) return passkeyApi(request, url);
          if (request.method !== "GET" || url.pathname !== ACCOUNT_CALLBACK_PATH) return new Response(null, { status: HTTP_NOT_FOUND });
          // A pairing round's callback (its attempt cookie AND its own state): handled here, never by Better Auth.
          const pairing = attempts.liveFor(attemptKeyOf(request.headers.get("cookie")), url.searchParams.get("state") ?? undefined);
          if (pairing?.purpose === "pair") return pairCallback(pairing, url);
          const auth = authInstance();
          if (auth === undefined || authUrl === undefined) return new Response(null, { status: HTTP_GONE });
          url.pathname = CORE_CALLBACK_PATH;
          const response = await auth.handler(new Request(url, { method: "GET", headers: withoutFlow(request.headers) })).catch(() => null);
          // Success and the errors Better Auth knows to send back land on `/auth/done`; anything
          // else (its own error page, a 5xx, a thrown SQLITE_BUSY) is sent there too, where the
          // attempt ends as "Sign-in didn't finish" and every cookie is cleared.
          const location = response?.headers.get("location") ?? null;
          if (response !== null && response.status === HTTP_FOUND && location !== null && new URL(location, url).pathname === AUTH_DONE_PATH) {
            return response;
          }
          const headers = new Headers(CEREMONY_HEADERS);
          headers.set("location", `${AUTH_DONE_PATH}?error=${CALLBACK_FAILED}`);
          return new Response(null, { status: HTTP_FOUND, headers });
        },
        handleCeremony: async (request) => {
          const url = new URL(request.url);
          if (request.method !== "GET") return new Response(null, { status: HTTP_METHOD_NOT_ALLOWED });
          if (url.pathname === AUTH_BEGIN_PATH) return begin(url);
          if (url.pathname === AUTH_DONE_PATH) return done(request, url);
          if (url.pathname === AUTH_CEREMONY_SCRIPT_PATH) return new Response(ceremonyScript, { status: HTTP_OK, headers: SCRIPT_HEADERS });
          return new Response(null, { status: HTTP_NOT_FOUND });
        },
      } satisfies AuthServiceShape;
    }),
  );
