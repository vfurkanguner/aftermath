import type { DeviceKeyAlg } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * Remote access tables (remote-access spec, "Host identity and the LAN listener", "Pairing
 * protocol"). The host keeps its identity (`remote_host`: one row, the private key sealed with the
 * Keychain data key), the accounts and devices it paired and their project grants; a client keeps
 * the hosts it paired with (`paired_hosts`, its device key sealed). `remote_audit` is the access
 * log (pairings, revocations, refusals). A host stores only a device's public key.
 */

/** 0017 (remote access). */
export const remoteMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE remote_host (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    host_id TEXT NOT NULL,
    public_key TEXT NOT NULL,
    private_key_sealed TEXT NOT NULL,
    port INTEGER NOT NULL DEFAULT 0 CHECK (port >= 0 AND port <= 65535),
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    created_at TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE remote_accounts (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('owner', 'person')),
    name TEXT NOT NULL,
    email TEXT,
    google_sub TEXT,
    verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
    created_at TEXT NOT NULL,
    revoked_at TEXT
  )`;
  yield* sql`CREATE UNIQUE INDEX remote_accounts_google_sub ON remote_accounts (google_sub) WHERE google_sub IS NOT NULL`;
  yield* sql`CREATE TABLE remote_grants (
    account_id TEXT NOT NULL REFERENCES remote_accounts(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    granted_at TEXT NOT NULL,
    PRIMARY KEY (account_id, project_id)
  )`;
  yield* sql`CREATE TABLE paired_devices (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES remote_accounts(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    device_pub TEXT NOT NULL,
    paired_at TEXT NOT NULL,
    last_seen_at TEXT,
    revoked_at TEXT,
    ended_reason TEXT
  )`;
  yield* sql`CREATE INDEX paired_devices_by_account ON paired_devices (account_id)`;
  yield* sql`CREATE TABLE paired_hosts (
    host_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    host_pub TEXT NOT NULL,
    device_id TEXT NOT NULL,
    device_key_sealed TEXT NOT NULL,
    last_addresses TEXT NOT NULL DEFAULT '[]',
    paired_as TEXT NOT NULL CHECK (paired_as IN ('owner', 'person')),
    paired_at TEXT NOT NULL
  )`;
  yield* sql`CREATE TABLE remote_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    event TEXT NOT NULL,
    account_id TEXT,
    device_id TEXT,
    detail TEXT
  )`;
  yield* sql`CREATE INDEX remote_audit_by_at ON remote_audit (at)`;
});

export interface HostRow {
  readonly hostId: string;
  readonly publicKey: string;
  readonly privateKeySealed: string;
  readonly port: number;
  readonly enabled: boolean;
}

/** The host identity, or undefined before the first On. */
export const readHost = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ hostId: string; publicKey: string; privateKeySealed: string; port: number; enabled: number }>`
    SELECT host_id AS hostId, public_key AS publicKey, private_key_sealed AS privateKeySealed, port, enabled
    FROM remote_host WHERE id = 1`;
  const row = rows[0];
  return row === undefined ? undefined : ({ ...row, enabled: row.enabled === 1 } satisfies HostRow);
}).pipe(Effect.orDie);

/** Writes the identity once; a second insert is a defect (the identity is made on the first On only). */
export const insertHost = (row: Omit<HostRow, "enabled">) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO remote_host (id, host_id, public_key, private_key_sealed, port, enabled, created_at)
      VALUES (1, ${row.hostId}, ${row.publicKey}, ${row.privateKeySealed}, ${row.port}, 0, ${new Date().toISOString()})`;
  }).pipe(Effect.asVoid, Effect.orDie);

/** A new key pair and host id in place of the old ones (port and enabled kept). */
export const replaceHostIdentity = (row: { readonly hostId: string; readonly publicKey: string; readonly privateKeySealed: string }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE remote_host SET host_id = ${row.hostId}, public_key = ${row.publicKey},
      private_key_sealed = ${row.privateKeySealed} WHERE id = 1`;
  }).pipe(Effect.asVoid, Effect.orDie);

/**
 * Remote final wave I1: ends every live pairing made at or before `at` (an ISO time, the sign-out's):
 * revoked now, with `reason`. A retry after a failed sign-out never ends a pairing made later.
 */
export const endPairingsMadeBy = (reason: string, at: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE paired_devices SET revoked_at = ${new Date().toISOString()}, ended_reason = ${reason}
      WHERE revoked_at IS NULL AND paired_at <= ${at}`;
  }).pipe(Effect.asVoid, Effect.orDie);

/** Ends every live pairing (a host identity reset): revoked now, with `reason`. */
export const endAllPairings = (reason: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE paired_devices SET revoked_at = ${new Date().toISOString()}, ended_reason = ${reason}
      WHERE revoked_at IS NULL`;
  }).pipe(Effect.asVoid, Effect.orDie);

export const setHostPort = (port: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE remote_host SET port = ${port} WHERE id = 1`;
  }).pipe(Effect.asVoid, Effect.orDie);

