import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";

/** Raw key/value settings. Typed readers (with defaults and clamping) live with their feature. */
export const get = (key: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ value: string }>`SELECT value FROM settings WHERE key = ${key}`;
    return Option.fromNullishOr(rows[0]?.value);
  }).pipe(Effect.orDie);

export const set = (key: string, value: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO settings (key, value) VALUES (${key}, ${value})
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`;
  }).pipe(Effect.asVoid, Effect.orDie);

/** Deletes the key's row (a missing key is fine). */
export const remove = (key: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM settings WHERE key = ${key}`;
  }).pipe(Effect.asVoid, Effect.orDie);

/**
 * P7a: every row whose key starts with `prefix` (taken literally: `%` and `_` match themselves),
 * as `[key, value]` pairs in key order.
 */
export const listPrefix = (prefix: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const pattern = `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = yield* sql<{ key: string; value: string }>`SELECT key, value FROM settings WHERE key LIKE ${pattern} ESCAPE '\\' ORDER BY key`;
    return rows.map((r) => [r.key, r.value] as const);
  }).pipe(Effect.orDie);
