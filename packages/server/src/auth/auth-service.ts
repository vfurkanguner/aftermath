import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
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
  GOOGLE_PROVIDER_ID,
  PASSKEY_API_PREFIX,
  PASSKEY_EMAIL_MAX,
  PASSKEY_NAME_MAX,
  PasskeyDeleteRefused,
  type PasskeyInfo,
  type SignInOptions,
} from "@aftermath/contracts";
import ceremonyScript from "virtual:aftermath-ceremony-bundle";
import { Context, Data, Deferred, Effect, Layer, Option, PubSub, Stream, SubscriptionRef } from "effect";
import type { BootSecrets } from "../boot.js";
import {
  AUTH_TABLES,
  type AuthHooks,
  type BetterAuthInstance,
  CORE_CALLBACK_PATH,
  FLOW_HEADER,
  type FlowProof,
  GOOGLE_CALLBACK_PATH,
  makeBetterAuth,
  type PasskeyTarget,
} from "./better-auth.js";
import { type Attempt, type AttemptPurpose, makeAttemptMap } from "./attempts.js";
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
} from "./ceremony-page.js";

/*
 * Sign-in on this Mac (remote-access spec, "Sign-in (each Mac)"). Owns Better Auth, the attempt
 * map and the two answers the rest of the server reads: who the owner is, and whether this Mac is
 * signed in. Local use never depends on it (owner): only remote access asks `signedIn`.
 *
 * The owner rule: the first account that signs in on this Mac is its owner; once it exists no
 * other account is made or signed in (`validateUserInfo` refuses any Google `sub` but the owner's).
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
 * `Path=/` cookie would reach every other `localhost` app's every path): the Google callback, the
 * passkey routes and `/auth/done`. One cookie name per path: a response keeps one cookie per name
 * (Effect's `Cookies`), so two paths of one name would collapse into one. `/auth/done` expires all.
 */
