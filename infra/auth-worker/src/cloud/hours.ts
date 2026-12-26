import type { D1Database, Env } from "../env.js";
import type { Owner } from "./access.js";
import { isSizeName, SIZES, type SizeName } from "./provider.js";

/*
 * What a host's time costs its owner: each started hour it is up, at its size's price, up to a cap per
 * host and calendar month (UTC). It counts from the host's own first report, so a wake that finds no
 * server or never boots costs nothing. Hetzner bills us by the started hour too, and an idle host
 * sleeps before its hour is over (`hosts.ts`), so an hour sold is never more than one hour bought.
 */

const HOUR_S = 3600;

export interface Price {
  readonly hourCents: number;
  /** The most one host costs in a calendar month; null: no cap. */
  readonly monthCents: number | null;
}

export interface Prices {
  readonly sizes: Partial<Record<SizeName, Price>>;
  /** Keeping a host's disk and address, per UTC day, awake or asleep. */
  readonly diskDayCents: number;
}

/** `standard=20:7500,large=40:15000,disk=17`: cents an hour and the monthly cap (which may be left out); `disk`: cents a day. What has no price is free. */
export const pricesFrom = (env: Env): Prices => {
  const prices: Partial<Record<SizeName, Price>> = {};
  let diskDayCents = 0;
  for (const part of (env.CLOUD_PRICES ?? "").split(",")) {
    const m = /^\s*([a-z]+)=(\d{1,6})(?::(\d{1,8}))?\s*$/.exec(part);
    if (m !== null && isSizeName(m[1])) prices[m[1]] = { hourCents: Number(m[2]), monthCents: m[3] === undefined ? null : Number(m[3]) };
    else if (m !== null && m[1] === "disk" && m[3] === undefined) diskDayCents = Number(m[2]);
    else if (part.trim() !== "") throw new Error(`CLOUD_PRICES is malformed at "${part.trim()}" (${Object.keys(SIZES).join(", ")}, disk)`);
  }
  return { sizes: prices, diskDayCents };
};

/** Hosts need a balance here: prices are set and Stripe takes payments. */
export const balanceOn = (env: Env): boolean => (env.STRIPE_SECRET_KEY ?? "").trim() !== "" && Object.keys(pricesFrom(env).sizes).length > 0;

const monthOf = (atS: number): string => new Date(atS * 1000).toISOString().slice(0, 7);

/** What an hour of a host that starts at `atS` costs: its price, or what is left under that month's cap. */
export const nextHourCents = async (env: Env, size: string, hostId: string | null, atS: number): Promise<number> => {
  const price = isSizeName(size) ? pricesFrom(env).sizes[size] : undefined;
  if (price === undefined) return 0;
  if (price.monthCents === null || hostId === null) return price.hourCents;
  const row = await env.DB.prepare("SELECT COALESCE(SUM(cents), 0) AS n FROM cloud_hours WHERE host_id = ? AND month = ?").bind(hostId, monthOf(atS)).first<{ n: number }>();
  return Math.max(0, Math.min(price.hourCents, price.monthCents - Number(row?.n ?? 0)));
};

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
  const price = isSizeName(row.size) ? pricesFrom(env).sizes[row.size] : undefined;
  const statements = [];
  let at = row.last_at === null || row.last_at < row.up_since ? row.up_since : row.last_at + HOUR_S;
  // An hour is started once a moment of it has passed; the first one as soon as the host is up.
  for (; at < untilS || at === row.up_since; at += HOUR_S) {
    const month = monthOf(at);
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO cloud_hours (host_id, hour_at, owner_kind, owner_id, host_name, size, month, prepaid, cents)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, MAX(0, MIN(?, ? - COALESCE(SUM(cents), 0))) FROM cloud_hours WHERE host_id = ? AND month = ?`,
        )
        .bind(hostId, at, row.owner_kind, row.owner_id, row.name, row.size, month, balanceOn(env) ? 1 : 0, price?.hourCents ?? 0, price?.monthCents ?? Number.MAX_SAFE_INTEGER, hostId, month),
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

/** What `owner`'s hosts cost since the day `from` (removed ones included). */
export const chargesSince = async (db: D1Database, owner: Owner, from: string) => {
  const { results } = await db
    .prepare(
      `SELECT host_id, MAX(host_name) AS name, COUNT(*) AS hours, SUM(cents) AS cents FROM cloud_hours
       WHERE owner_kind = ? AND owner_id = ? AND hour_at >= ? GROUP BY host_id ORDER BY host_id`,
    )
    .bind(owner.kind, owner.id, Date.parse(`${from}T00:00:00Z`) / 1000)
    .all<{ host_id: string; name: string; hours: number; cents: number }>();
  const { results: disks } = await db
    .prepare("SELECT host_id, MAX(host_name) AS name, SUM(cents) AS cents FROM cloud_disk_days WHERE owner_kind = ? AND owner_id = ? AND day >= ? GROUP BY host_id ORDER BY host_id")
    .bind(owner.kind, owner.id, from)
    .all<{ host_id: string; name: string; cents: number }>();
  const ids = [...new Set([...results, ...disks].map((r) => r.host_id))].sort();
  const hosts = ids.map((hostId) => {
    const up = results.find((r) => r.host_id === hostId);
    const disk = disks.find((r) => r.host_id === hostId);
    return { hostId, name: up?.name ?? disk!.name, hours: Number(up?.hours ?? 0), hourCents: Number(up?.cents ?? 0), diskCents: Number(disk?.cents ?? 0) };
  });
  return { cents: hosts.reduce((n, h) => n + h.hourCents + h.diskCents, 0), hosts };
};
