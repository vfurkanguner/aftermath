import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  AUTH_DONE_PATH,
  BETTER_AUTH_BASE_PATH,
  GOOGLE_PROVIDER_ID,
  type GoogleClient,
  SESSION_LIFETIME_S,
} from "@aftermath/contracts";
import { betterAuth } from "better-auth";
import { genericOAuth } from "better-auth/plugins/generic-oauth";

/*
 * Better Auth on the loopback listener (remote-access spec, "Sign-in (each Mac)"):
 * - `baseURL` and `trustedOrigins` are exactly `http://localhost:<port>`, known once the listener
 *   has bound;
 * - its tables are the `auth_*` tables of `aftermath.db` (migration `0016_auth`), reached through
 *   their own `node:sqlite` connection;
 * - Google through `genericOAuth` with OIDC discovery (PKCE, issuer and ID-token verification), at
 *   the spec's redirect `/api/auth/oauth2/callback/google` (Better Auth 1.7 serves it at
 *   `/api/auth/callback/google`; `auth-route.ts` maps the one onto the other);
 * - nothing it keeps on disk is a usable credential: OAuth tokens are dropped before they are
 *   written, and a session's token is replaced by its sealed (or hashed) form once made;
 * - its log lines carry Better Auth's message only, never its arguments (they can hold tokens).
 *
 * The owner rule and the attempt binding are the caller's (`AuthHooks`).
 */

export const AUTH_TABLES = {
  user: "auth_user",
  session: "auth_session",
  account: "auth_account",
  verification: "auth_verification",
  passkey: "auth_passkey",
} as const;

/** The callback Better Auth 1.7 serves, and the one the spec names (the redirect URI Google sees). */
export const CORE_CALLBACK_PATH = `${BETTER_AUTH_BASE_PATH}/callback/${GOOGLE_PROVIDER_ID}`;
export const GOOGLE_CALLBACK_PATH = `${BETTER_AUTH_BASE_PATH}/oauth2/callback/${GOOGLE_PROVIDER_ID}`;
const GOOGLE_SCOPES = ["openid", "email", "profile"];
/** A Better Auth log line keeps at most this much of its message. */
const LOG_MESSAGE_MAX = 200;

export interface ValidateInput {
  readonly action: string;
  readonly providerId: string | undefined;
  readonly sub: string | undefined;
  readonly userId: string | undefined;
  readonly cookie: string | null;
}

export interface AuthHooks {
  /** Refusal code (the `/auth/done?error=` value), or undefined to allow. */
  readonly validate: (input: ValidateInput) => string | undefined;
  /** Whether a session may be made for this request (a live attempt is in its cookie). */
  readonly mayCreateSession: (cookie: string | null) => boolean;
  /** A session was made: bind it to the request's attempt. */
  readonly sessionCreated: (session: { id: string; token: string; userId: string }, cookie: string | null) => void;
}

export interface BetterAuthConfig {
  readonly origin: string;
  readonly secret: string;
  readonly db: DatabaseSync;
  readonly googleClient: GoogleClient | null;
  readonly discoveryUrl: string;
  readonly hooks: AuthHooks;
  /** Seals a session token for storage; a one-way hash stands in without a data key. */
  readonly sealToken: ((token: string) => string) | undefined;
}

type HookContext = { headers?: Headers | undefined; request?: Request | undefined } | null | undefined;

/** The request's Cookie header, from whichever field the hook's context carries. */
const cookieOf = (context: HookContext): string | null =>
  context?.headers?.get("cookie") ?? context?.request?.headers.get("cookie") ?? null;

const hashToken = (token: string): string => `sha256.${createHash("sha256").update(token).digest("base64url")}`;

export const makeBetterAuth = (config: BetterAuthConfig) => {
  const { hooks, db } = config;
  const seal = config.sealToken ?? hashToken;
  const plugins =
    config.googleClient === null
      ? []
      : [
          genericOAuth({
            config: [
              {
                providerId: GOOGLE_PROVIDER_ID,
                clientId: config.googleClient.clientId,
                clientSecret: config.googleClient.clientSecret,
                discoveryUrl: config.discoveryUrl,
                requireIdTokenVerification: true,
                pkce: true,
                scopes: GOOGLE_SCOPES,
                redirectURI: `${config.origin}${GOOGLE_CALLBACK_PATH}`,
              },
            ],
          }),
        ];
  return betterAuth({
    appName: "Aftermath",
    baseURL: config.origin,
    basePath: BETTER_AUTH_BASE_PATH,
    trustedOrigins: [config.origin],
    secret: config.secret,
    database: db,
    telemetry: { enabled: false },
    logger: {
      level: "error",
      log: (level, message, ...args) => {
        // An Error argument adds its name and message (never its stack or other fields).
        const error = args.find((a): a is Error => a instanceof Error);
        const why = error === undefined ? "" : ` (${error.name}: ${error.message})`;
        console.error(`[auth] ${level}: ${`${String(message)}${why}`.slice(0, LOG_MESSAGE_MAX)}`);
      },
    },
    emailAndPassword: { enabled: false },
    advanced: { useSecureCookies: false, ipAddress: { disableIpTracking: true } },
    user: {
      modelName: AUTH_TABLES.user,
      validateUserInfo: (data, context) => {
        const profile = data.source.oauth?.profile;
        const sub = typeof profile?.sub === "string" ? profile.sub : undefined;
        const error = hooks.validate({
          action: data.source.action,
          providerId: data.source.oauth?.providerId,
          sub,
          userId: typeof data.user.id === "string" ? data.user.id : undefined,
          cookie: cookieOf(context as HookContext),
        });
        return error === undefined ? undefined : { error };
      },
    },
    session: { modelName: AUTH_TABLES.session, expiresIn: SESSION_LIFETIME_S },
    account: { modelName: AUTH_TABLES.account },
    verification: { modelName: AUTH_TABLES.verification },
    databaseHooks: {
      session: {
        create: {
          before: async (_session, context) => (hooks.mayCreateSession(cookieOf(context as HookContext)) ? undefined : false),
          after: async (session, context) => {
            // The stored token is never the one the browser held: sealed, or hashed without a key.
            db.prepare(`UPDATE "${AUTH_TABLES.session}" SET "token" = ? WHERE "id" = ?`).run(seal(session.token), session.id);
            hooks.sessionCreated(
              { id: session.id, token: session.token, userId: session.userId },
              cookieOf(context as HookContext),
            );
          },
        },
      },
      account: {
        // Aftermath never calls Google with these: they are not written at all.
        create: {
          before: async (account) => ({ data: { ...account, accessToken: null, refreshToken: null, idToken: null } }),
        },
        update: {
          before: async (account) => ({ data: { ...account, accessToken: null, refreshToken: null, idToken: null } }),
        },
      },
    },
    plugins,
  });
};

export type BetterAuthInstance = ReturnType<typeof makeBetterAuth>;

/** Where `/auth/begin` sends the browser after Better Auth's callback, on success and on error. */
export const CALLBACK_TARGET = AUTH_DONE_PATH;
