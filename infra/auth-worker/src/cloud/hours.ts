import type { Env } from "../env.js";
import type { Owner } from "./access.js";
import { ADDED_CENTS, ADDED_LEFT, INCLUDED_USED, packageOf, packagesOn, periodAt, termsOf } from "./packages.js";

/*
 * Counting a host's hours: each started hour it is up, from its own first report, so a wake that finds
 * no server or never boots uses none. Hetzner bills us by the started hour too, and an idle host
 * sleeps before its hour is over (`hosts.ts`), so an hour sold is never more than one hour bought.
 */

const HOUR_S = 3600;

/**
 * Counts every hour `hostId` has started up to `untilS` and not counted yet; `ended`: the host went
 * down then, so the next time it is up starts a new stretch. Safe to repeat.
 */
export const countHours = async (env: Env, hostId: string, untilS: number, ended: boolean): Promise<void> => {
  const db = env.DB;
  const row = await db
    .prepare("SELECT owner_kind, owner_id, name, size, up_since, (SELECT MAX(hour_at) FROM cloud_hours WHERE host_id = h.id) AS last_at FROM cloud_hosts h WHERE id = ?")
    .bind(hostId)
    .first<{ owner_kind: Owner["kind"]; owner_id: string; name: string; size: string; up_since: number | null; last_at: number | null }>();
  if (row === null || row.up_since === null) return;
  const p = packagesOn(env) ? await packageOf(env, hostId) : null;
  const terms = p === null ? null : termsOf(env, p.size);
  const statements = [];
  let at = row.last_at === null || row.last_at < row.up_since ? row.up_since : row.last_at + HOUR_S;
  // An hour is started once a moment of it has passed; the first one as soon as the host is up.
  for (; at < untilS || at === row.up_since; at += HOUR_S) {
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO cloud_hours (host_id, hour_at, owner_kind, owner_id, host_name, size, package_id, period, bucket)
           SELECT ?3, ?4, ?5, ?6, ?7, ?8, ?1, ?2, CASE WHEN ?1 IS NULL THEN NULL WHEN ${INCLUDED_USED} < ?9 THEN 'included'
             WHEN ${ADDED_LEFT} <= 0 AND ${ADDED_CENTS} > ?10 THEN 'free' ELSE 'added' END`,
        )
        .bind(
          p?.id ?? null,
          p === null ? null : periodAt(p, at),
          hostId,
          at,
          row.owner_kind,
          row.owner_id,
          row.name,
          row.size,
          terms?.hours ?? 0,
          // Free once what is left under the month's most is less than another addition.
          terms === null ? 0 : terms.maxCents - terms.monthCents - terms.addCents,
        ),
    );
  }
  if (ended) statements.push(db.prepare("UPDATE cloud_hosts SET up_since = NULL WHERE id = ? AND up_since = ?").bind(hostId, row.up_since));
  if (statements.length > 0) await db.batch(statements);
};

/** Counts the hours of every host that is up, and closes the stretch of one that went down without being counted. */
export const countAllHours = async (env: Env, nowS: number): Promise<void> => {
  const { results } = await env.DB
    .prepare("SELECT id, state, state_at FROM cloud_hosts WHERE up_since IS NOT NULL AND state != 'waking'")
    .all<{ id: string; state: string; state_at: number }>();
  for (const h of results) await (h.state === "running" ? countHours(env, h.id, nowS, false) : countHours(env, h.id, h.state_at, true));
};
