import { REMOTE_AUDIT_LIST_MAX, REMOTE_AUDIT_ROWS_MAX, type RemoteAuditEntry, type RemoteAuditKind } from "@aftermath/contracts";
import { Cause, Effect } from "effect";
import { SqlClient } from "effect/sql";

/*
 * The host's access log (remote-access spec, "Accounts, devices, grants and revocation": "Every
 * pair, deny, grant, ungrant, connect, disconnect and revoke is appended to a `remote_audit` table
 * and shown in that view"), plus sign-outs and identity resets. The owner's view lists it merged
 * with `remote_activity` (Task 11: attributed actions with no card line), newest first.
 *
 * Retention: each table keeps its newest `REMOTE_AUDIT_ROWS_MAX` rows, pruned after every write and
 * at boot (by rowid, so a prune is an index range delete, never a scan of the whole table).
 */

/** The kinds this host writes itself (`pair` and `deny` come from `pairing-host.ts`). */
export type AuditKind = Exclude<RemoteAuditKind, "activity">;

const ACTIVITY: RemoteAuditKind = "activity";
const KINDS = new Set<string>(["pair", "deny", "grant", "ungrant", "connect", "disconnect", "revoke", "signed-out", "reset"]);

/** Deletes all but the newest `REMOTE_AUDIT_ROWS_MAX` rows of `remote_audit`. */
export const pruneAudit = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM remote_audit WHERE rowid <= (SELECT rowid FROM remote_audit ORDER BY rowid DESC LIMIT 1 OFFSET ${REMOTE_AUDIT_ROWS_MAX})`;
});

/** Deletes all but the newest `REMOTE_AUDIT_ROWS_MAX` rows of `remote_activity`. */
export const pruneActivity = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM remote_activity WHERE rowid <= (SELECT rowid FROM remote_activity ORDER BY rowid DESC LIMIT 1 OFFSET ${REMOTE_AUDIT_ROWS_MAX})`;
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
    const audit = yield* sql<{ at: string; event: string; accountId: string | null; deviceId: string | null; detail: string | null; seq: number }>`
      SELECT at, event, account_id AS accountId, device_id AS deviceId, detail, rowid AS seq FROM remote_audit ORDER BY at DESC, rowid DESC LIMIT ${n}`;
    const activity = yield* sql<{ at: string; text: string; actor: string; seq: number }>`
      SELECT at, text, actor, rowid AS seq FROM remote_activity ORDER BY at DESC, rowid DESC LIMIT ${n}`;
    const accountOf = (actor: string): string | null => {
      try {
        const parsed = JSON.parse(actor) as { accountId?: unknown };
        return typeof parsed.accountId === "string" ? parsed.accountId : null;
      } catch {
        return null;
      }
    };
    const entries: RemoteAuditEntry[] = [
      ...audit
        .filter((r) => KINDS.has(r.event))
        .map((r): RemoteAuditEntry => ({ at: r.at, kind: r.event as AuditKind, accountId: r.accountId, deviceId: r.deviceId, detail: r.detail ?? "{}" })),
      ...activity.map((r): RemoteAuditEntry => ({ at: r.at, kind: ACTIVITY, accountId: accountOf(r.actor), deviceId: null, detail: r.text })),
    ];
    // ISO timestamps sort as strings; a stable sort keeps each table's own newest-first order on ties.
    entries.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    return entries.slice(0, n);
  }).pipe(Effect.orDie);
