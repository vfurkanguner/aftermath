import type { Ctx } from "../context.js";
import type { Env } from "../env.js";
import { json } from "../http.js";
import { randomToken } from "../jose.js";
import { bearer, unauthorized } from "../oidc.js";
import { allows, badRequest, forbidden, ownerFor, permissionsIn, readBody, type Owner } from "./access.js";
import { balanceOf, dollars, emailOwner, isLow } from "./balance.js";
import { balanceOn, nextHourCents } from "./hours.js";
import { settle, stripeCall } from "./stripe.js";

/*
 * Automatic top-up: when the balance runs low, the saved card is charged a fixed amount, up to a
 * monthly limit its owner chose. It stays a prepaid balance: nothing is used before it is paid.
 *
 * One charge at a time per owner, under a key kept before Stripe is asked: an answer that got lost is
 * asked for again with the same key, never charged anew. A card that is declined turns it off, with an
 * email; no card is tried again by itself.
 */

export const AUTO_CENTS = 2_000;
export const AUTO_MONTH_MIN_CENTS = AUTO_CENTS;
export const AUTO_MONTH_MAX_CENTS = 200_000;
/** With nothing running, the balance is low under this (a kept disk still uses it up). */
const LOW_CENTS = 200;
/** Stripe answers a repeated key the same for 24 hours; after that it could charge again. */
const ATTEMPT_KEPT_S = 23 * 3600;

interface AutoRow {
  owner_kind: Owner["kind"];
  owner_id: string;
  account_id: string;
  customer: string;
  payment_method: string;
  month_cents: number;
  attempt: string | null;
  attempt_at: number | null;
}

/** Off where Stripe works out tax: a charge outside its payment page would carry none. */
export const autoOffered = (env: Env): boolean => balanceOn(env) && (env.STRIPE_TAX?.trim() ?? "") === "";

export const validMonthCents = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= AUTO_MONTH_MIN_CENTS && v <= AUTO_MONTH_MAX_CENTS;
const badMonth = () => badRequest(`monthCents is a whole number from ${AUTO_MONTH_MIN_CENTS} to ${AUTO_MONTH_MAX_CENTS}`);

const rowOf = (env: Env, owner: Owner) => env.DB.prepare("SELECT * FROM cloud_auto_topups WHERE owner_kind = ? AND owner_id = ?").bind(owner.kind, owner.id).first<AutoRow>();

/** What the apps show of it; null: not offered here. */
export const autoView = async (env: Env, owner: Owner) => (autoOffered(env) ? { cents: AUTO_CENTS, monthCents: (await rowOf(env, owner))?.month_cents ?? null } : null);

const turnOff = async (env: Env, fetchFn: typeof fetch, row: AutoRow): Promise<void> => {
  await env.DB.prepare("DELETE FROM cloud_auto_topups WHERE owner_kind = ? AND owner_id = ? AND payment_method = ?").bind(row.owner_kind, row.owner_id, row.payment_method).run();
  // The card is forgotten at Stripe too; without its row nothing here can charge it anyway.
  await stripeCall(env, fetchFn, "POST", `/payment_methods/${row.payment_method}/detach`).catch(() => undefined);
};

/** `PUT /cloud/billing/auto` `{ teamId?, monthCents }`: another monthly limit, or null: off, and the card forgotten. Turned on by a payment (`checkout`). */
export const setAuto = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  const owner = ownerFor(who.sub, body.teamId);
  if (owner === null) return badRequest("teamId is malformed");
  if (!allows(await permissionsIn(ctx.env.DB, who.sub, owner), "billing")) return forbidden("paying for the team needs the billing permission");
  const monthCents = body.monthCents;
  if (monthCents !== null && !validMonthCents(monthCents)) return badMonth();
  const row = await rowOf(ctx.env, owner);
  if (monthCents === null) {
    if (row !== null) await turnOff(ctx.env, ctx.fetch, row);
  } else {
    if (row === null) return json(409, { error: "auto_top_up_off", error_description: "Automatic top-up is off. Turn it on with a payment first." });
    await ctx.env.DB.prepare("UPDATE cloud_auto_topups SET month_cents = ? WHERE owner_kind = ? AND owner_id = ?").bind(monthCents, owner.kind, owner.id).run();
  }
  return json(200, { auto: await autoView(ctx.env, owner) });
};

/** Adds an automatic payment to the balance, once, whether Stripe's answer or its webhook says it first. */
export const creditAuto = async (env: Env, intent: Record<string, unknown>, nowS: number): Promise<void> => {
  const meta = (intent.metadata ?? {}) as Record<string, unknown>;
  if (meta.aftermath !== "cloud_auto_topup" || intent.status !== "succeeded") return;
  const { id, amount_received: cents } = intent;
  const kind = meta.owner_kind;
  if (typeof id !== "string" || typeof cents !== "number" || (kind !== "account" && kind !== "team") || typeof meta.owner_id !== "string" || intent.currency !== "usd") throw new Error("an automatic payment that cannot be read");
  await env.DB.batch([
    env.DB
      .prepare("INSERT OR IGNORE INTO cloud_credits (id, owner_kind, owner_id, kind, cents, paid_cents, account_id, at) VALUES (?, ?, ?, 'auto', ?, ?, ?, ?)")
      .bind(`stripe:${id}`, kind, meta.owner_id, cents, cents, String(meta.account_id ?? "") || null, nowS),
    env.DB.prepare("DELETE FROM cloud_balance_notices WHERE owner_kind = ? AND owner_id = ?").bind(kind, meta.owner_id),
    env.DB.prepare("UPDATE cloud_auto_topups SET attempt = NULL, attempt_at = NULL WHERE attempt = ?").bind(String(meta.attempt ?? "")),
    ...settle(env, id, nowS),
  ]);
};

