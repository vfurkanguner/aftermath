import type { Env } from "../env.js";
import { json } from "../http.js";
import type { Owner } from "./access.js";
import { isSizeName, SIZES, type SizeName } from "./provider.js";

/*
 * What a package gives and what is left of it. A package is a month of one cloud host: a number of
 * hours it may be up, and how many agents work on it at once. Hours added to it stay until used.
 * Once a month's added hours have cost the most a month may cost, its further hours cost nothing.
 *
 * Nothing here is stored as a balance: it is worked out from the hours counted (`hours.ts`) and the
 * payments made (`payments.ts`). Packages hold hosts back only where Stripe is set up (`packagesOn`);
 * a deployment without it runs hosts free.
 */

export interface PackageTerms {
  monthCents: number;
  hours: number;
  agents: number;
  /** What is added at once, by itself or by hand (by hand also a multiple). */
  addHours: number;
  addCents: number;
  /** The most a month costs in all, the month itself included. */
  maxCents: number;
}

export interface PackageRow {
  id: string;
  owner_kind: Owner["kind"];
  owner_id: string;
  account_id: string;
  size: string;
  next_size: string | null;
  priced_size: string;
  host_id: string | null;
  wants_host: string | null;
  purchase: string;
  status: string;
  period_start: number;
  period_end: number;
  cancels: number;
  disputed: number;
  customer: string;
  payment_method: string | null;
  card_last4: string | null;
  auto_add: number;
  card_refused_at: number | null;
  created_at: number;
}

/** `standard=2000:150:4:50:500:5500,large=…`: a month's cents, its hours, agents at once, hours added at once, their cents, the most a month costs. */
export const termsFrom = (env: Env): Partial<Record<SizeName, PackageTerms>> => {
  const out: Partial<Record<SizeName, PackageTerms>> = {};
  for (const part of (env.CLOUD_PACKAGES ?? "").split(",")) {
    if (part.trim() === "") continue;
    const m = /^\s*([a-z]+)=(\d{1,6}):(\d{1,4}):(\d{1,3}):(\d{1,4}):(\d{1,6}):(\d{1,7})\s*$/.exec(part);
    const [monthCents, hours, agents, addHours, addCents, maxCents] = (m?.slice(2) ?? []).map(Number) as [number, number, number, number, number, number];
    if (m === null || !isSizeName(m[1]) || agents < 1 || addHours < 1 || addCents < 1 || maxCents < monthCents) {
      throw new Error(`CLOUD_PACKAGES is malformed at "${part.trim()}" (${Object.keys(SIZES).join(", ")}: cents:hours:agents:addHours:addCents:maxCents)`);
    }
    out[m[1]] = { monthCents, hours, agents, addHours, addCents, maxCents };
  }
  return out;
};

/** Hosts need a package here: packages are set and Stripe takes payments. */
export const packagesOn = (env: Env): boolean => (env.STRIPE_SECRET_KEY ?? "").trim() !== "" && Object.keys(termsFrom(env)).length > 0;

/** The terms of a stored size; one no longer sold keeps nothing but its month. */
export const termsOf = (env: Env, size: string): PackageTerms =>
  (isSizeName(size) ? termsFrom(env)[size] : undefined) ?? { monthCents: 0, hours: 0, agents: 1, addHours: 1, addCents: 0, maxCents: 0 };

/** Stripe tries a renewal about an hour after the month begins, and its event may be late. */
const RENEWAL_GRACE_S = 24 * 3600;
/** A renewal the card refused: the host goes on this long while Stripe tries again. */
const PAST_DUE_S = 3 * 86_400;

/** Whether the package is paid for at `atS`. */
export const isActive = (p: PackageRow, atS: number): boolean => {
  if (p.disputed === 1) return false;
  if (p.status === "active" || p.status === "trialing") return atS < p.period_end + (p.cancels === 1 ? 0 : RENEWAL_GRACE_S);
  return p.status === "past_due" && atS < p.period_start + PAST_DUE_S;
};

/** The start of the package's month that holds `atS`: the next one's from the moment this one ends. */
export const periodAt = (p: Pick<PackageRow, "period_start" | "period_end">, atS: number): number => (atS < p.period_end ? p.period_start : p.period_end);

/** What a refund or a dispute left of a one-off payment: its share of `what`. */
export const KEPT = (what: "hours" | "cents"): string =>
  `(c.${what} - MIN(c.${what}, CAST(ROUND(1.0 * c.${what} * COALESCE((SELECT SUM(t.cents) FROM cloud_takebacks t WHERE t.payment = c.payment), 0) / MAX(1, COALESCE(c.paid_cents, c.cents))) AS INTEGER)))`;

/** SQL: the added hours left of package `?1`, and what was added to its month `?2`, in cents. */
export const ADDED_LEFT = `((SELECT COALESCE(SUM(${KEPT("hours")}), 0) FROM cloud_charges c WHERE c.package_id = ?1 AND c.status = 'paid') - (SELECT COUNT(*) FROM cloud_hours WHERE package_id = ?1 AND bucket = 'added'))`;
export const ADDED_CENTS = `(SELECT COALESCE(SUM(${KEPT("cents")}), 0) FROM cloud_charges c WHERE c.package_id = ?1 AND c.status = 'paid' AND c.kind != 'change' AND c.period = ?2)`;
export const INCLUDED_USED = "(SELECT COUNT(*) FROM cloud_hours WHERE package_id = ?1 AND bucket = 'included' AND period = ?2)";

export interface HoursLeft {
  /** Of the month's own and the added ones. */
  left: number;
  /** Nothing more is charged this month: hours past `left` cost nothing. */
  free: boolean;
  /** What may still be added this month, in cents. */
  roomCents: number;
}

export const hoursLeft = async (env: Env, p: PackageRow, atS: number): Promise<HoursLeft> => {
  const terms = termsOf(env, p.size);
  const row = await env.DB
    .prepare(`SELECT ${INCLUDED_USED} AS used, ${ADDED_LEFT} AS added, ${ADDED_CENTS} AS cents`)
    .bind(p.id, periodAt(p, atS))
    .first<{ used: number; added: number; cents: number }>();
  const roomCents = Math.max(0, terms.maxCents - terms.monthCents - Number(row!.cents));
  return { left: Math.max(0, Math.max(0, terms.hours - Number(row!.used)) + Number(row!.added)), free: roomCents < terms.addCents, roomCents };
};

/** Whether the package pays an hour that starts at `atS`. */
export const paysHour = async (env: Env, p: PackageRow, atS: number): Promise<boolean> => {
  if (!isActive(p, atS)) return false;
  const h = await hoursLeft(env, p, atS);
  return h.left > 0 || h.free;
};

export const packageOf = (env: Env, hostId: string): Promise<PackageRow | null> => env.DB.prepare("SELECT * FROM cloud_packages WHERE host_id = ?").bind(hostId).first<PackageRow>();

/** Why `hostId` may not be up at `atS`: its package ended (or it has none), or its hours are used up; null: it may. */
export const heldBack = async (env: Env, hostId: string, atS: number): Promise<"package" | "hours" | null> => {
  if (!packagesOn(env)) return null;
  const p = await packageOf(env, hostId);
  if (p === null || !isActive(p, atS)) return "package";
  return (await paysHour(env, p, atS)) ? null : "hours";
};

/** 402: the words the apps show. */
export const heldResponse = (why: "package" | "hours"): Response =>
  why === "hours"
    ? json(402, { error: "no_hours_left", error_description: "This month's hours are used up. Add hours, then try again." })
    : json(402, { error: "package_needed", error_description: "Pick an Aftermath Cloud package first." });
