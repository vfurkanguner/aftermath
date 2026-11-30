import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AUTH_ATTEMPT_PARAM,
  AUTH_BEGIN_PATH,
  AUTH_DONE_PATH,
  type AuthAttemptState,
  type AuthMethod,
  type AuthPurpose,
  type AuthState,
  AuthUnavailable,
  DB_FILE,
  GOOGLE_PROVIDER_ID,
  type SignInOptions,
} from "@aftermath/contracts";
import { Context, Effect, Layer, Option, PubSub, Stream, SubscriptionRef } from "effect";
import type { BootSecrets } from "../boot.js";
import { AUTH_TABLES, type AuthHooks, type BetterAuthInstance, CORE_CALLBACK_PATH, GOOGLE_CALLBACK_PATH, makeBetterAuth } from "./better-auth.js";
import { makeAttemptMap } from "./attempts.js";
import { CEREMONY_HEADERS, ceremonyPage, HTTP_FOUND, HTTP_GONE, HTTP_METHOD_NOT_ALLOWED, HTTP_NOT_FOUND, HTTP_OK, PAGE_COPY } from "./ceremony-page.js";

/*
 * Sign-in on this Mac (remote-access spec, "Sign-in (each Mac)"). Owns Better Auth, the attempt
 * map and the two answers the rest of the server reads: who the owner is, and whether this Mac is
 * signed in. Local use never depends on it (owner): only remote access asks `signedIn`.
 *
 * The owner rule: the first account that signs in on this Mac is its owner; once it exists no
 * other account is made or signed in (`validateUserInfo` refuses any Google `sub` but the owner's).
 * The attempt rule: a session is made only for a request that carries a live attempt's cookie
 * (set by `/auth/begin`), and is bound to it; a session made any other way is deleted at once.
 * The browser keeps nothing: `/auth/done` clears every cookie this flow set.
 */

/** HttpOnly cookie `/auth/begin` sets: the attempt the browser's ceremony belongs to. */
export const ATTEMPT_COOKIE = "aftermath_auth_attempt";
/** Cookies `/auth/done` clears: ours and every Better Auth cookie (any prefix spelling). */
const CLEARED_COOKIE = /^(?:__Secure-|__Host-)?better-auth\.|^aftermath_auth_attempt$/;
const SECRET_BYTES = 32;
const MS_PER_SECOND = 1000;
const SECRET_KEY = "secret";
/** A Better Auth write may wait this long for the app's own connection to finish its write. */
const BUSY_TIMEOUT_MS = 2_000;
/** `validateUserInfo` refusals; `/auth/done?error=` carries them. */
const NOT_OWNER = "not_owner";
const ATTEMPT_DEAD = "attempt_not_live";
const SIGNED_OUT: AuthState = { signedIn: false, name: null, email: null, method: null };

export interface Owner {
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
  /** One element per sign-out (Tasks 4 and 10 end remote access on it). */
  readonly onSignOut: Stream.Stream<void>;
  readonly start: (method: AuthMethod, purpose: AuthPurpose) => Effect.Effect<{ url: string }, AuthUnavailable>;
  readonly cancel: Effect.Effect<void>;
  readonly options: Effect.Effect<SignInOptions>;
  readonly signOut: Effect.Effect<void>;
  /** The loopback listener's port, once bound: Better Auth's origin is `http://localhost:<port>`. */
  readonly setPort: (port: number) => void;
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

const attemptIdOf = (cookie: string | null): string | undefined => parseCookies(cookie).get(ATTEMPT_COOKIE);

const expiredCookie = (name: string): string => `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;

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

const page = (status: number, html: string, extra: [string, string][] = []): Response => {
  const headers = new Headers(CEREMONY_HEADERS);
  headers.set("content-type", "text/html; charset=utf-8");
  for (const [name, value] of extra) headers.append(name, value);
  return new Response(html, { status, headers });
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
             FROM ${AUTH_TABLES.user} u ORDER BY u.rowid LIMIT 1`,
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