const declined = {
  subject: "Automatic top-up of your Aftermath cloud balance is off",
  lines: [
    `Your card could not be charged ${dollars(AUTO_CENTS)}, so nothing was added and automatic top-up was turned off. When the balance runs out, your cloud machines go to sleep.`,
    "To add to it or turn this on again, open Aftermath and go to Settings, then Machines.",
  ],
};

const charge = async (env: Env, fetchFn: typeof fetch, row: AutoRow, attempt: string, nowS: number): Promise<void> => {
  const account = await env.DB.prepare("SELECT email FROM accounts WHERE id = ?").bind(row.account_id).first<{ email: string | null }>();
  const form = new URLSearchParams({
    amount: String(AUTO_CENTS),
    currency: "usd",
    customer: row.customer,
    payment_method: row.payment_method,
    off_session: "true",
    confirm: "true",
    description: "Aftermath cloud balance (automatic top-up)",
    "metadata[aftermath]": "cloud_auto_topup",
    "metadata[owner_kind]": row.owner_kind,
    "metadata[owner_id]": row.owner_id,
    "metadata[account_id]": row.account_id,
    "metadata[attempt]": attempt,
  });
  if (account?.email != null) form.set("receipt_email", account.email);
  const answer = await stripeCall(env, fetchFn, "POST", "/payment_intents", form, attempt);
  if (answer.ok) {
    if (answer.body.status === "succeeded") return creditAuto(env, answer.body, nowS);
    if (answer.body.status === "processing") return; // The webhook says how it ended.
  } else if (answer.status !== 402 && answer.status !== 400 && answer.status !== 404) {
    return; // Not about the card (Stripe busy, our key refused): asked again with the same key.
  }
  await turnOff(env, fetchFn, row);
  await emailOwner(env, { kind: row.owner_kind, id: row.owner_id }, declined);
};

/** The cron's part: charges the card of every owner whose balance runs low, one charge at a time. */
export const topUpLow = async (env: Env, fetchFn: typeof fetch, nowS: number): Promise<void> => {
  if (!autoOffered(env)) return;
  const month = Date.parse(`${new Date(nowS * 1000).toISOString().slice(0, 7)}-01T00:00:00Z`) / 1000;
  const { results } = await env.DB.prepare("SELECT * FROM cloud_auto_topups").all<AutoRow>();
  for (const row of results) {
    try {
      const owner: Owner = { kind: row.owner_kind, id: row.owner_id };
      if (row.attempt !== null) {
        if (row.attempt_at! > nowS - ATTEMPT_KEPT_S) await charge(env, fetchFn, row, row.attempt, nowS);
        else {
          await turnOff(env, fetchFn, row);
          await emailOwner(env, owner, declined);
        }
        continue;
      }
      // Whoever may no longer pay for the team is not charged for it.
      if (!allows(await permissionsIn(env.DB, row.account_id, owner), "billing")) {
        await turnOff(env, fetchFn, row);
        continue;
      }
      const { results: hosts } = await env.DB
        .prepare("SELECT id, size, state FROM cloud_hosts WHERE owner_kind = ? AND owner_id = ? AND state NOT IN ('failed', 'removing')")
        .bind(owner.kind, owner.id)
        .all<{ id: string; size: string; state: string }>();
      if (hosts.length === 0) continue;
      let hourly = 0;
      for (const h of hosts) if (h.state === "running" || h.state === "waking") hourly += await nextHourCents(env, h.size, h.id, nowS);
      const balance = await balanceOf(env.DB, owner);
      if (balance >= LOW_CENTS && !isLow(balance, hourly)) continue;
      const added = await env.DB
        .prepare("SELECT COALESCE(SUM(cents), 0) AS n FROM cloud_credits WHERE owner_kind = ? AND owner_id = ? AND kind = 'auto' AND at >= ?")
        .bind(owner.kind, owner.id, month)
        .first<{ n: number }>();
      if (Number(added?.n ?? 0) + AUTO_CENTS > row.month_cents) continue; // The usual "low" email goes out.
      const attempt = `auto-${randomToken()}`;
      const claimed = await env.DB
        .prepare("UPDATE cloud_auto_topups SET attempt = ?, attempt_at = ? WHERE owner_kind = ? AND owner_id = ? AND payment_method = ? AND attempt IS NULL")
        .bind(attempt, nowS, owner.kind, owner.id, row.payment_method)
        .run();
      if (Number(claimed.meta?.changes ?? 0) === 1) await charge(env, fetchFn, row, attempt, nowS);
    } catch (error) {
      console.error(`cloud: automatic top-up of ${row.owner_kind} ${row.owner_id} did not finish`, error);
    }
  }
};
