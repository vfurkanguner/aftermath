import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * The host's accounts view and revocation (remote-access Task 10). Revocation only ever sets
 * `revoked_at` (never clears it): a revoked device or account stays revoked, and a later pairing of
 * the same person makes a new account row (Task 5's rule). Nothing here can revive one.
 */

/** `paired_devices.ended_reason` values this task writes (`identity-reset` is Task 4's). */
export const ENDED_REVOKED = "revoked";
/** The client signed out (its `/unpair`). */
export const ENDED_SIGNED_OUT = "signed-out";
/** The host's owner signed out: every pairing ends. */
export const ENDED_HOST_SIGNED_OUT = "host-signed-out";

export interface AccountRow {
  readonly accountId: string;
  readonly kind: "owner" | "person";
  readonly name: string;
  readonly email: string;
  readonly verified: boolean;
}
export interface DeviceRow {
  readonly deviceId: string;
  readonly accountId: string;
  readonly name: string;
  readonly pairedAt: string;
  readonly lastSeenAt: string | null;
  /** `paired_devices.device_kind`: a Mac or a phone (the row's icon). */
  readonly kind?: string;
  /** 1: the phone registered for this Mac's notifications. */
  readonly notifies?: number;
}

/**
 * AFT-546: the auth Worker account ids (`google_sub`, set only when the Worker verified it) of the
 * accounts this host admits, sorted: the directory row's `relayAccess`, so their devices get relay
 * tickets for this Mac. Revoked accounts drop out, and with them their tickets.
 */
export const relayAccessSubs = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ sub: string }>`
    SELECT DISTINCT google_sub AS sub FROM remote_accounts WHERE revoked_at IS NULL AND verified = 1 AND google_sub IS NOT NULL ORDER BY google_sub LIMIT 200`;
  return rows.map((r) => r.sub);
});

/** Accounts not revoked, their live devices and the people's grants. */
export const readAccounts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const accounts = yield* sql<{ accountId: string; kind: string; name: string; email: string | null; verified: number }>`
    SELECT id AS accountId, kind, name, email, verified FROM remote_accounts WHERE revoked_at IS NULL ORDER BY kind = 'person', created_at, id`;
  const devices = yield* sql<DeviceRow>`
    SELECT id AS deviceId, account_id AS accountId, name, paired_at AS pairedAt, last_seen_at AS lastSeenAt, device_kind AS kind,
      EXISTS (SELECT 1 FROM push_registrations r WHERE r.device_id = paired_devices.id) AS notifies
    FROM paired_devices WHERE revoked_at IS NULL ORDER BY paired_at, id`;
  const grants = yield* sql<{ accountId: string; projectId: string }>`
    SELECT account_id AS accountId, project_id AS projectId FROM remote_grants ORDER BY project_id`;
  return {
    accounts: accounts.map(
      (a): AccountRow => ({ accountId: a.accountId, kind: a.kind === "owner" ? "owner" : "person", name: a.name, email: a.email ?? "", verified: a.verified === 1 }),
    ),
    devices,
    grants,
  };
}).pipe(Effect.orDie);

/** A live device's names, for presence (`connected`, the notification); undefined when not live. */
export const deviceInfo = (deviceId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ accountId: string; accountName: string; kind: string; deviceName: string }>`
      SELECT a.id AS accountId, a.name AS accountName, a.kind AS kind, d.name AS deviceName
      FROM paired_devices d JOIN remote_accounts a ON a.id = d.account_id
      WHERE d.id = ${deviceId} AND d.revoked_at IS NULL AND a.revoked_at IS NULL`;
    const row = rows[0];
    return row === undefined ? undefined : { accountId: row.accountId, accountName: row.accountName, owner: row.kind === "owner", deviceName: row.deviceName };
  }).pipe(Effect.orDie);

export const touchLastSeen = (deviceId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE paired_devices SET last_seen_at = ${new Date().toISOString()} WHERE id = ${deviceId}`;
  }).pipe(Effect.orDie);

/** Ends one live device; its account id, or undefined when there was no live device by that id. */
export const revokeDeviceRow = (deviceId: string, reason: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ accountId: string }>`
      UPDATE paired_devices SET revoked_at = ${new Date().toISOString()}, ended_reason = ${reason}
      WHERE id = ${deviceId} AND revoked_at IS NULL RETURNING account_id AS accountId`;
    return rows[0]?.accountId;
  }).pipe(Effect.orDie);

/** Ends an account and every live device of it (one transaction); the devices, or undefined when no live account. */
export const revokeAccountRow = (accountId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const now = new Date().toISOString();
        const hit = yield* sql<{ id: string }>`UPDATE remote_accounts SET revoked_at = ${now} WHERE id = ${accountId} AND revoked_at IS NULL RETURNING id`;
        if (hit.length === 0) return undefined;
        const devices = yield* sql<{ id: string }>`
          UPDATE paired_devices SET revoked_at = ${now}, ended_reason = ${ENDED_REVOKED}
          WHERE account_id = ${accountId} AND revoked_at IS NULL RETURNING id`;
        return devices.map((d) => d.id);
      }),
    );
  }).pipe(Effect.orDie);
