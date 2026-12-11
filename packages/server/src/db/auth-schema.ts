import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * `0016_auth` (remote-access spec, "Sign-in (each Mac)"): Better Auth's tables under an `auth_`
 * prefix, plus Aftermath's own two.
 *
 * `AUTH_BETTER_AUTH_DDL` is Better Auth 1.7.29's schema generator output (`getMigrations(…)
 * .compileMigrations()` for SQLite, with `genericOAuth` and `@better-auth/passkey` and the
 * `auth_*` model names), pasted as generated: column names and types are Better Auth's.
 *
 * - `auth_meta`: one row per key; `secret` holds the Better Auth secret, sealed with the Keychain
 *   data key.
 * - `auth_binding`: the one session this Mac counts as signed in, bound by a sign-in attempt (a
 *   session without a binding is never read as signed in), and how it signed in.
 */

export const AUTH_BETTER_AUTH_DDL = [
  `create table "auth_user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);`,
  `create table "auth_session" ("id" text not null primary key, "expiresAt" date not null, "token" text not null unique, "createdAt" date not null, "updatedAt" date not null, "ipAddress" text, "userAgent" text, "userId" text not null references "auth_user" ("id") on delete cascade);`,
  `create table "auth_account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "auth_user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" date, "refreshTokenExpiresAt" date, "scope" text, "password" text, "createdAt" date not null, "updatedAt" date not null);`,
  `create table "auth_verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" date not null, "createdAt" date not null, "updatedAt" date not null);`,
  `create table "auth_passkey" ("id" text not null primary key, "name" text, "publicKey" text not null, "userId" text not null references "auth_user" ("id") on delete cascade, "credentialID" text not null, "counter" integer not null, "deviceType" text not null, "backedUp" integer not null, "transports" text, "createdAt" date, "aaguid" text);`,
  `create index "auth_session_userId_idx" on "auth_session" ("userId");`,
  `create index "auth_account_userId_idx" on "auth_account" ("userId");`,
  `create index "auth_verification_identifier_idx" on "auth_verification" ("identifier");`,
  `create index "auth_passkey_userId_idx" on "auth_passkey" ("userId");`,
  `create index "auth_passkey_credentialID_idx" on "auth_passkey" ("credentialID");`,
] as const;

export const AUTH_AFTERMATH_DDL = [
  `CREATE TABLE auth_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE auth_binding (
    session_id TEXT PRIMARY KEY REFERENCES auth_session(id) ON DELETE CASCADE,
    method TEXT NOT NULL CHECK (method IN ('google', 'passkey')),
    bound_at TEXT NOT NULL
  )`,
] as const;

export const authMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const statement of [...AUTH_BETTER_AUTH_DDL, ...AUTH_AFTERMATH_DDL]) yield* sql.unsafe(statement);
});

/**
 * `0054_auth_methods` (amendment 2026-12-10): a binding may also come from Sign in with Apple or an
 * email magic link. SQLite cannot alter a CHECK, so `auth_binding` is rebuilt (no other table
 * references it; its rows are copied as they are).
 */
export const authMethodsMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`CREATE TABLE auth_binding_next (
    session_id TEXT PRIMARY KEY REFERENCES auth_session(id) ON DELETE CASCADE,
    method TEXT NOT NULL CHECK (method IN ('google', 'passkey', 'apple', 'magic-link')),
    bound_at TEXT NOT NULL
  )`);
  yield* sql.unsafe(`INSERT INTO auth_binding_next (session_id, method, bound_at) SELECT session_id, method, bound_at FROM auth_binding`);
  yield* sql.unsafe(`DROP TABLE auth_binding`);
  yield* sql.unsafe(`ALTER TABLE auth_binding_next RENAME TO auth_binding`);
});

/**
 * `0061_auth_account` (spec 2026-12-11): a binding may come from the Aftermath account (the auth
 * Worker). The old methods stay allowed, so a Mac signed in before keeps its binding (it reads as
 * `account`); `auth_binding` is rebuilt the same way as in `0054`, its rows copied as they are.
 */
export const authAccountMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`CREATE TABLE auth_binding_next (
    session_id TEXT PRIMARY KEY REFERENCES auth_session(id) ON DELETE CASCADE,
    method TEXT NOT NULL CHECK (method IN ('account', 'passkey', 'google', 'apple', 'magic-link')),
    bound_at TEXT NOT NULL
  )`);
  yield* sql.unsafe(`INSERT INTO auth_binding_next (session_id, method, bound_at) SELECT session_id, method, bound_at FROM auth_binding`);
  yield* sql.unsafe(`DROP TABLE auth_binding`);
  yield* sql.unsafe(`ALTER TABLE auth_binding_next RENAME TO auth_binding`);
});
