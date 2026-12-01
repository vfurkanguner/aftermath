import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  AUTH_DONE_PATH,
  BETTER_AUTH_BASE_PATH,
  GOOGLE_PROVIDER_ID,
  type GoogleClient,
  SESSION_LIFETIME_S,
} from "@aftermath/contracts";
import { kyselyAdapter } from "@better-auth/kysely-adapter";
import { NodeSqliteDialect } from "@better-auth/kysely-adapter/node-sqlite-dialect";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import type { DBAdapter, DBTransactionAdapter } from "better-auth/adapters";
import { Kysely } from "kysely";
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
 *   written, and a session row holds its token's SHA-256 hash, never the token (the adapter hashes
 *   it on the way in and on every lookup);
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

/**
 * What ties a callback to a sign-in attempt: the attempt cookie AND the OAuth `state` the callback
 * carries (which must be the one `/auth/begin` recorded for that attempt). Neither alone suffices.
 */
export interface FlowProof {
  readonly cookie: string | null;
  readonly state: string | undefined;
}

export interface ValidateInput {
  readonly action: string;
  readonly providerId: string | undefined;
  readonly sub: string | undefined;
  readonly userId: string | undefined;
  readonly proof: FlowProof;
}

export interface AuthHooks {
  /** Refusal code (the `/auth/done?error=` value), or undefined to allow. */
  readonly validate: (input: ValidateInput) => string | undefined;
  /** Whether a session may be made for this request (it proves a live attempt's own flow). */
  readonly mayCreateSession: (proof: FlowProof) => boolean;
  /** A session was made: bind it to the request's attempt. */
  readonly sessionCreated: (session: { id: string; userId: string }, proof: FlowProof) => void;
}

export interface BetterAuthConfig {
  readonly origin: string;
  readonly secret: string;
  readonly db: DatabaseSync;
  readonly googleClient: GoogleClient | null;
  readonly discoveryUrl: string;
  readonly hooks: AuthHooks;
}

type HookContext =
  | { headers?: Headers | undefined; request?: Request | undefined; query?: Record<string, unknown> | undefined }
  | null
  | undefined;

/** The request's Cookie header, from whichever field the hook's context carries. */
const cookieOf = (context: HookContext): string | null =>
  context?.headers?.get("cookie") ?? context?.request?.headers.get("cookie") ?? null;

/** The callback's OAuth `state` (its query), when the hook runs inside the callback. */
const stateOf = (context: HookContext): string | undefined => {
  const fromQuery = context?.query?.state;
  if (typeof fromQuery === "string") return fromQuery;
  if (context?.request === undefined) return undefined;
  try {
    return new URL(context.request.url).searchParams.get("state") ?? undefined;
  } catch {
    return undefined;
  }
};

const proofOf = (context: unknown): FlowProof => ({
  cookie: cookieOf(context as HookContext),
  state: stateOf(context as HookContext),
});

/** Spec "Secrets at rest": session tokens are stored as hashes (SHA-256 of a 32-char random token). */
const hashToken = (token: string): string => `sha256.${createHash("sha256").update(token).digest("base64url")}`;

/** Better Auth's logical model name for sessions (the adapter maps it to `auth_session`). */
const SESSION_MODEL = "session";
const TOKEN_FIELD = "token";

type WhereClause = { field: string; value: unknown } & Record<string, unknown>;
type Row = Record<string, unknown> | null;

/** `where` with every session-token value hashed, so a lookup by token finds the stored hash. */
const hashWhere = (where: unknown): unknown =>
  Array.isArray(where)
    ? (where as WhereClause[]).map((w) => (w.field === TOKEN_FIELD && typeof w.value === "string" ? { ...w, value: hashToken(w.value) } : w))
    : where;

/** The plain token a `where` looked up by, to hand back in place of the stored hash. */
const tokenIn = (where: unknown): string | undefined => {
  if (!Array.isArray(where)) return undefined;
  const clause = (where as WhereClause[]).find((w) => w.field === TOKEN_FIELD && typeof w.value === "string");
  return clause?.value as string | undefined;
};

const restore = (row: Row, token: string | undefined): Row => (row !== null && token !== undefined ? { ...row, token } : row);

type AnyArgs = { model: string; where?: unknown; data?: unknown } & Record<string, unknown>;

/**
 * The adapter, with sessions' tokens hashed: a session row is written with `hashToken(token)`
 * (never the token, so it is not in the database, its WAL or a freed page), every lookup, update or
 * delete by token hashes the value it is given, and Better Auth is handed back the plain token it
 * asked about. Better Auth's session lookups therefore keep working (for the routes a later task
 * opens on purpose); Aftermath itself binds by session id.
 */
const hashingSessions = <A extends DBTransactionAdapter>(adapter: A): A => {
  const call = adapter as unknown as Record<string, (args: AnyArgs) => Promise<unknown>>;
  const isSession = (args: AnyArgs): boolean => args.model === SESSION_MODEL;
  return {
    ...adapter,
    create: async (args: AnyArgs) => {
      const token = (args.data as Record<string, unknown> | undefined)?.[TOKEN_FIELD];
      if (!isSession(args) || typeof token !== "string") return call.create!(args);
      const created = (await call.create!({ ...args, data: { ...(args.data as object), [TOKEN_FIELD]: hashToken(token) } })) as Row;
      return restore(created, token);
    },
    findOne: async (args: AnyArgs) =>
      isSession(args) ? restore((await call.findOne!({ ...args, where: hashWhere(args.where) })) as Row, tokenIn(args.where)) : call.findOne!(args),
    findMany: async (args: AnyArgs) =>
      isSession(args)
        ? ((await call.findMany!({ ...args, where: hashWhere(args.where) })) as Row[]).map((row) => restore(row, tokenIn(args.where)))
        : call.findMany!(args),
    update: async (args: AnyArgs) =>
      isSession(args) ? restore((await call.update!({ ...args, where: hashWhere(args.where) })) as Row, tokenIn(args.where)) : call.update!(args),
    updateMany: async (args: AnyArgs) => call.updateMany!(isSession(args) ? { ...args, where: hashWhere(args.where) } : args),
    delete: async (args: AnyArgs) => call.delete!(isSession(args) ? { ...args, where: hashWhere(args.where) } : args),
    deleteMany: async (args: AnyArgs) => call.deleteMany!(isSession(args) ? { ...args, where: hashWhere(args.where) } : args),
    count: async (args: AnyArgs) => call.count!(isSession(args) ? { ...args, where: hashWhere(args.where) } : args),
  } as unknown as A;
};

const hashingAdapter = (base: DBAdapter): DBAdapter => ({
  ...hashingSessions(base),
  transaction: (callback) => base.transaction((trx) => callback(hashingSessions(trx))),
});

export const makeBetterAuth = (config: BetterAuthConfig) => {
  const { hooks, db } = config;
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
    database: (options: BetterAuthOptions) => hashingAdapter(kyselyAdapter(new Kysely({ dialect: new NodeSqliteDialect({ database: db }) }), { type: "sqlite" })(options)),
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
          proof: proofOf(context),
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
          before: async (_session, context) => (hooks.mayCreateSession(proofOf(context)) ? undefined : false),
          after: async (session, context) => {
            hooks.sessionCreated({ id: session.id, userId: session.userId }, proofOf(context));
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
