import { PUSH_PREFS_DEFAULT, type PushEnv, type PushPrefs } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * iPhone push (iPhone spec §6.5, milestone M4): a phone's APNs registration and its switches. Both go
 * with the device row (cascade), and — unlike M1's `device_push_keys`, which stayed until the row was
 * deleted — every push secret of a device also goes the moment it is revoked or unpaired: triggers on
 * `paired_devices.revoked_at` and `remote_accounts.revoked_at` delete the key, the registration and
 * the switches, whichever path ended the pairing (a revoke, an unpair, a sign-out, an identity reset).
 * Sending also reads live devices only, so even a missed delete could never reach a revoked phone.
 */

/** 0047 (iPhone spec §6.5). */
export const pushMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE push_registrations (
    device_id TEXT PRIMARY KEY REFERENCES paired_devices(id) ON DELETE CASCADE,
    token TEXT NOT NULL,
    env TEXT NOT NULL CHECK (env IN ('sandbox', 'production')),
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX push_registrations_by_token ON push_registrations (token)`;
  yield* sql`CREATE TABLE push_prefs (
    device_id TEXT PRIMARY KEY REFERENCES paired_devices(id) ON DELETE CASCADE,
    approvals INTEGER NOT NULL DEFAULT 1 CHECK (approvals IN (0, 1)),
    turns INTEGER NOT NULL DEFAULT 1 CHECK (turns IN (0, 1)),
    cards INTEGER NOT NULL DEFAULT 1 CHECK (cards IN (0, 1))
  )`;
  yield* sql`CREATE TRIGGER push_device_ended AFTER UPDATE OF revoked_at ON paired_devices
    WHEN NEW.revoked_at IS NOT NULL BEGIN
      DELETE FROM device_push_keys WHERE device_id = NEW.id;
      DELETE FROM push_registrations WHERE device_id = NEW.id;
      DELETE FROM push_prefs WHERE device_id = NEW.id;
    END`;
  yield* sql`CREATE TRIGGER push_account_ended AFTER UPDATE OF revoked_at ON remote_accounts
    WHEN NEW.revoked_at IS NOT NULL BEGIN
      DELETE FROM device_push_keys WHERE device_id IN (SELECT id FROM paired_devices WHERE account_id = NEW.id);
      DELETE FROM push_registrations WHERE device_id IN (SELECT id FROM paired_devices WHERE account_id = NEW.id);
      DELETE FROM push_prefs WHERE device_id IN (SELECT id FROM paired_devices WHERE account_id = NEW.id);
    END`;
  // Devices ended before this migration keep no push secret either.
  yield* sql`DELETE FROM device_push_keys WHERE device_id IN (
    SELECT d.id FROM paired_devices d JOIN remote_accounts a ON a.id = d.account_id
    WHERE d.revoked_at IS NOT NULL OR a.revoked_at IS NOT NULL)`;
});

/** A live device's registration: a token moves with its phone, so another device holding it loses it. */
export const upsertRegistration = (deviceId: string, token: string, env: PushEnv) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const lower = token.toLowerCase();
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DELETE FROM push_registrations WHERE token = ${lower} AND device_id != ${deviceId}`;
        yield* sql`INSERT INTO push_registrations (device_id, token, env, updated_at)
          SELECT ${deviceId}, ${lower}, ${env}, ${new Date().toISOString()}
          WHERE EXISTS (SELECT 1 FROM paired_devices WHERE id = ${deviceId} AND revoked_at IS NULL)
          ON CONFLICT (device_id) DO UPDATE SET token = excluded.token, env = excluded.env, updated_at = excluded.updated_at`;
      }),
    );
  }).pipe(Effect.orDie);

export const deleteRegistration = (deviceId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM push_registrations WHERE device_id = ${deviceId}`;
  }).pipe(Effect.orDie);

/** APNs said `410` (the token is no longer valid): only the registration that still holds it goes. */
export const deleteRegistrationToken = (deviceId: string, token: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM push_registrations WHERE device_id = ${deviceId} AND token = ${token}`;
  }).pipe(Effect.orDie);

