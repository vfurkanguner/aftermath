import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import {
  APPLE_PROVIDER_ID,
  AUTH_DONE_PATH,
  BETTER_AUTH_BASE_PATH,
  GOOGLE_PROVIDER_ID,
  type GoogleClient,
  MAGIC_LINK_TTL_S,
  PASSKEY_EMAIL_MAX,
  PASSKEY_NAME_MAX,
  PASSKEY_RP_ID,
  SESSION_LIFETIME_S,
} from "@aftermath/contracts";
import { kyselyAdapter } from "@better-auth/kysely-adapter";
import { passkey } from "@better-auth/passkey";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { generateIdTokenNonce, generateState } from "better-auth/oauth2";
import { z } from "zod";
import { NodeSqliteDialect } from "@better-auth/kysely-adapter/node-sqlite-dialect";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import type { DBAdapter, DBTransactionAdapter } from "better-auth/adapters";
import { Kysely } from "kysely";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { magicLink } from "better-auth/plugins/magic-link";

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
 * - passkeys through the passkey plugin (Task 3): `rpID` `localhost`, the expected origin exactly
 *   this server's (`origin`, never the request's), a resident key and user verification required.
 *   Registration has no Better Auth session to lean on (the browser never keeps one): who a passkey
 *   is for comes from the live attempt (`AuthHooks.passkeyTarget`), never from the request;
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
/** Sign in with Apple (amendment 2026-12-10): the callback the relay forwards to, and Better Auth's own. */
export const APPLE_CALLBACK_PATH = `${BETTER_AUTH_BASE_PATH}/oauth2/callback/${APPLE_PROVIDER_ID}`;
export const APPLE_CORE_CALLBACK_PATH = `${BETTER_AUTH_BASE_PATH}/callback/${APPLE_PROVIDER_ID}`;
/** Apple's scopes; the fake issuer in E2E knows `name` too. */
const APPLE_SCOPES = ["openid", "email", "name"];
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
  /** The account's email as the method states it (a magic link's address, a provider's claim). */
  readonly email?: string | undefined;
  readonly proof: FlowProof;
}

/**
 * Who a passkey registration is for, decided by the live attempt the request belongs to: the
 * signed-in account (adding a passkey), or a new account (passkey-first sign-up while this Mac has
 * no owner). Undefined: no registration at all.
 */
export type PasskeyTarget = { readonly kind: "existing"; readonly userId: string; readonly name: string; readonly email: string } | { readonly kind: "new" };

/**
 * The request header that carries a passkey flow's challenge to the hooks. `handleApi` drops any
 * value a request brings and sets it only after checking the challenge against the live attempt.
 */
export const FLOW_HEADER = "x-aftermath-auth-flow";

export interface AuthHooks {
  /** A provider account was linked (an explicit link-google / link-apple flow): its attempt binds. */
  readonly accountLinked: (account: { userId: string; providerId: string }, proof: FlowProof) => void;
  /** The account a passkey registration is for, from the request's attempt cookie. */
  readonly passkeyTarget: (cookie: string | null) => PasskeyTarget | undefined;
  /** Refusal code (the `/auth/done?error=` value), or undefined to allow. */
  readonly validate: (input: ValidateInput) => string | undefined;
  /** Whether a session may be made for this request (it proves a live attempt's own flow). */
  readonly mayCreateSession: (proof: FlowProof) => boolean;
  /** A session was made: bind it to the request's attempt. */
  readonly sessionCreated: (session: { id: string; userId: string }, proof: FlowProof) => void;
}

/** Sign in with Apple, as this instance runs it (null: not set up, the provider is not built at all). */
export interface AppleProviderConfig {
  readonly servicesId: string;
  /** The minted ES256 client-secret JWT (`apple-secret.ts`). */
  readonly clientSecret: string;
  readonly discoveryUrl: string;
  /** The relay's return URL (or, in E2E, this server's own callback). */
  readonly redirectURI: string;
  readonly responseMode: "form_post" | "query";
}

/** Magic links (null: not set up, the plugin is not built at all). `send` delivers; it never logs the link. */
export interface MagicLinkConfig {
  readonly send: (data: { email: string; url: string; token: string }) => Promise<void>;
}

export interface BetterAuthConfig {
  readonly origin: string;
  readonly secret: string;
  readonly db: DatabaseSync;
  readonly googleClient: GoogleClient | null;
  readonly discoveryUrl: string;
  readonly apple?: AppleProviderConfig | null | undefined;
  readonly magicLink?: MagicLinkConfig | null | undefined;
  readonly hooks: AuthHooks;
  /** E2E only: while this file exists, storing a passkey fails (the passkey-first atomicity test). */
  readonly failPasskeyInsertFile?: string | undefined;
}

type HookContext =
  | { headers?: Headers | undefined; request?: Request | undefined; query?: Record<string, unknown> | undefined }
  | null
  | undefined;

/** The request's Cookie header, from whichever field the hook's context carries. */
const cookieOf = (context: HookContext): string | null =>
  context?.headers?.get("cookie") ?? context?.request?.headers.get("cookie") ?? null;

