import { LIVE_PREFS_DEFAULT, type LivePrefs, type PushEnv } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * A phone's Live Activity: the token that starts one, the token of the one that shows, and what the
 * phone wants on it. Like every push secret it goes when the device or its account is revoked.
 */

/** Migration `0113_push_live`. Idempotent. */
export const pushLiveMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS push_live (
    device_id TEXT PRIMARY KEY REFERENCES paired_devices(id) ON DELETE CASCADE,
    start_token TEXT,
    token TEXT,
    prefs TEXT
  )`;
  yield* sql`CREATE TRIGGER IF NOT EXISTS push_live_device_ended AFTER UPDATE OF revoked_at ON paired_devices
    WHEN NEW.revoked_at IS NOT NULL BEGIN DELETE FROM push_live WHERE device_id = NEW.id; END`;
  yield* sql`CREATE TRIGGER IF NOT EXISTS push_live_account_ended AFTER UPDATE OF revoked_at ON remote_accounts
    WHEN NEW.revoked_at IS NOT NULL BEGIN
      DELETE FROM push_live WHERE device_id IN (SELECT id FROM paired_devices WHERE account_id = NEW.id);
    END`;
});

export interface LiveChange {
  readonly startToken?: string | undefined;
  readonly token?: string | null | undefined;
  readonly prefs?: LivePrefs | undefined;
}

const prefsOf = (raw: string | null): LivePrefs => {
  try {
    return { ...LIVE_PREFS_DEFAULT, ...(JSON.parse(raw ?? "{}") as Partial<LivePrefs>) };
  } catch {
    return LIVE_PREFS_DEFAULT;
  }
};

/** Only what is given changes; nothing is kept for a device that is not live. */
export const change = (deviceId: string, to: LiveChange) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO push_live (device_id) SELECT ${deviceId}
          WHERE EXISTS (SELECT 1 FROM paired_devices WHERE id = ${deviceId} AND revoked_at IS NULL) ON CONFLICT DO NOTHING`;
        if (to.startToken !== undefined) yield* sql`UPDATE push_live SET start_token = ${to.startToken.toLowerCase()} WHERE device_id = ${deviceId}`;
        if (to.token !== undefined) yield* sql`UPDATE push_live SET token = ${to.token?.toLowerCase() ?? null} WHERE device_id = ${deviceId}`;
        if (to.prefs !== undefined) yield* sql`UPDATE push_live SET prefs = ${JSON.stringify(to.prefs)} WHERE device_id = ${deviceId}`;
      }),
    );
  }).pipe(Effect.orDie);

/** Apple said this token no longer works: only the one that still holds it goes. */
export const drop = (deviceId: string, token: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`UPDATE push_live SET start_token = NULLIF(start_token, ${token}), token = NULLIF(token, ${token}) WHERE device_id = ${deviceId}`,
  ).pipe(Effect.asVoid, Effect.orDie);

export const readLivePrefs = (deviceId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ prefs: string | null }>`SELECT prefs FROM push_live WHERE device_id = ${deviceId}`).pipe(
    Effect.map((rows) => prefsOf(rows[0]?.prefs ?? null)),
    Effect.orDie,
  );

/** A phone's Live Activity as it stands; `deviceToken` is the phone's own, which the account's relay knows it by. */
export interface LiveTarget {
  readonly deviceId: string;
  readonly accountId: string;
  readonly isOwner: boolean;
  readonly env: PushEnv;
  readonly deviceToken: string;
  readonly keySealed: string;
  readonly startToken: string | null;
  readonly token: string | null;
  readonly prefs: LivePrefs;
}

export const readLiveTargets = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<Omit<LiveTarget, "isOwner" | "prefs"> & { kind: string; prefs: string | null }>`
    SELECT d.id AS deviceId, a.id AS accountId, a.kind AS kind, r.env AS env, r.token AS deviceToken, k.key_sealed AS keySealed,
      l.start_token AS startToken, l.token AS token, l.prefs AS prefs
    FROM push_live l
    JOIN push_registrations r ON r.device_id = l.device_id
    JOIN paired_devices d ON d.id = l.device_id
    JOIN remote_accounts a ON a.id = d.account_id
    JOIN device_push_keys k ON k.device_id = d.id
    WHERE d.revoked_at IS NULL AND a.revoked_at IS NULL AND COALESCE(l.token, l.start_token) IS NOT NULL`;
  return rows.map(({ kind, prefs, ...r }): LiveTarget => ({ ...r, isOwner: kind === "owner", prefs: prefsOf(prefs) }));
}).pipe(Effect.orDie);