const PASSKEY_ATTEMPT_COOKIE = "aftermath_auth_passkey";
const DONE_ATTEMPT_COOKIE = "aftermath_auth_done";
const ATTEMPT_COOKIES: Readonly<Record<"google" | "passkey" | "done", { name: string; path: string }>> = {
  google: { name: ATTEMPT_COOKIE, path: GOOGLE_CALLBACK_PATH },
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
/** `validateUserInfo` refusals; `/auth/done?error=` carries them. */
const NOT_OWNER = "not_owner";
/** The callback ended anywhere but `/auth/done` (Better Auth's error page, a 5xx, an exception). */
const CALLBACK_FAILED = "callback_failed";
const ATTEMPT_DEAD = "attempt_not_live";
/**
 * Better Auth's answer when a Google account meets a local account it may not link to by itself
 * (implicit linking is off): for this Mac that is another account, refused like `not_owner`.
 */
const ACCOUNT_NOT_LINKED = "account_not_linked";
const REFUSED_CODES: ReadonlySet<string> = new Set([NOT_OWNER, ACCOUNT_NOT_LINKED]);
const SIGNED_OUT: AuthState = { signedIn: false, name: null, email: null, method: null };

export interface Owner {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly googleSub: string | null;
}

/** The signed-in account has no Google account here (or Google is not set up): no fresh ID token. */
export class NoGoogle extends Data.TaggedError("NoGoogle")<{}> {}
/** The fresh ID token round ended without a token (cancelled, expired, refused, replaced). */
export class Cancelled extends Data.TaggedError("Cancelled")<{}> {}

/** The account signed in on this Mac, as a pairing client states it. */
export interface SignedInAccount {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
  readonly googleSub: string | null;
}

export interface AuthServiceShape {
  readonly state: Stream.Stream<AuthState>;
  readonly attempt: Stream.Stream<AuthAttemptState>;
  readonly owner: Effect.Effect<Option.Option<Owner>>;
  readonly signedIn: Effect.Effect<boolean>;
  /**
   * When the owner's current session signed in (its binding's ISO time); undefined when signed out.
   * Remote closing patch (I1): no live pairing may be older than it.
   */
  readonly signedInAt: Effect.Effect<string | undefined>;
  /** The account signed in here, if any. */
  readonly account: Effect.Effect<SignedInAccount | undefined>;
  /**
   * A fresh Google ID token for a pairing, its `nonce` claim exactly `nonce` (remote-access spec,
   * "Pairing protocol", step 3): a short system-browser round as the signed-in account. `url` is the
   * single-use `/auth/begin` URL the renderer opens; `token` waits for the callback. Never stored.
   */
  readonly freshIdToken: (nonce: string) => Effect.Effect<{ readonly url: string; readonly token: Effect.Effect<string, Cancelled> }, NoGoogle>;
  /** What the host checks a pairing client's ID token against: the discovery URL and this Mac's client id. */
  readonly googleVerification: Effect.Effect<{ readonly discoveryUrl: string; readonly clientId: string | undefined }>;
  /** One element per sign-out (Tasks 4 and 10 end remote access on it). */
  readonly onSignOut: Stream.Stream<void>;
  readonly start: (method: AuthMethod, purpose: AuthPurpose) => Effect.Effect<{ url: string }, AuthUnavailable>;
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
  /** Google's discovery URL, or the fake issuer's in a dev-profile test. */
  readonly discoveryUrl: string;
  readonly attemptTtlMs: number | undefined;
  /** E2E only: while this file exists, storing a passkey fails. */
  readonly failPasskeyInsertFile?: string | undefined;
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
  readonly loginHint: string;
  readonly deferred: Deferred.Deferred<string, Cancelled>;
}

/** The pairing round's authorization code flow, by hand (Better Auth never sees it, nor stores the token). */
const PAIR_SCOPE = "openid email profile";
const PKCE_VERIFIER_BYTES = 32;
const OAUTH_STATE_BYTES = 32;
const OIDC_FETCH_TIMEOUT_MS = 10_000;
const pairEndpoints = async (discoveryUrl: string): Promise<{ authorize: string; token: string }> => {
  const response = await fetch(discoveryUrl, { signal: AbortSignal.timeout(OIDC_FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error("discovery failed");
  const doc = (await response.json()) as { authorization_endpoint?: unknown; token_endpoint?: unknown };
  if (typeof doc.authorization_endpoint !== "string" || typeof doc.token_endpoint !== "string") throw new Error("discovery incomplete");
  return { authorize: doc.authorization_endpoint, token: doc.token_endpoint };
};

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
      const googleClient = config.secrets?.googleClient;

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

      const readOwner = (): Owner | undefined => {
        const row = db
          .prepare(
            `SELECT u.id AS userId, u.name AS name, u.email AS email,
               (SELECT a.accountId FROM ${AUTH_TABLES.account} a WHERE a.userId = u.id AND a.providerId = ? ORDER BY a.rowid LIMIT 1) AS googleSub
             FROM ${AUTH_TABLES.user} u
             WHERE EXISTS (SELECT 1 FROM ${AUTH_TABLES.passkey} p WHERE p.userId = u.id)
                OR EXISTS (SELECT 1 FROM ${AUTH_TABLES.account} a WHERE a.userId = u.id)
             ORDER BY u.rowid LIMIT 1`,
          )
          .get(GOOGLE_PROVIDER_ID) as { userId: string; name: string; email: string; googleSub: string | null } | undefined;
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
          .get() as { method: AuthMethod; name: string; email: string } | undefined;
        return row === undefined ? SIGNED_OUT : { signedIn: true, name: row.name, email: row.email, method: row.method };
      };

      /** The current binding's time (the session's sign-in), if signed in. */
      const readSignedInAt = (): string | undefined => {
        const row = db
          .prepare(
            `SELECT b.bound_at AS boundAt
             FROM auth_binding b
             JOIN ${AUTH_TABLES.session} s ON s.id = b.session_id
             ORDER BY b.bound_at DESC LIMIT 1`,
          )
          .get() as { boundAt: string } | undefined;
        return row?.boundAt;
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
       * passkey-first (no owner yet and no Google client: spec Goal 1, the first owner is made by a
       * passkey only when Google is not configured), or sign in (an owner exists). Undefined: nothing.
       */
      const modeOf = (attempt: Attempt): PasskeyMode | undefined => {
        if (attempt.method !== "passkey") return undefined;
        if (attempt.purpose === "add-passkey") return readSignedInUser() === undefined ? undefined : "add";
        if (attempt.purpose !== "sign-in") return undefined;
        if (readOwner() !== undefined) return "authenticate";
        return (googleClient?.get() ?? null) === null ? "register" : undefined;
      };

      const googleSubOf = (userId: string): string | undefined =>
        (
          db.prepare(`SELECT accountId FROM ${AUTH_TABLES.account} WHERE userId = ? AND providerId = ? LIMIT 1`).get(userId, GOOGLE_PROVIDER_ID) as
            | { accountId: string }
            | undefined
        )?.accountId;

      /**
       * Who may link Google now (spec: "Google stays available as recovery when configured"): the
       * owner, signed in here, with no Google account yet, while a Google client is saved.
       */
      const linkTarget = (): { userId: string; email: string } | undefined => {
        const me = readSignedInUser();
        const owner = readOwner();
        if (me === undefined || owner === undefined || me.userId !== owner.userId) return undefined;
        if (googleSubOf(me.userId) !== undefined || (googleClient?.get() ?? null) === null) return undefined;
        return { userId: me.userId, email: me.email };
      };

      const userIdsNow = (): Set<string> =>
        new Set((db.prepare(`SELECT id FROM ${AUTH_TABLES.user}`).all() as { id: string }[]).map((r) => r.id));

      /**
       * Review I1: a passkey-first sign-up that failed after its account was made (the passkey insert,
       * the session) leaves no account behind. Better Auth's sqlite adapter runs without transactions,
       * so the account row is already committed; any account this request made that has no passkey
       * and no Google account is removed. (`readOwner` also ignores such an account meanwhile.)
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
      const openAttempt = (method: AuthMethod, purpose: AttemptPurpose): Attempt => {
        settlePairWaiter(undefined);
        return attempts.open(method, purpose);
      };

      // Review I1: a callback counts only with the attempt's cookie AND that attempt's own flow
      // `state`; a stolen cookie with another flow, or a flow with no live attempt, never binds.
      const liveFor = (proof: FlowProof) => attempts.liveFor(attemptKeyOf(proof.cookie), proof.state);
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
          // Review R2: a link happens only in the explicit link-google flow, for the signed-in owner.
          if (action === "link-account") {
            const target = linkTarget();
            return attempt.purpose === "link-google" && providerId === GOOGLE_PROVIDER_ID && target !== undefined && userId === target.userId
              ? undefined
              : NOT_OWNER;
          }
          if (attempt.purpose !== "sign-in") return NOT_OWNER;
          const owner = readOwner();
          if (owner === undefined) return undefined;
          if (providerId !== GOOGLE_PROVIDER_ID) return NOT_OWNER;
          if (owner.googleSub !== null) return sub === owner.googleSub ? undefined : NOT_OWNER;
          // A passkey-only owner's Google account is linked from Settings (link-google), never here.
          return NOT_OWNER;
        },
        accountLinked: (account, proof) => {
          const attempt = liveFor(proof);
          if (attempt?.purpose !== "link-google" || account.providerId !== GOOGLE_PROVIDER_ID) return;
          attempts.bind(attempt.id);
        },
        // Adding a passkey never signs anyone in: only a sign-in attempt makes a session.
        mayCreateSession: (proof) => liveFor(proof)?.purpose === "sign-in",
        sessionCreated: (session, proof) => {
          const attempt = liveFor(proof);
          if (attempt === undefined || attempt.purpose !== "sign-in") {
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
          });
          attempts.bind(attempt.id);
          publishState();
        },
      };

      let port: number | undefined;
      let localhostTaken = false;
      let built: { key: string; auth: BetterAuthInstance } | undefined;
      const authInstance = (): BetterAuthInstance | undefined => {
        if (port === undefined) return undefined;
        const client = googleClient?.get() ?? null;
        const origin = `http://localhost:${port}`;
        const key = JSON.stringify([origin, client?.clientId ?? null, client?.clientSecret ?? null]);
        if (built?.key !== key) {
          built = {
            key,
            auth: makeBetterAuth({
              origin,
              secret,
              db,
              googleClient: client,
              discoveryUrl: config.discoveryUrl,
              hooks,
              failPasskeyInsertFile: config.failPasskeyInsertFile,
            }),
          };
        }
        return built.auth;
      };

      const attemptCookies = (attempt: Attempt, sameSite: "Lax" | "Strict"): [string, string][] => {
        const ttlS = Math.max(1, Math.ceil((attempt.expiresAt - Date.now()) / MS_PER_SECOND));
        return [ATTEMPT_COOKIES[attempt.method], ATTEMPT_COOKIES.done].map(({ name, path }) => [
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

      const pairRedirectUri = (): string => `http://localhost:${port}${GOOGLE_CALLBACK_PATH}`;

      /** `/auth/begin` for a pairing round: straight to the issuer, with the waiter's nonce and PKCE. */
      const beginPair = async (attempt: Attempt): Promise<Response> => {
        const waiter = pairWaiter;
        const client = googleClient?.get() ?? null;
        const endpoints = await pairEndpoints(config.discoveryUrl).catch(() => null);
        if (waiter === undefined || waiter.attempt !== attempt || client === null || endpoints === null || port === undefined) {
          attempts.fail(attempt.id);
          return page(HTTP_GONE, ceremonyPage(PAGE_COPY.didntFinish, PAGE_COPY.didntFinishNote));
        }
        const state = randomBytes(OAUTH_STATE_BYTES).toString("base64url");
        attempts.setState(attempt.id, state);
        const target = new URL(endpoints.authorize);
        target.searchParams.set("response_type", "code");
        target.searchParams.set("client_id", client.clientId);
        target.searchParams.set("redirect_uri", pairRedirectUri());
        target.searchParams.set("scope", PAIR_SCOPE);
        target.searchParams.set("state", state);
        target.searchParams.set("nonce", waiter.nonce);
        target.searchParams.set("code_challenge", createHash("sha256").update(waiter.verifier).digest("base64url"));
        target.searchParams.set("code_challenge_method", "S256");
        target.searchParams.set("login_hint", waiter.loginHint);
        const headers = new Headers(CEREMONY_HEADERS);
        headers.set("location", target.toString());
        for (const [name, value] of attemptCookies(attempt, "Lax")) headers.append(name, value);
        return new Response(null, { status: HTTP_FOUND, headers });
      };

      /** The issuer's redirect back for a pairing round: the code exchanged here, the ID token handed to the waiter. */
      const pairCallback = async (attempt: Attempt, url: URL): Promise<Response> => {
        const waiter = pairWaiter;
        const client = googleClient?.get() ?? null;
        const code = url.searchParams.get("code");
        let token: string | undefined;
        if (waiter !== undefined && waiter.attempt === attempt && client !== null && code !== null && code !== "") {
          const endpoints = await pairEndpoints(config.discoveryUrl).catch(() => null);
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
                    client_id: client.clientId,
                    client_secret: client.clientSecret,
                    code_verifier: waiter.verifier,
                  }),
                  signal: AbortSignal.timeout(OIDC_FETCH_TIMEOUT_MS),
                }).catch(() => null);
          const body = answer?.ok === true ? ((await answer.json().catch(() => null)) as { id_token?: unknown } | null) : null;
          if (typeof body?.id_token === "string" && body.id_token !== "") token = body.id_token;
        }
        const headers = new Headers(CEREMONY_HEADERS);
        if (token === undefined) {
          attempts.fail(attempt.id);
          headers.set("location", `${AUTH_DONE_PATH}?error=${CALLBACK_FAILED}`);
        } else {
          settlePairWaiter(token);
          attempts.bind(attempt.id);
          headers.set("location", AUTH_DONE_PATH);
        }
        return new Response(null, { status: HTTP_FOUND, headers });
      };

      const begin = async (url: URL): Promise<Response> => {
        const attempt = attempts.begin(url.searchParams.get(AUTH_ATTEMPT_PARAM) ?? "");
        if (attempt === undefined) return page(HTTP_GONE, ceremonyPage(PAGE_COPY.didntFinish, PAGE_COPY.didntFinishNote));
        if (attempt.purpose === "pair") return beginPair(attempt);
        if (attempt.method === "passkey") return beginPasskey(attempt);
        const auth = authInstance();
        if (attempt.method !== "google" || auth === undefined || (googleClient?.get() ?? null) === null) {
          attempts.fail(attempt.id);
          return page(HTTP_GONE, ceremonyPage(PAGE_COPY.unavailable, PAGE_COPY.didntFinishNote));
        }
        // In-process: no Better Auth route but the callback is reachable over HTTP (`handleApi`).
        let started: Response | null;
        if (attempt.purpose === "link-google") {
          // Review R2: the explicit link, for the signed-in owner only (checked again at the callback).
          const target = linkTarget();
          const link = (auth.api as unknown as Record<string, (args: unknown) => Promise<Response>>).aftermathLinkGoogle;
          started =
            target === undefined || link === undefined
              ? null
              : await link({ body: { ...target, callbackURL: AUTH_DONE_PATH, errorCallbackURL: AUTH_DONE_PATH }, headers: new Headers(), asResponse: true }).catch(() => null);
        } else if (attempt.purpose === "sign-in") {
          started = await auth.api
            .signInSocial({
              body: { provider: GOOGLE_PROVIDER_ID, callbackURL: AUTH_DONE_PATH, errorCallbackURL: AUTH_DONE_PATH, disableRedirect: true },
              headers: new Headers(),
              asResponse: true,
            })
            .catch(() => null);
        } else {
          started = null;
        }
        const body = started === null ? null : ((await started.json().catch(() => null)) as { url?: unknown } | null);
        const state = typeof body?.url === "string" ? stateOfUrl(body.url) : undefined;
        if (started === null || !started.ok || typeof body?.url !== "string" || state === undefined) {
          attempts.fail(attempt.id);
          return page(HTTP_GONE, ceremonyPage(PAGE_COPY.didntFinish, PAGE_COPY.didntFinishNote));
        }
        // The flow this attempt began: its callback must carry exactly this state.
        attempts.setState(attempt.id, state);
        const headers = new Headers(CEREMONY_HEADERS);
        headers.set("location", body.url);
        for (const cookie of started.headers.getSetCookie()) headers.append("set-cookie", cookie);
        // The issuer's redirect back is a cross-site top-level navigation: `Lax` lets it carry the cookie.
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
        if (attempt?.status === "bound" && attempt.purpose === "add-passkey") {
          return page(HTTP_OK, ceremonyPage(PAGE_COPY.passkeyAdded, PAGE_COPY.passkeyAddedNote), clear);
        }
        if (attempt?.status === "bound" && attempt.purpose === "pair") {
          return page(HTTP_OK, ceremonyPage(PAGE_COPY.pairVerified, PAGE_COPY.pairVerifiedNote), clear);
        }
        if (attempt?.status === "bound" && attempt.purpose === "link-google") {
          return page(HTTP_OK, ceremonyPage(PAGE_COPY.googleLinked, PAGE_COPY.googleLinkedNote), clear);
        }
        if (attempt?.status === "bound") {
          const state = SubscriptionRef.getUnsafe(stateRef);
          const who = state.signedIn ? `${state.name ?? ""} · ${state.email ?? ""}` : undefined;
          return page(HTTP_OK, ceremonyPage(PAGE_COPY.signedIn, PAGE_COPY.signedInNote, who), clear);
        }
        if (REFUSED_CODES.has(url.searchParams.get("error") ?? "") && attempt !== undefined && attempt.status === "pending") {
          attempts.refuse(attempt.id);
          return page(HTTP_OK, ceremonyPage(PAGE_COPY.refused, PAGE_COPY.refusedNote), clear);
        }
        if (attempt !== undefined && attempt.status === "pending") attempts.fail(attempt.id);
        return page(HTTP_GONE, ceremonyPage(PAGE_COPY.didntFinish, PAGE_COPY.didntFinishNote), clear);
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
        signedInAt: Effect.sync(readSignedInAt),
        account: Effect.sync(() => {
          const me = readSignedInUser();
          return me === undefined ? undefined : { ...me, googleSub: googleSubOf(me.userId) ?? null };
        }),
        freshIdToken: (nonce) =>
          Effect.suspend(() => {
            const me = readSignedInUser();
            const client = googleClient?.get() ?? null;
            if (me === undefined || client === null || googleSubOf(me.userId) === undefined || port === undefined || localhostTaken) {
              return Effect.fail(new NoGoogle());
            }
            const attempt = openAttempt("google", "pair");
            const waiter: PairWaiter = {
              attempt,
              nonce,
              verifier: randomBytes(PKCE_VERIFIER_BYTES).toString("base64url"),
              loginHint: me.email,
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
        googleVerification: Effect.sync(() => ({ discoveryUrl: config.discoveryUrl, clientId: googleClient?.get()?.clientId })),
        onSignOut: Stream.fromPubSub(signOuts),
        start: (method, purpose) =>
          Effect.suspend(() => {
            const unavailable = (reason: AuthUnavailable["reason"]) => Effect.fail(new AuthUnavailable({ reason }));
            const googleSet = (googleClient?.get() ?? null) !== null;
            if (method === "google") {
              if (purpose === "add-passkey") return unavailable("method-unavailable");
              if (!googleSet) return unavailable("google-not-set-up");
              // Linking is for the signed-in owner with no Google account yet (`/auth/begin` and the callback check again).
              if (purpose === "link-google" && readSignedInUser() === undefined) return unavailable("not-signed-in");
              if (purpose === "link-google" && linkTarget() === undefined) return unavailable("method-unavailable");
            } else {
              if (purpose === "link-google") return unavailable("method-unavailable");
              // A passkey is added only to the account signed in here (`/auth/begin` checks again).
              if (purpose === "add-passkey" && readSignedInUser() === undefined) return unavailable("not-signed-in");
              // Passkey-first sign-up only while Google is not set up (spec Goal 1).
              if (purpose === "sign-in" && readOwner() === undefined && googleSet) return unavailable("method-unavailable");
            }
            if (port === undefined) return Effect.fail(new AuthUnavailable({ reason: "method-unavailable" }));
            if (localhostTaken) return Effect.fail(new AuthUnavailable({ reason: "localhost-taken" }));
            const attempt = openAttempt(method, purpose);
            return Effect.succeed({ url: `http://localhost:${port}${AUTH_BEGIN_PATH}?${AUTH_ATTEMPT_PARAM}=${attempt.id}` });
          }),
        cancel: Effect.sync(() => attempts.cancel()),
        options: Effect.sync(() => {
          const me = readSignedInUser();
          return {
            google: (googleClient?.get() ?? null) !== null,
            ownerExists: readOwner() !== undefined,
            accountHasGoogle: me !== undefined && googleSubOf(me.userId) !== undefined,
          };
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
              const accounts = Number((db.prepare(`SELECT count(*) AS n FROM ${AUTH_TABLES.account} WHERE userId = ?`).get(me.userId) as { n: number }).n);
              if (count <= 1 && accounts === 0) {
                refusal = "last-credential";
                return;
              }
              db.prepare(`DELETE FROM ${AUTH_TABLES.passkey} WHERE id = ? AND userId = ?`).run(id, me.userId);
            });
            return refusal === undefined ? Effect.void : Effect.fail(new PasskeyDeleteRefused({ reason: refusal }));
          }),
        signOut: Effect.gen(function* () {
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
        // Review I1: an allowlist. Over HTTP only the Google callback (GET, at the spec's redirect
        // URI) reaches Better Auth; every other `/api/auth/*` route, the core callback path
        // included, answers 404. `/auth/begin` starts the flow in-process. A later task opens a
        // route here only on purpose, behind its own guard.
        handleApi: async (request) => {
          const url = new URL(request.url);
          if (PASSKEY_ROUTES[url.pathname] !== undefined) return passkeyApi(request, url);
          if (request.method !== "GET" || url.pathname !== GOOGLE_CALLBACK_PATH) return new Response(null, { status: HTTP_NOT_FOUND });
          // A pairing round's callback (its attempt cookie AND its own state): handled here, never by Better Auth.
          const pairing = attempts.liveFor(attemptKeyOf(request.headers.get("cookie")), url.searchParams.get("state") ?? undefined);
          if (pairing?.purpose === "pair") return pairCallback(pairing, url);
          const auth = authInstance();
          if (auth === undefined) return new Response(null, { status: HTTP_GONE });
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
