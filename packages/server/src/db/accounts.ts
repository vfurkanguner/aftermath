import { ACCOUNT_KINDS, ACCOUNT_STATUSES, type AccountKind, type AccountStatus } from "@aftermath/contracts";
import { Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

/*
 * The `accounts` table (migration `0009_accounts`). Rows are never hard-deleted: a removed
 * account keeps its row (`removed_at`) so its threads, cards and usage still name it. Only the
 * account service writes here, under its own write lock.
 */

const SqlBool = Schema.Number;

const StoredAccount = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(ACCOUNT_KINDS),
  name: Schema.String,
  configDir: Schema.NullOr(Schema.String),
  managed: SqlBool,
  shareSetup: SqlBool,
  status: Schema.Literals(ACCOUNT_STATUSES),
  statusAt: Schema.NullOr(Schema.String),
  credentialWarning: SqlBool,
  createdAt: Schema.String,
  removedAt: Schema.NullOr(Schema.String),
});

/** An account as stored, including removed ones. */
export interface AccountRow {
  readonly id: string;
  readonly kind: AccountKind;
  readonly name: string;
  readonly configDir: string | null;
  readonly managed: boolean;
  readonly shareSetup: boolean;
  readonly status: AccountStatus;
  readonly statusAt: string | null;
  readonly credentialWarning: boolean;
  readonly createdAt: string;
  readonly removedAt: string | null;
}

const COLUMNS = `id, kind, name, config_dir AS configDir, managed, share_setup AS shareSetup, status,
  status_at AS statusAt, credential_warning AS credentialWarning, created_at AS createdAt,
  removed_at AS removedAt`;

const toRow = (stored: typeof StoredAccount.Type): AccountRow => ({
  ...stored,
  managed: stored.managed !== 0,
  shareSetup: stored.shareSetup !== 0,
  credentialWarning: stored.credentialWarning !== 0,
});

const allRows = SqlSchema.findAll({
  Request: Schema.Void,
  Result: StoredAccount,
  execute: () =>
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.unsafe(`SELECT ${COLUMNS} FROM accounts ORDER BY created_at, rowid`, []),
    ),
});

/** Every account, removed ones included, in creation order. */
export const all = () => allRows(undefined).pipe(Effect.map((rows) => rows.map(toRow)), Effect.orDie);

/** Fails with the SQL error on a unique violation (a live name or a config dir taken). */
export const insert = (a: {
  readonly id: string;
  readonly kind: AccountKind;
  readonly name: string;
  readonly configDir: string;
  readonly managed: boolean;
  readonly shareSetup: boolean;
  readonly createdAt: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO accounts (id, kind, name, config_dir, managed, share_setup, created_at)
      VALUES (${a.id}, ${a.kind}, ${a.name}, ${a.configDir}, ${a.managed ? 1 : 0}, ${a.shareSetup ? 1 : 0}, ${a.createdAt})`;
  }).pipe(Effect.asVoid);

export const rename = (id: string, name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE accounts SET name = ${name} WHERE id = ${id}`;
  }).pipe(Effect.asVoid);

export const markRemoved = (id: string, at: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE accounts SET removed_at = ${at} WHERE id = ${id} AND removed_at IS NULL`;
  }).pipe(Effect.asVoid, Effect.orDie);

/** `credentialWarning` `undefined` leaves the stored flag alone. */
export const setStatus = (id: string, status: AccountStatus, at: string, credentialWarning: boolean | undefined) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const warning = credentialWarning === undefined ? null : credentialWarning ? 1 : 0;
    yield* sql`UPDATE accounts SET status = ${status}, status_at = ${at},
      credential_warning = COALESCE(${warning}, credential_warning) WHERE id = ${id}`;
  }).pipe(Effect.asVoid, Effect.orDie);

/** The project roots (every thread's and worktree's cwd lies under one): sandbox allow-write roots. */
export const projectPaths = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ path: string }>`SELECT path FROM projects`;
    return rows.map((row) => row.path);
  }).pipe(Effect.orDie);