export const setHostEnabled = (enabled: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE remote_host SET enabled = ${enabled ? 1 : 0} WHERE id = 1`;
  }).pipe(Effect.asVoid, Effect.orDie);

export interface PairedDeviceRow {
  readonly deviceId: string;
  readonly devicePub: string;
  readonly accountId: string;
  /** The account's name (attribution), never the device's. */
  readonly name: string;
  readonly isOwner: boolean;
  /** The device key's algorithm (absent: `ed25519`, a Mac); the verifier never takes it from a request. */
  readonly keyAlg?: DeviceKeyAlg;
}

/** A paired device that is not revoked, on an account that is not revoked; else undefined. */
export const findLiveDevice = (deviceId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ deviceId: string; devicePub: string; keyAlg: DeviceKeyAlg; accountId: string; name: string; kind: string }>`
      SELECT d.id AS deviceId, d.device_pub AS devicePub, d.key_alg AS keyAlg, a.id AS accountId, a.name AS name, a.kind AS kind
      FROM paired_devices d JOIN remote_accounts a ON a.id = d.account_id
      WHERE d.id = ${deviceId} AND d.revoked_at IS NULL AND a.revoked_at IS NULL`;
    const row = rows[0];
    return row === undefined
      ? undefined
      : ({ deviceId: row.deviceId, devicePub: row.devicePub, keyAlg: row.keyAlg, accountId: row.accountId, name: row.name, isOwner: row.kind === "owner" } satisfies PairedDeviceRow);
  }).pipe(Effect.orDie);

/** A device that is paired no longer (it or its account revoked): its public key, for the `unpaired` answer. */
export const findEndedDevice = (deviceId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ devicePub: string; keyAlg: DeviceKeyAlg }>`
      SELECT d.device_pub AS devicePub, d.key_alg AS keyAlg FROM paired_devices d JOIN remote_accounts a ON a.id = d.account_id
      WHERE d.id = ${deviceId} AND (d.revoked_at IS NOT NULL OR a.revoked_at IS NOT NULL)`;
    return rows[0];
  }).pipe(Effect.orDie);

/**
 * 0042 (iPhone spec §4, §5.2, §6.2): a device's key algorithm and kind, and the phone's push key
 * (sealed with the Keychain data key; it goes with its device).
 */
export const iphoneDevicesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE paired_devices ADD COLUMN key_alg TEXT NOT NULL DEFAULT 'ed25519' CHECK (key_alg IN ('ed25519', 'p256'))`;
  yield* sql`ALTER TABLE paired_devices ADD COLUMN device_kind TEXT NOT NULL DEFAULT 'mac' CHECK (device_kind IN ('mac', 'phone'))`;
  yield* sql`CREATE TABLE device_push_keys (
    device_id TEXT PRIMARY KEY REFERENCES paired_devices(id) ON DELETE CASCADE,
    key_sealed TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`;
});

/**
 * 0043 (Noise spec, "Keys"): a device's registered Noise static (base64url X25519, unique among
 * live devices, so no device can make another's handshakes map to it) and, on a client, its host's.
 * A re-pair clears `host_noise_pub` (the pairing upsert); the derived statics change with the keys.
 */
export const noiseKeysMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE paired_devices ADD COLUMN noise_pub TEXT`;
  yield* sql`CREATE UNIQUE INDEX paired_devices_noise_pub ON paired_devices (noise_pub) WHERE noise_pub IS NOT NULL AND revoked_at IS NULL`;
  yield* sql`ALTER TABLE paired_hosts ADD COLUMN host_noise_pub TEXT`;
});

/** The live device (device and account not revoked) whose Noise static is `pub`; else undefined. */
export const findLiveDeviceByNoise = (pub: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ deviceId: string }>`
      SELECT d.id AS deviceId FROM paired_devices d JOIN remote_accounts a ON a.id = d.account_id
      WHERE d.noise_pub = ${pub} AND d.revoked_at IS NULL AND a.revoked_at IS NULL`;
    return rows.length === 1 ? rows[0]?.deviceId : undefined;
  }).pipe(Effect.orDie);

/** Registers a live device's static: `taken` when another live device holds it. Idempotent. */
export const setDeviceNoisePub = (deviceId: string, pub: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const holders = yield* sql<{ id: string }>`SELECT id FROM paired_devices WHERE noise_pub = ${pub} AND revoked_at IS NULL AND id != ${deviceId}`;
    if (holders.length > 0) return "taken" as const;
    yield* sql`UPDATE paired_devices SET noise_pub = ${pub} WHERE id = ${deviceId} AND revoked_at IS NULL`;
    return "ok" as const;
  }).pipe(Effect.orDie);

/** What the LAN guard needs to judge a plaintext request: the device's kind and whether it registered a static. */
export const deviceTransportOf = (deviceId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ kind: "mac" | "phone"; noisePub: string | null }>`
      SELECT device_kind AS kind, noise_pub AS noisePub FROM paired_devices WHERE id = ${deviceId}`;
    return rows[0];
  }).pipe(Effect.orDie);

/**
 * Cloud 2 (Machines): what kind of machine a pairing is (`mac`, or a `cloud` host / own `server`
 * admitted over its direct endpoint) and when it was last reached from here (the honest state:
 * never reached is `unknown`, never `done`).
 */
export const machinesMigration = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE paired_hosts ADD COLUMN machine_kind TEXT NOT NULL DEFAULT 'mac' CHECK (machine_kind IN ('mac', 'cloud', 'server'))`;
  yield* sql`ALTER TABLE paired_hosts ADD COLUMN last_seen_at TEXT`;
});