      const stateRef = yield* SubscriptionRef.make<AuthState>(readState());
      const attemptRef = yield* SubscriptionRef.make<AuthAttemptState>({ status: "idle" });
      const signOuts = yield* PubSub.unbounded<void>();
      yield* Effect.addFinalizer(() => PubSub.shutdown(signOuts));
      const publishState = (): void => {
        const next = readState();
        const current = SubscriptionRef.getUnsafe(stateRef);
        if (JSON.stringify(next) !== JSON.stringify(current)) Effect.runSync(SubscriptionRef.set(stateRef, next));
      };
      const attempts = makeAttemptMap(config.attemptTtlMs, (state) => Effect.runSync(SubscriptionRef.set(attemptRef, state)));

      const hooks: AuthHooks = {
        validate: ({ action, providerId, sub, userId, cookie }) => {
          const id = attemptIdOf(cookie);
          if (id === undefined || attempts.live(id) === undefined) return ATTEMPT_DEAD;
          const owner = readOwner();
          if (owner === undefined) return undefined;
          if (providerId !== GOOGLE_PROVIDER_ID) return NOT_OWNER;
          if (owner.googleSub !== null) return sub === owner.googleSub ? undefined : NOT_OWNER;
          // A passkey-only owner may add their Google account; nobody else may.
          return action === "link-account" && userId === owner.userId ? undefined : NOT_OWNER;
        },
        mayCreateSession: (cookie) => {
          const id = attemptIdOf(cookie);
          return id !== undefined && attempts.live(id) !== undefined;
        },
        sessionCreated: (session, cookie) => {
          const id = attemptIdOf(cookie);
          const attempt = id === undefined ? undefined : attempts.live(id);
          if (attempt === undefined) {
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
              sealToken: sealer === undefined ? undefined : (token) => sealer.seal(Buffer.from(token, "utf8")),
            }),
          };
        }
        return built.auth;
      };

      const begin = async (url: URL): Promise<Response> => {
        const attempt = attempts.begin(url.searchParams.get(AUTH_ATTEMPT_PARAM) ?? "");
        if (attempt === undefined) return page(HTTP_GONE, ceremonyPage(PAGE_COPY.didntFinish, PAGE_COPY.didntFinishNote));
        const auth = authInstance();
        if (attempt.method !== "google" || auth === undefined || (googleClient?.get() ?? null) === null) {
          attempts.fail(attempt.id);
          return page(HTTP_GONE, ceremonyPage(PAGE_COPY.unavailable, PAGE_COPY.didntFinishNote));
        }
        const started = await auth.api.signInSocial({
          body: { provider: GOOGLE_PROVIDER_ID, callbackURL: AUTH_DONE_PATH, errorCallbackURL: AUTH_DONE_PATH, disableRedirect: true },
          headers: new Headers(),
          asResponse: true,
        });
        const body = (await started.json().catch(() => null)) as { url?: unknown } | null;
        if (!started.ok || typeof body?.url !== "string") {
          attempts.fail(attempt.id);
          return page(HTTP_GONE, ceremonyPage(PAGE_COPY.didntFinish, PAGE_COPY.didntFinishNote));
        }
        const ttlS = Math.max(1, Math.ceil((attempt.expiresAt - Date.now()) / MS_PER_SECOND));
        const headers = new Headers(CEREMONY_HEADERS);
        headers.set("location", body.url);
        for (const cookie of started.headers.getSetCookie()) headers.append("set-cookie", cookie);
        headers.append("set-cookie", `${ATTEMPT_COOKIE}=${attempt.id}; Path=/; Max-Age=${ttlS}; HttpOnly; SameSite=Lax`);
        return new Response(null, { status: HTTP_FOUND, headers });
      };

      const done = (request: Request, url: URL): Response => {
        const cookies = parseCookies(request.headers.get("cookie"));
        const clear: [string, string][] = [...cookies.keys()]
          .filter((name) => CLEARED_COOKIE.test(name))
          .map((name) => ["set-cookie", expiredCookie(name)]);
        const id = cookies.get(ATTEMPT_COOKIE);
        const attempt = id === undefined ? undefined : attempts.peek(id);
        if (attempt?.status === "bound") {
          const state = SubscriptionRef.getUnsafe(stateRef);
          const who = state.signedIn ? `${state.name ?? ""} · ${state.email ?? ""}` : undefined;
          return page(HTTP_OK, ceremonyPage(PAGE_COPY.signedIn, PAGE_COPY.signedInNote, who), clear);
        }
        if (url.searchParams.get("error") === NOT_OWNER && attempt !== undefined && attempt.status === "pending") {
          attempts.refuse(attempt.id);
          return page(HTTP_OK, ceremonyPage(PAGE_COPY.refused, PAGE_COPY.refusedNote), clear);
        }
        if (attempt !== undefined && attempt.status === "pending") attempts.fail(attempt.id);
        return page(HTTP_GONE, ceremonyPage(PAGE_COPY.didntFinish, PAGE_COPY.didntFinishNote), clear);
      };

      return {
        state: SubscriptionRef.changes(stateRef),
        attempt: SubscriptionRef.changes(attemptRef),
        owner: Effect.sync(() => Option.fromNullishOr(readOwner())),
        signedIn: Effect.sync(() => readState().signedIn),
        onSignOut: Stream.fromPubSub(signOuts),
        start: (method, purpose) =>
          Effect.suspend(() => {
            if (method !== "google") return Effect.fail(new AuthUnavailable({ reason: "method-unavailable" }));
            if ((googleClient?.get() ?? null) === null) return Effect.fail(new AuthUnavailable({ reason: "google-not-set-up" }));
            if (port === undefined) return Effect.fail(new AuthUnavailable({ reason: "method-unavailable" }));
            const attempt = attempts.open(method, purpose);
            return Effect.succeed({ url: `http://localhost:${port}${AUTH_BEGIN_PATH}?${AUTH_ATTEMPT_PARAM}=${attempt.id}` });
          }),
        cancel: Effect.sync(() => attempts.cancel()),
        options: Effect.sync(() => ({ google: (googleClient?.get() ?? null) !== null, ownerExists: readOwner() !== undefined })),
        signOut: Effect.gen(function* () {
          yield* Effect.sync(() => {
            inSavepoint(db, () => db.exec(`DELETE FROM auth_binding; DELETE FROM ${AUTH_TABLES.session};`));
            publishState();
          });
          yield* PubSub.publish(signOuts, undefined);
        }),
        setPort: (bound) => {
          port = bound;
        },
        handleApi: async (request) => {
          const auth = authInstance();
          if (auth === undefined) return new Response(null, { status: HTTP_GONE });
          const url = new URL(request.url);
          // The spec's redirect URI is served by Better Auth's core callback; the core path itself
          // is not a second way in.
          if (url.pathname === CORE_CALLBACK_PATH) return new Response(null, { status: HTTP_NOT_FOUND });
          if (url.pathname === GOOGLE_CALLBACK_PATH) {
            url.pathname = CORE_CALLBACK_PATH;
            return auth.handler(new Request(url, request));
          }
          return auth.handler(request);
        },
        handleCeremony: async (request) => {
          const url = new URL(request.url);
          if (request.method !== "GET") return new Response(null, { status: HTTP_METHOD_NOT_ALLOWED });
          if (url.pathname === AUTH_BEGIN_PATH) return begin(url);
          if (url.pathname === AUTH_DONE_PATH) return done(request, url);
          return new Response(null, { status: HTTP_NOT_FOUND });
        },
      } satisfies AuthServiceShape;
    }),
  );