export const readRegistration = (deviceId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ token: string; env: PushEnv }>`SELECT token, env FROM push_registrations WHERE device_id = ${deviceId}`;
    return rows[0];
  }).pipe(Effect.orDie);

export const readPrefs = (deviceId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ approvals: number; turns: number; cards: number }>`
      SELECT approvals, turns, cards FROM push_prefs WHERE device_id = ${deviceId}`;
    const row = rows[0];
    return row === undefined ? PUSH_PREFS_DEFAULT : ({ approvals: row.approvals === 1, turns: row.turns === 1, cards: row.cards === 1 } satisfies PushPrefs);
  }).pipe(Effect.orDie);

export const writePrefs = (deviceId: string, prefs: PushPrefs) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [a, t, c] = [prefs.approvals ? 1 : 0, prefs.turns ? 1 : 0, prefs.cards ? 1 : 0];
    yield* sql`INSERT INTO push_prefs (device_id, approvals, turns, cards)
      SELECT ${deviceId}, ${a}, ${t}, ${c}
      WHERE EXISTS (SELECT 1 FROM paired_devices WHERE id = ${deviceId} AND revoked_at IS NULL)
      ON CONFLICT (device_id) DO UPDATE SET approvals = excluded.approvals, turns = excluded.turns, cards = excluded.cards`;
  }).pipe(Effect.orDie);

/** One phone the notifier may push to: live device, live account, a registration and a push key. */
export interface PushTarget {
  readonly deviceId: string;
  readonly accountId: string;
  readonly isOwner: boolean;
  readonly token: string;
  readonly env: PushEnv;
  readonly keySealed: string;
  readonly prefs: PushPrefs;
}

export const readTargets = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    deviceId: string;
    accountId: string;
    kind: string;
    token: string;
    env: PushEnv;
    keySealed: string;
    approvals: number | null;
    turns: number | null;
    cards: number | null;
  }>`
    SELECT d.id AS deviceId, a.id AS accountId, a.kind AS kind, r.token AS token, r.env AS env, k.key_sealed AS keySealed,
      p.approvals AS approvals, p.turns AS turns, p.cards AS cards
    FROM push_registrations r
    JOIN paired_devices d ON d.id = r.device_id
    JOIN remote_accounts a ON a.id = d.account_id
    JOIN device_push_keys k ON k.device_id = d.id
    LEFT JOIN push_prefs p ON p.device_id = d.id
    WHERE d.revoked_at IS NULL AND a.revoked_at IS NULL`;
  return rows.map(
    (r): PushTarget => ({
      deviceId: r.deviceId,
      accountId: r.accountId,
      isOwner: r.kind === "owner",
      token: r.token,
      env: r.env,
      keySealed: r.keySealed,
      prefs: { approvals: r.approvals !== 0, turns: r.turns !== 0, cards: r.cards !== 0 },
    }),
  );
}).pipe(Effect.orDie);

/** The names of the owner's own live phones registered for push. */
export const ownerPhoneNames = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ name: string }>`
    SELECT d.name FROM push_registrations r
    JOIN paired_devices d ON d.id = r.device_id JOIN remote_accounts a ON a.id = d.account_id
    WHERE d.revoked_at IS NULL AND a.revoked_at IS NULL AND a.kind = 'owner' ORDER BY d.paired_at, d.id`;
  return rows.map((r) => r.name);
}).pipe(Effect.orDie);

/** Live phones registered for push (the host's Settings line). */
export const countRegistered = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ n: number }>`
    SELECT COUNT(*) AS n FROM push_registrations r
    JOIN paired_devices d ON d.id = r.device_id JOIN remote_accounts a ON a.id = d.account_id
    WHERE d.revoked_at IS NULL AND a.revoked_at IS NULL`;
  return rows[0]?.n ?? 0;
}).pipe(Effect.orDie);
