import type { Env } from "../env.js";
import type { Owner } from "./access.js";
import type { HostRow } from "./hosts.js";
import { emailOwner } from "./notices.js";
import { heldBack, packagesOn } from "./packages.js";

/*
 * The disk of a sleeping host nobody pays for: kept for 30 days after its package ended, then the
 * host is removed, backups included. Two emails come first, a week and a day before. A host that
 * only ran out of hours is paid for: it is never deleted.
 *
 * Deleting waits for the emails, not the calendar: a warning that could not be sent is tried again
 * every hour, and the dates after it move. Where email is off, or nobody can be written to, nothing
 * is ever deleted. A new package ends it; the next time starts from the beginning.
 */

const DAY_S = 86_400;
export const UNPAID_KEPT_S = 30 * DAY_S;
/** How long before the deletion each warning goes out, at least. */
const WARN_S = 7 * DAY_S;
const LAST_WARN_S = DAY_S;

const date = (s: number): string => new Date(s * 1000).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

const warning = (name: string, at: number) => ({
  subject: `Your cloud host will be deleted on ${date(at)}`,
  lines: [
    `Your Aftermath Cloud package ended, so "${name}" and all its files, backups included, will be deleted on ${date(at)}. This can't be undone.`,
    "To keep it, pick a package before then: open Aftermath and go to Settings, then Machines.",
  ],
});

/** One pass of the cron. `remove` deletes a host at the provider, its backups and its row. */
export const tendUnpaid = async (env: Env, nowS: number, remove: (row: HostRow) => Promise<void>): Promise<void> => {
  if (!packagesOn(env)) return;
  const db = env.DB;
  const { results } = await db.prepare("SELECT * FROM cloud_hosts WHERE state IN ('asleep', 'wake_failed') OR unpaid_since IS NOT NULL").all<HostRow>();
  for (const row of results) {
    if (row.state === "removing") continue;
    const owner: Owner = { kind: row.owner_kind, id: row.owner_id };
    // Read for each host, right before anything is decided: a payment may just have come in.
    const unpaid = (row.state === "asleep" || row.state === "wake_failed") && (await heldBack(env, row.id, nowS)) === "package";
    if (!unpaid) {
      if (row.unpaid_since !== null) await db.prepare("UPDATE cloud_hosts SET unpaid_since = NULL, unpaid_warned_at = NULL, unpaid_last_warned_at = NULL WHERE id = ?").bind(row.id).run();
      continue;
    }
    if (row.unpaid_since === null) {
      await db.prepare("UPDATE cloud_hosts SET unpaid_since = ? WHERE id = ?").bind(nowS, row.id).run();
      continue;
    }
    const due = row.unpaid_since + UNPAID_KEPT_S;
    // The cron runs every 5 minutes: this is about once an hour.
    const mayWrite = nowS % 3600 < 300;
    if (row.unpaid_warned_at === null) {
      if (mayWrite && nowS >= due - WARN_S && (await emailOwner(env, owner, warning(row.name, Math.max(due, nowS + WARN_S))))) {
        await db.prepare("UPDATE cloud_hosts SET unpaid_warned_at = ? WHERE id = ?").bind(nowS, row.id).run();
      }
      continue;
    }
    const deleteAt = Math.max(due, row.unpaid_warned_at + WARN_S);
    if (row.unpaid_last_warned_at === null) {
      if (mayWrite && nowS >= deleteAt - LAST_WARN_S && (await emailOwner(env, owner, warning(row.name, Math.max(deleteAt, nowS + LAST_WARN_S))))) {
        await db.prepare("UPDATE cloud_hosts SET unpaid_last_warned_at = ? WHERE id = ?").bind(nowS, row.id).run();
      }
      continue;
    }
    if (nowS < Math.max(deleteAt, row.unpaid_last_warned_at + LAST_WARN_S)) continue;
    // Only if it still sleeps: a wake that began meanwhile keeps it.
    const { meta } = await db
      .prepare("UPDATE cloud_hosts SET state = 'removing', state_detail = NULL, state_at = ? WHERE id = ? AND state IN ('asleep', 'wake_failed')")
      .bind(nowS, row.id)
      .run();
    if (meta.changes !== 1) continue;
    await remove({ ...row, state: "removing", state_at: nowS });
    await emailOwner(env, owner, { subject: "Your cloud host was deleted", lines: [`"${row.name}" and its files were deleted: its package had ended more than 30 days before.`, "You can start a new one any time in Settings, then Machines."] });
  }
};