/** The flow: the callback's OAuth `state` (its query), or a passkey verify's checked challenge. */
const stateOf = (context: HookContext): string | undefined => {
  // The checked flow header wins: `handleApi` sets it only after matching it to the live attempt.
  const fromHeader = context?.headers?.get(FLOW_HEADER) ?? context?.request?.headers.get(FLOW_HEADER) ?? null;
  if (fromHeader !== null && fromHeader !== "") return fromHeader;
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

const PASSKEY_MODEL = "passkey";

/** E2E only: storing a passkey fails while `failFile` exists (a stand-in for SQLITE_BUSY and the like). */
const failingPasskeys = <A extends DBTransactionAdapter>(adapter: A, failFile: string | undefined): A => {
  if (failFile === undefined) return adapter;
  const call = adapter as unknown as Record<string, (args: AnyArgs) => Promise<unknown>>;
  return {
    ...adapter,
    create: async (args: AnyArgs) => {
      if (args.model === PASSKEY_MODEL && existsSync(failFile)) throw new Error("test switch: passkey insert failed");
      return call.create!(args);
    },
  } as unknown as A;
};

const hashingAdapter = (base: DBAdapter, failFile: string | undefined): DBAdapter => ({
  ...failingPasskeys(hashingSessions(base), failFile),
  transaction: (callback) => base.transaction((trx) => callback(failingPasskeys(hashingSessions(trx), failFile))),
});

/**
 * The explicit link flow (spec: "Google stays available as recovery when configured"): an
 * in-process-only endpoint (`SERVER_ONLY`, and not in `handleApi`'s allowlist) that starts a Google
 * authorization whose state carries `link: { userId, email }`, the way Better Auth's own
 * `link-social` does from a session. The caller (`/auth/begin` for a live link-google attempt of
 * the signed-in owner) is the guard; the callback then links through Better Auth's
 * `linkOAuthAccount`, which runs `validateUserInfo` (action `link-account`) again.
 */
const LINK_ENDPOINT_PATH = "/aftermath/link-provider";
/** `redirectURIs`: each linkable provider's redirect URI (Google, and Apple when set up). */
const linkPlugin = (redirectURIs: Readonly<Record<string, string>>) => ({
  id: "aftermath-link-provider",
  endpoints: {
    aftermathLinkProvider: createAuthEndpoint(
      LINK_ENDPOINT_PATH,
      {
        method: "POST",
        body: z.object({ providerId: z.string(), userId: z.string(), email: z.string(), callbackURL: z.string(), errorCallbackURL: z.string() }),
        metadata: { SERVER_ONLY: true },
      },
      async (c) => {
        const redirectURI = redirectURIs[c.body.providerId];
        const providers = (c.context.socialProviders ?? []) as unknown as readonly ({ id: string } | (() => Promise<{ id: string }>))[];
        let provider: Record<string, unknown> | undefined;
        for (const entry of providers) {
          const value = typeof entry === "function" ? await entry() : entry;
          if (value.id === c.body.providerId) provider = value as Record<string, unknown>;
        }
        if (provider === undefined || redirectURI === undefined) throw new APIError("NOT_FOUND", { message: "That provider is not set up" });
        const idTokenNonce = generateIdTokenNonce(provider as unknown as Parameters<typeof generateIdTokenNonce>[0]);
        const state = await generateState(c as unknown as Parameters<typeof generateState>[0], {
          link: { userId: c.body.userId, email: c.body.email },
          idTokenNonce,
        });
        const create = provider.createAuthorizationURL as (data: Record<string, unknown>) => Promise<URL> | URL;
        const url = await create({ state: state.state, codeVerifier: state.codeVerifier, idTokenNonce, redirectURI });
        return c.json({ url: url.toString() });
      },
    ),
  },
});

/** A passkey-first sign-up's self-asserted name and email (the page sends them as `context`). */
const newAccountOf = (context: string | null | undefined): { name: string; email: string } | undefined => {
  if (typeof context !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(context);
  } catch {
    return undefined;
  }
  const { name, email } = (parsed ?? {}) as { name?: unknown; email?: unknown };
  if (typeof name !== "string" || typeof email !== "string") return undefined;
  const cleanName = name.trim();
  const cleanEmail = email.trim();
  if (cleanName === "" || cleanName.length > PASSKEY_NAME_MAX) return undefined;
  if (cleanEmail.length > PASSKEY_EMAIL_MAX || !/^[^\s@]+@[^\s@]+$/.test(cleanEmail)) return undefined;
  return { name: cleanName, email: cleanEmail };
};

/** The WebAuthn user handle placeholder of a passkey-first registration (its account is made after). */
const NEW_ACCOUNT_ID_BYTES = 16;

const passkeyPlugin = (config: BetterAuthConfig) => {
  const { hooks } = config;
  const targetOf = (ctx: unknown): PasskeyTarget => {
    const target = hooks.passkeyTarget(cookieOf(ctx as HookContext));
    if (target === undefined) throw new APIError("UNAUTHORIZED", { message: "No passkey registration for this request" });
    return target;
  };
  return passkey({
    rpID: PASSKEY_RP_ID,
    rpName: "Aftermath",
    origin: config.origin,
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    schema: { passkey: { modelName: AUTH_TABLES.passkey } },
    registration: {
      requireSession: false,
      resolveUser: ({ ctx, context }) => {
        const target = targetOf(ctx);
        if (target.kind === "existing") return { id: target.userId, name: target.email, displayName: target.name };
        const account = newAccountOf(context);
        if (account === undefined) throw new APIError("BAD_REQUEST", { message: "A name and an email are needed" });
        return { id: randomBytes(NEW_ACCOUNT_ID_BYTES).toString("base64url"), name: account.email, displayName: account.name };
      },
      afterVerification: async ({ ctx, context }) => {
        const target = targetOf(ctx);
        if (target.kind === "existing") return { userId: target.userId };
        const account = newAccountOf(context);
        if (account === undefined) throw new APIError("BAD_REQUEST", { message: "A name and an email are needed" });
        // The owner rule runs here too: `validateUserInfo` refuses it once this Mac has an owner.
        const user = await ctx.context.internalAdapter.createUser({ ...account, emailVerified: false }, { method: "passkey" });
        return { userId: user.id };
      },
    },
  });
};

/** Apple's ID token may carry `email_verified` as a string, and no name: the name falls back to the address's local part. */
const appleUser = (profile: Record<string, unknown>) => {
  const email = typeof profile.email === "string" ? profile.email : "";
  const verified = profile.email_verified === true || profile.email_verified === "true";
  const name = typeof profile.name === "string" && profile.name.trim() !== "" ? profile.name.trim() : email.split("@")[0] || "Apple ID";
  return { name, emailVerified: verified };
};

export const makeBetterAuth = (config: BetterAuthConfig) => {
  const { hooks, db } = config;
  const apple = config.apple ?? null;
  const oauthConfigs = [
    ...(config.googleClient === null
      ? []
      : [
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
        ]),
    ...(apple === null
      ? []
      : [
          {
            providerId: APPLE_PROVIDER_ID,
            clientId: apple.servicesId,
            clientSecret: apple.clientSecret,
            discoveryUrl: apple.discoveryUrl,
            requireIdTokenVerification: true,
            // Apple's web flow documents no PKCE; the code is useless without the minted secret.
            pkce: false,
            scopes: APPLE_SCOPES,
            responseMode: apple.responseMode,
            redirectURI: apple.redirectURI,
            mapProfileToUser: (profile: Record<string, unknown>) => appleUser(profile),
          },
        ]),
  ];
  const linkRedirects: Record<string, string> = {
    ...(config.googleClient === null ? {} : { [GOOGLE_PROVIDER_ID]: `${config.origin}${GOOGLE_CALLBACK_PATH}` }),
    ...(apple === null ? {} : { [APPLE_PROVIDER_ID]: apple.redirectURI }),
  };
  const plugins = [
    passkeyPlugin(config),
    ...(oauthConfigs.length === 0 ? [] : [genericOAuth({ config: oauthConfigs as Parameters<typeof genericOAuth>[0]["config"] }), linkPlugin(linkRedirects)]),
    ...(config.magicLink === null || config.magicLink === undefined
      ? []
      : [
          magicLink({
            expiresIn: MAGIC_LINK_TTL_S,
            // Single-use (consumed atomically) and stored as a hash only.
            storeToken: "hashed",
            sendMagicLink: async ({ email, url, token }) => config.magicLink!.send({ email, url, token }),
          }),
        ]),
  ];
  return betterAuth({
    appName: "Aftermath",
    baseURL: config.origin,
    basePath: BETTER_AUTH_BASE_PATH,
    trustedOrigins: [config.origin],
    secret: config.secret,
    database: (options: BetterAuthOptions) =>
      hashingAdapter(kyselyAdapter(new Kysely({ dialect: new NodeSqliteDialect({ database: db }) }), { type: "sqlite" })(options), config.failPasskeyInsertFile),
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
        const email = typeof data.user.email === "string" ? data.user.email : undefined;
        const sub = typeof profile?.sub === "string" ? profile.sub : undefined;
        const error = hooks.validate({
          action: data.source.action,
          providerId: data.source.oauth?.providerId,
          sub,
          userId: typeof data.user.id === "string" ? data.user.id : undefined,
          email,
          proof: proofOf(context),
        });
        return error === undefined ? undefined : { error };
      },
    },
    session: { modelName: AUTH_TABLES.session, expiresIn: SESSION_LIFETIME_S },
    account: {
      modelName: AUTH_TABLES.account,
      // Pinned, not left to defaults (review M4): an email (a passkey-first owner's is self-asserted)
      // never links a Google account by itself. Linking happens only through the explicit,
      // attempt-bound link-google flow, where the owner chose the Google account (so its email may
      // differ from the self-asserted one).
      accountLinking: { enabled: true, disableImplicitLinking: true, requireLocalEmailVerified: true, allowDifferentEmails: true },
    },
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
          after: async (account, context) => {
            hooks.accountLinked({ userId: account.userId, providerId: account.providerId }, proofOf(context));
          },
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
