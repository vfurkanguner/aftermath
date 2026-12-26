import type { Ctx } from "../context.js";
import type { D1Database } from "../env.js";
import { json } from "../http.js";
import { bearer, unauthorized } from "../oidc.js";
import { allows, badRequest, forbidden, ownerFor, permissionsIn, readBody, type Owner } from "./access.js";
import { chargesSince } from "./hours.js";
import { dayOf, microToUsd, periodOf, PERIODS, type Period } from "./periods.js";

/*
 * Usage and spend limits. Host time comes from the hosts' heartbeats; model spend is what each host
 * reports from its agents' own cost figures (billed to the user's or team's own API key). A limit
 * covers an owner as a whole or one team member, per UTC day, week or month; once reached, the
 * host is told (heartbeat answer) to start no new runs for whom it covers until the period resets.
 */

export interface Reached {
  /** null: the whole owner (every member); else only this member's runs. */
  accountId: string | null;
  period: Period;
  limitUsd: number;
  spentUsd: number;
  resetsAt: number;
}

interface LimitRow {
  account_id: string;
  period: Period;
  micro_usd: number;
}

const spentSince = async (db: D1Database, owner: Owner, from: string, accountId: string | null): Promise<number> => {
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(micro_usd), 0) AS n FROM cloud_spend WHERE owner_kind = ? AND owner_id = ? AND day >= ?${accountId === null ? "" : " AND account_id = ?"}`,
    )
    .bind(...[owner.kind, owner.id, from, ...(accountId === null ? [] : [accountId])])
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
};

/** Every limit of `owner` with what was spent in its current period. */
export const limitStates = async (db: D1Database, owner: Owner, nowS: number) => {
  const { results } = await db
    .prepare("SELECT account_id, period, micro_usd FROM cloud_limits WHERE owner_kind = ? AND owner_id = ? ORDER BY account_id, period")
    .bind(owner.kind, owner.id)
    .all<LimitRow>();
  return Promise.all(
    results.map(async (row) => {
      const { from, resetsAt } = periodOf(row.period, nowS);
      const accountId = row.account_id === "" ? null : row.account_id;
      const spent = await spentSince(db, owner, from, accountId);
      return { accountId, period: row.period, limitUsd: microToUsd(row.micro_usd), spentUsd: microToUsd(spent), resetsAt, reached: spent >= row.micro_usd };
    }),
  );
};

/** The limits of `owner` reached now: new runs they cover wait until `resetsAt`. */
export const reachedLimits = async (db: D1Database, owner: Owner, nowS: number): Promise<Reached[]> =>
  (await limitStates(db, owner, nowS)).filter((l) => l.reached).map(({ reached: _, ...l }) => l);

/** `GET /cloud/usage?teamId=&from=YYYY-MM-DD`: host hours and model spend since `from` (default: this month). */
export const usage = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const owner = ownerFor(who.sub, ctx.url.searchParams.get("teamId"));
  if (owner === null) return badRequest("teamId is malformed");
  if (!allows(await permissionsIn(ctx.env.DB, who.sub, owner), "view")) return forbidden();
  const fromParam = ctx.url.searchParams.get("from");
  if (fromParam !== null && !/^\d{4}-\d{2}-\d{2}$/.test(fromParam)) return badRequest("from must be YYYY-MM-DD");
  const from = fromParam ?? periodOf("monthly", ctx.nowS).from;
  const db = ctx.env.DB;

  const hosts = await db
    .prepare(
      `SELECT host_id, MAX(host_name) AS name, SUM(seconds) AS seconds, SUM(asleep_seconds) AS asleep, SUM(asleep_seconds * disk_gb) AS gb_seconds
       FROM cloud_host_time WHERE owner_kind = ? AND owner_id = ? AND day >= ? GROUP BY host_id ORDER BY host_id`,
    )
    .bind(owner.kind, owner.id, from)
    .all<{ host_id: string; name: string; seconds: number; asleep: number; gb_seconds: number }>();
  const spend = await db
    .prepare("SELECT host_id, account_id, model, SUM(micro_usd) AS micro FROM cloud_spend WHERE owner_kind = ? AND owner_id = ? AND day >= ? GROUP BY host_id, account_id, model")
    .bind(owner.kind, owner.id, from)
    .all<{ host_id: string; account_id: string; model: string; micro: number }>();

  const sum = (rows: { micro: number }[]) => microToUsd(rows.reduce((n, r) => n + Number(r.micro), 0));
  const group = <K extends string>(key: (r: (typeof spend.results)[number]) => K) => {
    const out = new Map<K, typeof spend.results>();
    for (const r of spend.results) out.set(key(r), [...(out.get(key(r)) ?? []), r]);
    return out;
  };
  const hours = (seconds: number) => Math.round((Number(seconds) / 3600) * 100) / 100;
  const byHost = group((r) => r.host_id);
  const byMember = group((r) => r.account_id);
  const byModel = group((r) => r.model);

  return json(200, {
    from,
    to: dayOf(ctx.nowS),
    owner,
    // `hours`: a server ran (billed per hour); `asleepHours`: only the volume was kept;
    // `storageGbHours`: that volume's size times its asleep hours (billed per GB-month).
    total: {
      hours: hours(hosts.results.reduce((n, h) => n + Number(h.seconds), 0)),
      asleepHours: hours(hosts.results.reduce((n, h) => n + Number(h.asleep), 0)),
      storageGbHours: hours(hosts.results.reduce((n, h) => n + Number(h.gb_seconds), 0)),
      usd: sum(spend.results),
    },
    hosts: hosts.results.map((h) => ({
      hostId: h.host_id,
      name: h.name,
      hours: hours(h.seconds),
      asleepHours: hours(h.asleep),
      storageGbHours: hours(h.gb_seconds),
      usd: sum(byHost.get(h.host_id) ?? []),
    })),
    members: [...byMember].map(([accountId, rows]) => ({
      accountId,
      usd: sum(rows),
      models: [...new Set(rows.map((r) => r.model))].map((model) => ({ model, usd: sum(rows.filter((r) => r.model === model)) })),
    })),
    models: [...byModel].map(([model, rows]) => ({ model, usd: sum(rows) })),
    // What the hosts' time costs their owner: started hours, at the price of each.
    charges: await chargesSince(db, owner, from),
    limits: await limitStates(db, owner, ctx.nowS),
  });
};

const USD_MAX = 1_000_000;

/** `PUT /cloud/limits` `{ teamId?, accountId?, period, usd }`: sets a limit; `usd: null` removes it. */
export const putLimit = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  const owner = ownerFor(who.sub, body.teamId);
  if (owner === null) return badRequest("teamId is malformed");
  const db = ctx.env.DB;
  if (!allows(await permissionsIn(db, who.sub, owner), "billing")) return forbidden("setting the team's spend limits needs the billing permission");
  if (!PERIODS.includes(body.period as Period)) return badRequest("period is daily, weekly or monthly");
  const period = body.period as Period;
  let accountId = "";
  if (body.accountId !== undefined && body.accountId !== null && body.accountId !== "") {
    if (owner.kind !== "team") return badRequest("a member limit needs teamId");
    if (typeof body.accountId !== "string" || (await permissionsIn(db, body.accountId, owner)) === null) return badRequest("accountId is not a member of this team");
    accountId = body.accountId;
  }
  if (body.usd === null) {
    await db.prepare("DELETE FROM cloud_limits WHERE owner_kind = ? AND owner_id = ? AND account_id = ? AND period = ?").bind(owner.kind, owner.id, accountId, period).run();
  } else {
    if (typeof body.usd !== "number" || !Number.isFinite(body.usd) || body.usd < 0 || body.usd > USD_MAX) return badRequest("usd is a number from 0 to 1000000, or null");
    await db
      .prepare(
        `INSERT INTO cloud_limits (owner_kind, owner_id, account_id, period, micro_usd, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (owner_kind, owner_id, account_id, period) DO UPDATE SET micro_usd = excluded.micro_usd, updated_at = excluded.updated_at`,
      )
      .bind(owner.kind, owner.id, accountId, period, Math.round(body.usd * 1_000_000), ctx.nowS)
      .run();
  }
  return json(200, { limits: await limitStates(db, owner, ctx.nowS) });
};
