import {
  REMOTE_AUDIT_LIST_MAX,
  REMOTE_AUDIT_PRESENCE_ROWS_MAX,
  REMOTE_AUDIT_ROWS_MAX,
  type RemoteAuditEntry,
  type RemoteAuditKind,
} from "@aftermath/contracts";
import { Cause, Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * The host's access log (remote-access spec, "Accounts, devices, grants and revocation": "Every
 * pair, deny, grant, ungrant, connect, disconnect and revoke is appended to a `remote_audit` table
 * and shown in that view"), plus sign-outs and identity resets. The owner's view lists it merged
 * with `remote_activity` (Task 11: attributed actions with no card line), newest first.
 *
 * Retention (fix round 1, I3): `remote_audit`'s access-management rows (pair, deny, grant, ungrant,
 * revoke, signed-out, reset) keep their newest `REMOTE_AUDIT_ROWS_MAX`; its presence rows (connect,
 * disconnect) keep their own newest `REMOTE_AUDIT_PRESENCE_ROWS_MAX`, so a device that reconnects
 * all day can never push a pairing or a revocation out. `remote_activity` keeps its newest
 * `REMOTE_AUDIT_ROWS_MAX` by `at` (M8: never by rowid, which a VACUUM may renumber on a table with a
 * TEXT key). Pruned after every write and at boot.
 */

/** The presence kinds: capped apart from the access-management rows. */
const PRESENCE_KINDS = ["connect", "disconnect", "push"] as const;

/** The kinds this host writes itself (`pair` and `deny` come from `pairing-host.ts`). */
export type AuditKind = Exclude<RemoteAuditKind, "activity">;

const ACTIVITY: RemoteAuditKind = "activity";
const KINDS = new Set<string>(["pair", "deny", "grant", "ungrant", "connect", "disconnect", "revoke", "signed-out", "reset", "push", "move-begin", "move-commit", "move-abort"]);

/**
 * Prunes `remote_audit`: each class (presence, everything else) down to its own cap. `id` is the
 * table's INTEGER PRIMARY KEY AUTOINCREMENT, so it only ever grows with insertion order.
 */
export const pruneAudit = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // iPhone M4: push rows are as chatty as presence, so they share its cap and never evict a pairing.
  const [connect, disconnect, push] = PRESENCE_KINDS;
  yield* sql`DELETE FROM remote_audit WHERE event IN (${connect}, ${disconnect}, ${push}) AND id <= (
    SELECT id FROM remote_audit WHERE event IN (${connect}, ${disconnect}, ${push}) ORDER BY id DESC LIMIT 1 OFFSET ${REMOTE_AUDIT_PRESENCE_ROWS_MAX})`;
  yield* sql`DELETE FROM remote_audit WHERE event NOT IN (${connect}, ${disconnect}, ${push}) AND id <= (
    SELECT id FROM remote_audit WHERE event NOT IN (${connect}, ${disconnect}, ${push}) ORDER BY id DESC LIMIT 1 OFFSET ${REMOTE_AUDIT_ROWS_MAX})`;
});

/** Deletes all but the newest `REMOTE_AUDIT_ROWS_MAX` rows of `remote_activity` (newest by `at`). */
export const pruneActivity = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM remote_activity WHERE id IN (
    SELECT id FROM remote_activity ORDER BY at DESC, id DESC LIMIT -1 OFFSET ${REMOTE_AUDIT_ROWS_MAX})`;
});

/** Both tables, at boot. */
export const pruneAll = Effect.andThen(pruneAudit, pruneActivity).pipe(
  Effect.orDie,
  Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.sync(() => console.error("[remote] audit prune failed")))),
);

/**
 * Appends one row, then prunes. A record, never a reason for the action to fail: a failed write is
 * logged (without the detail) and the action stands.
 */
export const appendAudit = (kind: AuditKind, accountId: string | null, deviceId: string | null, detail: Record<string, unknown> = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO remote_audit (at, event, account_id, device_id, detail)
      VALUES (${new Date().toISOString()}, ${kind}, ${accountId}, ${deviceId}, ${JSON.stringify(detail)})`;
    yield* pruneAudit;
  }).pipe(
    Effect.orDie,
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.sync(() => console.error(`[remote] audit row (${kind}) not recorded`)),
    ),
  );

/** The newest `limit` entries of both tables, merged, newest first. */
export const listAudit = (limit: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const n = Math.max(0, Math.min(REMOTE_AUDIT_LIST_MAX, Math.floor(Number.isFinite(limit) ? limit : 0)));
    if (n === 0) return [] as RemoteAuditEntry[];
    // Names from this host's own rows, revoked ones included (M4): a revoke row still says whom.
    const audit = yield* sql<{
      at: string;
      event: string;
      accountId: string | null;
      deviceId: string | null;
      detail: string | null;
      accountName: string | null;
      deviceName: string | null;
    }>`
      SELECT r.at, r.event, r.account_id AS accountId, r.device_id AS deviceId, r.detail,
        COALESCE(a.name, da.name) AS accountName, d.name AS deviceName
      FROM remote_audit r
      LEFT JOIN paired_devices d ON d.id = r.device_id
      LEFT JOIN remote_accounts a ON a.id = r.account_id
      LEFT JOIN remote_accounts da ON da.id = d.account_id
      ORDER BY r.at DESC, r.id DESC LIMIT ${n}`;
    const activity = yield* sql<{ at: string; text: string; actor: string }>`
      SELECT at, text, actor FROM remote_activity ORDER BY at DESC, id DESC LIMIT ${n}`;
    const actorOf = (actor: string): { accountId: string | null; name: string | null } => {
      try {
        const parsed = JSON.parse(actor) as { accountId?: unknown; name?: unknown };
        return { accountId: typeof parsed.accountId === "string" ? parsed.accountId : null, name: typeof parsed.name === "string" ? parsed.name : null };
      } catch {
        return { accountId: null, name: null };
      }
    };
    const entries: RemoteAuditEntry[] = [
      ...audit
        .filter((r) => KINDS.has(r.event))
        .map(
          (r): RemoteAuditEntry => ({
            at: r.at,
            kind: r.event as AuditKind,
            accountId: r.accountId,
            deviceId: r.deviceId,
            accountName: r.accountName,
            deviceName: r.deviceName,
            detail: r.detail ?? "{}",
          }),
        ),
      ...activity.map((r): RemoteAuditEntry => {
        const actor = actorOf(r.actor);
        return { at: r.at, kind: ACTIVITY, accountId: actor.accountId, deviceId: null, accountName: actor.name, deviceName: null, detail: r.text };
      }),
    ];
    // ISO timestamps sort as strings; a stable sort keeps each table's own newest-first order on ties.
    entries.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    return entries.slice(0, n);
  }).pipe(Effect.orDie);
