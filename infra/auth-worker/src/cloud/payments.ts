import { mayStay } from "../accounts.js";
import type { Ctx } from "../context.js";
import type { Env } from "../env.js";
import { json } from "../http.js";
import { randomToken } from "../jose.js";
import { bearer, unauthorized } from "../oidc.js";
import { allows, badRequest, forbidden, ownerFor, permissionsIn, readBody, validName, type Owner } from "./access.js";
import { HOSTS_PER_OWNER, image, insertHost, type HostRow } from "./hosts.js";
import { countHours } from "./hours.js";
import { notify } from "./notices.js";
import { hoursLeft, isActive, type PackageRow, packagesOn, periodAt, termsFrom, termsOf } from "./packages.js";
import { isSizeName, type SizeName } from "./provider.js";
import { stripeCall } from "./stripe.js";

/*
 * Buying and changing packages. A package is a Stripe subscription, bought on Stripe's payment page in
 * the browser. Stripe is the only truth about it: whatever happens (an event, an answer that got lost,
 * an event that never came), `syncPackage` reads the subscription again and stores what it says.
 *
 * Added hours, and the difference to a larger package, are one-off charges to the subscription's card
 * (`cloud_charges`). A charge is stored before Stripe is asked, its id is the idempotency key: an
 * answer that got lost is asked for again, never charged anew. One the bank wants confirmed is
 * finished on a payment page. No card or address reaches this Worker's database but a card's last
 * four digits.
 */

export const BILLING_DONE_PATH = "/cloud/billing/done";

type Json = Record<string, unknown>;
type Call = { env: Env; fetch: typeof fetch; nowS: number };
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const whole = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
/** A Stripe reference: its id, whether Stripe sent the id or the whole object. */
const ref = (v: unknown): string | null => text(v) ?? (typeof v === "object" && v !== null ? text((v as Json).id) : null);

/** Stripe answers a repeated key the same for 24 hours; after that it could charge again. */
const CHARGE_KEPT_S = 23 * 3600;
/** A payment page is open this long (Stripe's most is 24 hours). */
const PAGE_OPEN_S = 23 * 3600;
/** A charge this young may still be waiting for its answer in the request that made it. */
const CHARGE_RUNS_S = 60;
/** Hours are added by themselves once this few are left. */
const AUTO_AT_HOURS = 1;
/** With fewer than this left, and none added by themselves, an email says so. */
const LOW_HOURS = 5;
/** The multiples of a size's `addHours` offered at once. */
const ADD_STEPS = [1, 2, 4];

const NAMES: Readonly<Record<SizeName, string>> = { standard: "Standard", large: "Large" };
const productName = (size: string): string => `Aftermath Cloud ${NAMES[size as SizeName] ?? size}`;

/** Off where Stripe works out tax: a charge outside its payment page would carry none. */
const chargesCard = (env: Env): boolean => (env.STRIPE_TAX?.trim() ?? "") === "";

/** A larger package costs more a month. */
const isLarger = (env: Env, a: string, b: string): boolean => termsOf(env, a).monthCents > termsOf(env, b).monthCents;

interface ChargeRow {
  id: string;
  package_id: string;
  kind: "hours" | "auto" | "change";
  hours: number;
  size: string | null;
  cents: number;
  period: number;
  status: string;
  url: string | null;
  /** Stripe's id of the payment page at `url`. */
  page: string | null;
  at: number;
}

const byId = (env: Env, id: string) => env.DB.prepare("SELECT * FROM cloud_packages WHERE id = ?").bind(id).first<PackageRow>();

/* ---- What the apps show ---- */

const packageView = async (env: Env, p: PackageRow, nowS: number) => {
  const h = await hoursLeft(env, p, nowS);
  const terms = termsOf(env, p.size);
  const open = await env.DB
    .prepare("SELECT * FROM cloud_charges WHERE package_id = ? AND (status = 'pending' OR (status = 'action' AND at > ?)) ORDER BY at DESC, rowid DESC LIMIT 1")
    .bind(p.id, nowS - PAGE_OPEN_S)
    .first<ChargeRow>();
  return {
    id: p.id,
    size: p.size,
    /** What the app that bought it knows it by (`buy`). */
    purchase: p.purchase,
    hostId: p.host_id,
    active: isActive(p, nowS),
    /** The card was refused for the month itself: Stripe tries again for a few days. */
    pastDue: p.status === "past_due",
    renewsAt: p.period_end,
    cancels: p.cancels === 1,
    /** The smaller package it becomes at `renewsAt`. */
    nextSize: p.next_size,
    hoursLeft: h.left,
    /** Nothing more is charged this month, however long the host is up. */
    free: h.free,
    /** What can be added now: hours and cents. */
    adds: ADD_STEPS.map((n) => ({ hours: n * terms.addHours, cents: n * terms.addCents })).filter((a) => terms.addCents > 0 && a.cents <= h.roomCents),
    /** Hours are added by themselves when they run out; null: not offered here. */
    autoAdd: chargesCard(env) ? p.auto_add === 1 : null,
    cardLast4: p.card_last4,
    cardRefused: p.card_refused_at !== null,
    /** A payment being made: `url` is where to finish it, null while the card is charged. */
    paying: open === null ? null : { kind: open.kind, hours: open.hours, cents: open.cents, url: open.url },
  };
};

/** `GET /cloud/billing?teamId=`: the packages sold here, and the ones the owner has. */
export const billing = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const owner = ownerFor(who.sub, ctx.url.searchParams.get("teamId"));
  if (owner === null) return badRequest("teamId is malformed");
  const permissions = await permissionsIn(ctx.env.DB, who.sub, owner);
  if (!allows(permissions, "view")) return forbidden();
  await makeWantedHosts(ctx, owner);
  const { results } = await ctx.env.DB
    .prepare("SELECT * FROM cloud_packages WHERE owner_kind = ? AND owner_id = ? ORDER BY created_at, rowid")
    .bind(owner.kind, owner.id)
    .all<PackageRow>();
  const team = owner.kind === "team" ? await ctx.env.DB.prepare("SELECT name FROM teams WHERE id = ?").bind(owner.id).first<{ name: string }>() : null;
  return json(200, {
    owner,
    teamName: team?.name ?? null,
    /** False: this deployment sells nothing and holds no host back. */
    on: packagesOn(ctx.env),
    /** False: this deployment can make no host at all; the apps then show no way to get one. */
    setUp: ctx.cloud !== null && image(ctx.env) !== null,
    canPay: allows(permissions, "billing"),
    hostsMax: HOSTS_PER_OWNER,
    hosts: await placesTaken(ctx.env, owner, ctx.nowS),
    offers: termsFrom(ctx.env),
    autoAdd: chargesCard(ctx.env),
    // One that ended is only of interest while its host is still kept.
    packages: await Promise.all(results.filter((p) => isActive(p, ctx.nowS) || p.host_id !== null).map((p) => packageView(ctx.env, p, ctx.nowS))),
  });
};

/** The owner's hosts, and the paid packages that have none yet. */
const placesTaken = async (env: Env, owner: Owner, nowS: number): Promise<number> => {
  const hosts = await env.DB.prepare("SELECT COUNT(*) AS n FROM cloud_hosts WHERE owner_kind = ? AND owner_id = ?").bind(owner.kind, owner.id).first<{ n: number }>();
  return Number(hosts?.n ?? 0) + (await freePackages(env, owner, nowS)).length;
};

export const freePackages = async (env: Env, owner: Owner, nowS: number): Promise<PackageRow[]> => {
  const { results } = await env.DB
    .prepare("SELECT * FROM cloud_packages WHERE owner_kind = ? AND owner_id = ? AND host_id IS NULL ORDER BY created_at, rowid")
    .bind(owner.kind, owner.id)
    .all<PackageRow>();
  return results.filter((p) => isActive(p, nowS));
};

/* ---- Buying ---- */

const notOn = () => json(503, { error: "billing_not_set_up", error_description: "Payments are not set up on this server." });
const pageFailed = () => json(502, { error: "payment_page_failed", error_description: "The payment page did not open. You haven't paid anything. Try again in a minute." });

/** Opens one of Stripe's payment pages; null when it could not. */
const openPage = async (ctx: Pick<Ctx, "env" | "fetch" | "issuer">, form: Record<string, string>): Promise<{ id: string; url: string } | null> => {
  const all = new URLSearchParams({ success_url: `${ctx.issuer}${BILLING_DONE_PATH}?result=${form.mode === "setup" ? "card" : "paid"}`, cancel_url: `${ctx.issuer}${BILLING_DONE_PATH}?result=cancelled`, ...form });
  // Everyone pays the price the app shows, in dollars: Stripe would turn it into the buyer's currency.
  if (form.mode !== "setup") all.set("adaptive_pricing[enabled]", "false");
  const answer = await stripeCall(ctx.env, ctx.fetch, "POST", "/checkout/sessions", all).catch(() => null);
  const url = answer?.ok === true ? text(answer.body.url) : null;
  const id = answer?.ok === true ? text(answer.body.id) : null;
  return id !== null && url?.startsWith("https://") === true ? { id, url } : null;
};

const taxOf = (env: Env): Record<string, string> => {
  const tax = env.STRIPE_TAX?.trim() ?? "";
  return {
    ...(tax === "" ? {} : { "line_items[0][price_data][tax_behavior]": "exclusive" }),
    ...(tax === "automatic" ? { "automatic_tax[enabled]": "true" } : {}),
    ...(tax === "managed" ? { "managed_payments[enabled]": "true" } : {}),
    ...(env.STRIPE_TAX_CODE?.trim() ? { "line_items[0][price_data][product_data][tax_code]": env.STRIPE_TAX_CODE.trim() } : {}),
  };
};

/**
 * `POST /cloud/billing/buy` `{ teamId?, size, autoAdd?, name?, hostId? }`: a payment page for a
 * package; answers its `url` and `purchase`, by which the app finds the package once it is paid. Its
 * host is made then, named `name`; with `hostId` it takes over a host whose package ended.
 */
export const buy = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const { env } = ctx;
  // Nothing is sold where no host could be made for it.
  if (!packagesOn(env) || ctx.cloud === null || image(env) === null) return notOn();
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  const owner = ownerFor(who.sub, body.teamId);
  if (owner === null) return badRequest("teamId is malformed");
  if (!allows(await permissionsIn(env.DB, who.sub, owner), "billing")) return forbidden("paying for the team needs the billing permission");
  const size = body.size;
  const terms = isSizeName(size) ? termsFrom(env)[size] : undefined;
  if (!isSizeName(size) || terms === undefined) return badRequest(`size is one of: ${Object.keys(termsFrom(env)).join(", ")}`);
  if (body.autoAdd !== undefined && typeof body.autoAdd !== "boolean") return badRequest("autoAdd is true or false");
  if (body.name !== undefined && !validName(body.name)) return badRequest("name is up to 100 characters");
  let host: HostRow | null = null;
  if (body.hostId !== undefined) {
    host = await env.DB.prepare("SELECT * FROM cloud_hosts WHERE id = ? AND owner_kind = ? AND owner_id = ?").bind(String(body.hostId), owner.kind, owner.id).first<HostRow>();
    if (host === null) return json(404, { error: "not_found" });
    const has = await env.DB.prepare("SELECT * FROM cloud_packages WHERE host_id = ?").bind(host.id).first<PackageRow>();
    if (has !== null && isActive(has, ctx.nowS)) return json(409, { error: "has_package", error_description: "This cloud host already has a package." });
  } else if ((await placesTaken(env, owner, ctx.nowS)) >= HOSTS_PER_OWNER) {
    return json(409, { error: "too_many_hosts", error_description: `You already have ${HOSTS_PER_OWNER} cloud hosts. Remove one in Machines to add another.` });
  }
  const purchase = `p-${randomToken(12)}`;
  const account = await env.DB.prepare("SELECT email FROM accounts WHERE id = ?").bind(who.sub).first<{ email: string | null }>();
  const meta: Record<string, string> = {
    aftermath: "cloud_package",
    owner_kind: owner.kind,
    owner_id: owner.id,
    account_id: who.sub,
    size,
    purchase,
    auto_add: body.autoAdd === false || !chargesCard(env) ? "0" : "1",
    ...(host === null ? { host_name: typeof body.name === "string" ? body.name.trim() : "Aftermath Cloud" } : { host_id: host.id }),
  };
  const page = await openPage(ctx, {
    mode: "subscription",
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(terms.monthCents),
    "line_items[0][price_data][recurring][interval]": "month",
    "line_items[0][price_data][product_data][name]": productName(size),
    ...(account?.email == null ? {} : { customer_email: account.email }),
    // On the page for its event, on the subscription for good.
    ...Object.fromEntries(Object.entries(meta).flatMap(([k, v]) => [[`metadata[${k}]`, v], [`subscription_data[metadata][${k}]`, v]])),
    ...taxOf(env),
  });
  return page === null ? pageFailed() : json(200, { url: page.url, purchase });
};

/** Where Stripe sends the browser back. It says nothing about whose payment, and changes nothing. */
export const doneText = (result: string | null) =>
  result === "paid"
    ? { title: "Payment received", icon: "mark" as const, lead: "You can close this tab.", next: "Go back to Aftermath to go on." }
    : result === "card"
      ? { title: "Your card is updated", icon: "mark" as const, lead: "You can close this tab.", next: "Go back to Aftermath to go on." }
      : { title: "Nothing was charged", icon: "alert" as const, lead: "You left the page before you finished. You can close this tab.", next: "Go back to Aftermath to try again." };

/* ---- What Stripe says of a subscription ---- */

/** Reads the subscription at Stripe and stores what it says. Null: not one of ours, or not paid for yet. */
export const syncPackage = async (c: Call, id: string): Promise<PackageRow | null> => {
  const { env } = c;
  const answer = await stripeCall(env, c.fetch, "GET", `/subscriptions/${encodeURIComponent(id)}?expand[]=default_payment_method`);
  if (!answer.ok) {
    if (answer.status === 404) return null;
    throw new Error("Stripe did not say what the subscription is"); // It sends the event again.
  }
  return storePackage(c, answer.body);
};

const storePackage = async (c: Call, sub: Json): Promise<PackageRow | null> => {
  const { env, nowS } = c;
  const meta = (sub.metadata ?? {}) as Json;
  if (meta.aftermath !== "cloud_package") return null;
  const id = text(sub.id);
  const item = ((sub.items as { data?: Json[] } | undefined)?.data ?? [])[0] ?? {};
  // Per item since Stripe's 2025-03-31 version, on the subscription before.
  const start = whole(item.current_period_start) ?? whole(sub.current_period_start);
  const end = whole(item.current_period_end) ?? whole(sub.current_period_end);
  const customer = ref(sub.customer);
  const status = text(sub.status);
  const kind = meta.owner_kind;
  const ownerId = text(meta.owner_id);
  const account = text(meta.account_id);
  const purchase = text(meta.purchase);
  if (id === null || start === null || end === null || customer === null || status === null || (kind !== "account" && kind !== "team") || ownerId === null || account === null || purchase === null || !isSizeName(meta.size)) {
    throw new Error("a subscription that cannot be read");
  }
  const card = sub.default_payment_method;
  const last4 = typeof card === "object" && card !== null ? text(((card as Json).card as Json | undefined)?.last4) : null;
  const cancels = sub.cancel_at_period_end === true || typeof sub.cancel_at === "number" ? 1 : 0;
  const before = await byId(env, id);
  if (before === null && status !== "active" && status !== "trialing") return null;
  // Stripe's test mode is shared with the tests: what they buy gets no real host on the test deployment.
  if (before === null && !(await mayStay(env, account))) return null;
  // An hour begun in the month that ended is that month's.
  if (before?.host_id != null) await countHours(env, before.host_id, nowS, false);
  const db = env.DB;
  if (before === null) {
    // The host of a package that ended goes to the new one. One that found another package meanwhile
    // (two people paid for it), or was removed, needs none: the money goes back.
    const hostId = text(meta.host_id);
    if (hostId !== null) {
      const old = await db.prepare("SELECT * FROM cloud_packages WHERE host_id = ?").bind(hostId).first<PackageRow>();
      if (old !== null && isActive(old, nowS)) return giveBack(c, sub, id);
      if (old !== null) {
        // It runs nothing any more, but Stripe may still be trying to charge for it.
        if (!(await endNow(c, old))) throw new Error("the package before it was not ended");
        await db.prepare("UPDATE cloud_packages SET host_id = NULL WHERE id = ?").bind(old.id).run();
      }
    }
    // Added hours stay until they are used: those of the owner's ended packages go to this one.
    const carried = (table: string, only: string) =>
      db
        .prepare(
          `UPDATE ${table} SET package_id = ?1 WHERE ${only} AND EXISTS (SELECT 1 FROM cloud_packages WHERE id = ?1 AND (?4 IS NULL OR host_id IS NOT NULL))
             AND package_id IN (SELECT id FROM cloud_packages WHERE owner_kind = ?2 AND owner_id = ?3 AND host_id IS NULL AND id != ?1 AND status IN (${ENDED_SQL}))`,
        )
        .bind(id, kind, ownerId, hostId);
    const stored = db
      .prepare(
        `INSERT OR IGNORE INTO cloud_packages (id, owner_kind, owner_id, account_id, size, priced_size, host_id, wants_host, purchase, status, period_start, period_end, customer, auto_add, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5, (SELECT id FROM cloud_hosts WHERE id = ?6 AND owner_kind = ?2 AND owner_id = ?3 AND NOT EXISTS (SELECT 1 FROM cloud_packages WHERE host_id = ?6)), ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
      )
      .bind(id, kind, ownerId, account, meta.size, hostId, text(meta.host_name), purchase, status, start, end, customer, meta.auto_add === "0" ? 0 : 1, nowS);
    await db.batch([stored, carried("cloud_charges", "status = 'paid'"), carried("cloud_hours", "bucket = 'added'")]);
    if (hostId !== null && (await byId(env, id))?.host_id == null) {
      await db.prepare("DELETE FROM cloud_packages WHERE id = ?").bind(id).run();
      return giveBack(c, sub, id);
    }
  }
  await db.batch([
    // A new month: a smaller package chosen for it begins, a refused card is asked again.
    db.prepare("DELETE FROM cloud_notices WHERE package_id = (SELECT id FROM cloud_packages WHERE id = ? AND period_start < ?)").bind(id, start),
    db
      .prepare(
        `UPDATE cloud_packages SET size = CASE WHEN period_start < ?2 THEN COALESCE(next_size, size) ELSE size END, next_size = CASE WHEN period_start < ?2 THEN NULL ELSE next_size END,
         card_refused_at = CASE WHEN ?4 = 'past_due' THEN COALESCE(card_refused_at, ?9) WHEN period_start < ?2 OR status = 'past_due' OR payment_method IS NOT ?6 THEN NULL ELSE card_refused_at END,
         period_start = ?2, period_end = ?3, status = ?4, cancels = ?5, payment_method = ?6, card_last4 = COALESCE(?7, card_last4), customer = ?8 WHERE id = ?1 AND period_start <= ?2`,
      )
      .bind(id, start, end, status, cancels, ref(card), last4, customer, nowS),
    db.prepare("UPDATE cloud_hosts SET size = (SELECT size FROM cloud_packages WHERE id = ?1) WHERE id = (SELECT host_id FROM cloud_packages WHERE id = ?1)").bind(id),
  ]);
  const now = (await byId(env, id))!;
  if (now.status === "past_due" && before?.status !== "past_due") await notify(env, now, "refused", nowS);
  // Paid for again: a sleep that was still to come because it was not is off.
  if (now.host_id !== null && isActive(now, nowS) && (before === null || !isActive(before, nowS))) await stayUp(env, id).run();
  return now;
};

/** Takes back the sleep of a host whose hours or package had ended (`sleepUnpaid`), when it is still up. */
const stayUp = (env: Env, packageId: string) =>
  env.DB.prepare("UPDATE cloud_hosts SET sleep_requested_at = NULL WHERE state = 'running' AND id = (SELECT host_id FROM cloud_packages WHERE id = ?)").bind(packageId);

/** A package paid for a host that needs none: refunded and ended, never stored. Safe to repeat. */
const giveBack = async (c: Call, sub: Json, id: string): Promise<null> => {
  const invoice = ref(sub.latest_invoice);
  if (invoice !== null) {
    const asked = await stripeCall(c.env, c.fetch, "GET", `/invoice_payments?invoice=${encodeURIComponent(invoice)}`);
    if (!asked.ok) throw new Error("Stripe did not say how the package was paid");
    const payment = ref((((asked.body.data as { payment?: Json }[] | undefined) ?? [])[0]?.payment ?? {}).payment_intent);
    if (payment !== null) {
      const back = await stripeCall(c.env, c.fetch, "POST", "/refunds", new URLSearchParams({ payment_intent: payment }), `refund-${id}`);
      if (!back.ok && (back.body.error as Json | undefined)?.code !== "charge_already_refunded") throw new Error("the package was not refunded");
    }
  }
  if (!(await deleteAtStripe(c, id))) throw new Error("the package was not ended");
  return null;
};

/* ---- Ending a subscription ---- */

const ENDED = ["canceled", "incomplete_expired"];
const ENDED_SQL = ENDED.map((s) => `'${s}'`).join(", ");
/** Stripe may still charge for it, whether or not it runs anything here (`isActive`). */
const isLive = (p: PackageRow): boolean => !ENDED.includes(p.status);

/** Whether the subscription is over at Stripe: nothing is charged for it again, an unpaid month included. */
const deleteAtStripe = async (c: Call, id: string): Promise<boolean> => {
  const path = `/subscriptions/${encodeURIComponent(id)}`;
  const answer = await stripeCall(c.env, c.fetch, "DELETE", path).catch(() => null);
  if (answer?.ok === true) return true;
  // Over already: Stripe refuses to end it twice.
  const now = await stripeCall(c.env, c.fetch, "GET", path).catch(() => null);
  return now?.status === 404 || (now?.ok === true && ENDED.includes(String(now.body.status)));
};

const endNow = async (c: Call, p: PackageRow): Promise<boolean> => {
  if (!isLive(p)) return true;
  if (!(await deleteAtStripe(c, p.id))) return false;
  if ((await syncPackage(c, p.id)) === null) await c.env.DB.prepare("UPDATE cloud_packages SET status = 'canceled' WHERE id = ?").bind(p.id).run();
  return true;
};

/** Nothing more is charged for the package: a paid month still runs to its end, an unpaid one ends now. False: Stripe did not take it. */
export const stopPaying = async (c: Call, p: PackageRow): Promise<boolean> => {
  if (p.status !== "active" && p.status !== "trialing") return endNow(c, p);
  return p.cancels === 1 || setCancel(c, p.id, true);
};

/** Makes the hosts of packages just bought. One that was cut off is made when the app asks next. */
export const makeWantedHosts = async (ctx: Ctx, owner: Owner): Promise<void> => {
  if (ctx.cloud === null) return;
  for (const p of await freePackages(ctx.env, owner, ctx.nowS)) {
    if (p.wants_host !== null) await insertHost(ctx, { owner, name: p.wants_host, region: ctx.cloud.regions[0]!, createdBy: p.account_id, size: p.size, packageId: p.id });
  }
};

/* ---- One-off charges ---- */

/** A paid charge does what it was for, once, whether Stripe's answer or its webhook says it first. */
export const chargePaid = async (env: Env, id: string, payment: string | null, paidCents: number | null): Promise<void> => {
  const row = await env.DB.prepare("SELECT * FROM cloud_charges WHERE id = ?").bind(id).first<ChargeRow>();
  if (row === null) throw new Error("a payment for a charge that is not here");
  if (row.status === "paid") return;
  const db = env.DB;
  const still = "EXISTS (SELECT 1 FROM cloud_charges WHERE id = ? AND status != 'paid')";
  await db.batch([
    ...(row.kind === "change"
      ? [
          db.prepare(`UPDATE cloud_packages SET size = ?, next_size = NULL WHERE id = ? AND ${still}`).bind(row.size, row.package_id, id),
          db.prepare("UPDATE cloud_hosts SET size = (SELECT size FROM cloud_packages WHERE id = ?1) WHERE id = (SELECT host_id FROM cloud_packages WHERE id = ?1)").bind(row.package_id),
        ]
      : []),
    ...(row.kind === "change" ? [] : [stayUp(env, row.package_id)]),
    db.prepare("DELETE FROM cloud_notices WHERE package_id = ?").bind(row.package_id),
    db.prepare(`UPDATE cloud_packages SET card_refused_at = NULL WHERE id = ? AND status != 'past_due' AND ${still}`).bind(row.package_id, id),
    db.prepare("UPDATE cloud_charges SET status = 'paid', url = NULL, payment = ?, paid_cents = ? WHERE id = ? AND status != 'paid'").bind(payment, paidCents, id),
  ]);
};

const describe = (row: Pick<ChargeRow, "kind" | "hours" | "size">): string => (row.kind === "change" ? `${productName(row.size ?? "")}, the rest of this month` : `Aftermath Cloud, ${row.hours} more hours`);

type Outcome = "paid" | "pending" | "action" | "declined";

/** Asks Stripe to charge the package's card for a stored charge. */
const ask = async (c: Call, p: PackageRow, row: ChargeRow): Promise<Outcome> => {
  const { env } = c;
  if (p.payment_method === null) return "action";
  const account = await env.DB.prepare("SELECT email FROM accounts WHERE id = ?").bind(p.account_id).first<{ email: string | null }>();
  const form = new URLSearchParams({
    amount: String(row.cents),
    currency: "usd",
    customer: p.customer,
    payment_method: p.payment_method,
    off_session: "true",
    confirm: "true",
    description: describe(row),
    "metadata[aftermath]": "cloud_charge",
    "metadata[charge]": row.id,
    ...(account?.email == null ? {} : { receipt_email: account.email }),
  });
  const answer = await stripeCall(env, c.fetch, "POST", "/payment_intents", form, row.id).catch(() => null);
  if (answer === null) return "pending"; // No answer: asked again with the same key.
  if (answer.ok) {
    if (answer.body.status === "succeeded") {
      await chargePaid(env, row.id, text(answer.body.id), whole(answer.body.amount_received) ?? row.cents);
      return "paid";
    }
    return answer.body.status === "processing" ? "pending" : "action";
  }
  if (answer.status === 402) return (answer.body.error as Json | undefined)?.code === "authentication_required" ? "action" : "declined";
  // Not about the card (Stripe busy, our key refused): asked again. A card that is gone is refused.
  return answer.status === 400 || answer.status === 404 ? "declined" : "pending";
};

/** Stores a charge; null while another one of the package is being made. */
const startCharge = async (env: Env, p: PackageRow, what: Pick<ChargeRow, "kind" | "hours" | "size" | "cents">, nowS: number): Promise<ChargeRow | null> => {
  const row: ChargeRow = { id: `charge-${randomToken(18)}`, package_id: p.id, period: periodAt(p, nowS), status: "pending", url: null, page: null, at: nowS, ...what };
  const made = await env.DB
    .prepare("INSERT OR IGNORE INTO cloud_charges (id, package_id, kind, hours, size, cents, period, status, at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)")
    .bind(row.id, row.package_id, row.kind, row.hours, row.size, row.cents, row.period, row.at)
    .run();
  return Number(made.meta?.changes ?? 0) === 1 ? row : null;
};

const endCharge = (env: Env, id: string, status: "failed" | "action", page: { id: string; url: string } | null = null) =>
  env.DB.prepare("UPDATE cloud_charges SET status = ?, url = ?, page = ? WHERE id = ? AND status = 'pending'").bind(status, page?.url ?? null, page?.id ?? null, id).run();

/**
 * One payment page at a time: the same thing asked for again gets the page it has, anything else
 * closes it first, so nothing is ever paid twice. `busy`: it can't be closed, since it was just paid.
 */
const openCharge = async (ctx: Ctx, p: PackageRow, what: Pick<ChargeRow, "kind" | "hours" | "size" | "cents">): Promise<"same" | "none" | "busy"> => {
  const { results } = await ctx.env.DB
    .prepare("SELECT * FROM cloud_charges WHERE package_id = ? AND status = 'action' AND at > ? ORDER BY at DESC, rowid DESC")
    .bind(p.id, ctx.nowS - PAGE_OPEN_S)
    .all<ChargeRow>();
  for (const [i, row] of results.entries()) {
    if (row.page === null) continue;
    // Its last minutes are too short to pay in.
    if (i === 0 && row.kind === what.kind && row.hours === what.hours && row.size === what.size && row.cents === what.cents && row.at > ctx.nowS - PAGE_OPEN_S + 3600) return "same";
    const closed = await stripeCall(ctx.env, ctx.fetch, "POST", `/checkout/sessions/${encodeURIComponent(row.page)}/expire`).catch(() => null);
    if (closed?.ok !== true) return "busy";
    await ctx.env.DB.prepare("UPDATE cloud_charges SET status = 'failed', url = NULL WHERE id = ? AND status = 'action'").bind(row.id).run();
  }
  return "none";
};

/** A person asked for it, in the app: what the card alone cannot pay is finished on a payment page. */
const chargeNow = async (ctx: Ctx, p: PackageRow, what: Pick<ChargeRow, "kind" | "hours" | "size" | "cents">): Promise<Response> => {
  const paying = () => json(409, { error: "paying", error_description: "Another payment is still being made. Try again in a minute." });
  const open = await openCharge(ctx, p, what);
  if (open === "busy") return paying();
  if (open === "same") return json(200, { outcome: "action", package: await packageView(ctx.env, p, ctx.nowS) });
  const row = await startCharge(ctx.env, p, what, ctx.nowS);
  if (row === null) return paying();
  const outcome = chargesCard(ctx.env) ? await ask(ctx, p, row) : "action";
  const answer = async (extra: Json = {}) => json(200, { outcome, package: await packageView(ctx.env, (await byId(ctx.env, p.id))!, ctx.nowS), ...extra });
  if (outcome === "declined") {
    await endCharge(ctx.env, row.id, "failed");
    await ctx.env.DB.prepare("UPDATE cloud_packages SET card_refused_at = ? WHERE id = ?").bind(ctx.nowS, p.id).run();
  }
  if (outcome === "action") {
    const page = await openPage(ctx, {
      mode: "payment",
      customer: p.customer,
      expires_at: String(ctx.nowS + PAGE_OPEN_S),
      "line_items[0][quantity]": "1",
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][unit_amount]": String(row.cents),
      "line_items[0][price_data][product_data][name]": describe(row),
      "metadata[aftermath]": "cloud_charge",
      "metadata[charge]": row.id,
      ...taxOf(ctx.env),
    });
    if (page === null) {
      await endCharge(ctx.env, row.id, "failed");
      return pageFailed();
    }
    await endCharge(ctx.env, row.id, "action", page);
  }
  if (outcome === "paid") ctx.defer(() => syncPrice(ctx, p.id));
  return answer();
};

/* ---- Changing a package ---- */

/** The package a request names, when the caller may pay for its owner; else a response. */
const paidBy = async (ctx: Ctx): Promise<{ p: PackageRow; body: Record<string, unknown> } | Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  if (!packagesOn(ctx.env)) return notOn();
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  const p = typeof body.packageId === "string" ? await byId(ctx.env, body.packageId) : null;
  const permissions = p === null ? null : await permissionsIn(ctx.env.DB, who.sub, { kind: p.owner_kind, id: p.owner_id });
  if (p === null || permissions === null) return json(404, { error: "not_found" });
  if (!allows(permissions, "billing")) return forbidden("paying for the team needs the billing permission");
  return { p, body };
};

const shown = async (ctx: Ctx, id: string) => json(200, { package: await packageView(ctx.env, (await byId(ctx.env, id))!, ctx.nowS) });
const ended = () => json(409, { error: "package_ended", error_description: "This package has ended. Pick a new one." });

/** `POST /cloud/billing/hours` `{ packageId, hours }`: adds hours, charged to the package's card. */
export const addHours = async (ctx: Ctx): Promise<Response> => {
  const auth = await paidBy(ctx);
  if (auth instanceof Response) return auth;
  const { p, body } = auth;
  if (!isActive(p, ctx.nowS)) return ended();
  const add = (await packageView(ctx.env, p, ctx.nowS)).adds.find((a) => a.hours === body.hours);
  if (add === undefined) return badRequest("hours is not one of the amounts offered now");
  return chargeNow(ctx, p, { kind: "hours", hours: add.hours, size: null, cents: add.cents });
};

/** `POST /cloud/billing/change` `{ packageId, size }`: larger now, for the difference; smaller from the next month. */
export const change = async (ctx: Ctx): Promise<Response> => {
  const auth = await paidBy(ctx);
  if (auth instanceof Response) return auth;
  const { p, body } = auth;
  const { env } = ctx;
  if (!isActive(p, ctx.nowS)) return ended();
  const { size } = body;
  if (!isSizeName(size) || termsFrom(env)[size] === undefined) return badRequest(`size is one of: ${Object.keys(termsFrom(env)).join(", ")}`);
  if (isLarger(env, size, p.size)) return chargeNow(ctx, p, { kind: "change", hours: 0, size, cents: termsOf(env, size).monthCents - termsOf(env, p.size).monthCents });
  await env.DB.prepare("UPDATE cloud_packages SET next_size = ? WHERE id = ?").bind(size === p.size ? null : size, p.id).run();
  await syncPrice(ctx, p.id).catch(() => undefined); // The cron tells Stripe otherwise, long before the month ends.
  return shown(ctx, p.id);
};

/** `POST /cloud/billing/cancel` `{ packageId, cancel }`: ends it with its month (now, when that one is not paid), or goes on after all. */
export const cancel = async (ctx: Ctx): Promise<Response> => {
  const auth = await paidBy(ctx);
  if (auth instanceof Response) return auth;
  const { p, body } = auth;
  if (typeof body.cancel !== "boolean") return badRequest("cancel is true or false");
  // One that runs nothing any more can still be charged for: it can always be stopped.
  if (!isLive(p) || (!body.cancel && !isActive(p, ctx.nowS))) return ended();
  if (!(await (body.cancel ? stopPaying(ctx, p) : setCancel(ctx, p.id, false)))) return json(502, { error: "not_changed", error_description: "That did not go through. Nothing changed. Try again in a minute." });
  return shown(ctx, p.id);
};

/** Whether Stripe took it. */
export const setCancel = async (c: Call, id: string, on: boolean): Promise<boolean> => {
  const answer = await stripeCall(c.env, c.fetch, "POST", `/subscriptions/${encodeURIComponent(id)}`, new URLSearchParams({ cancel_at_period_end: String(on) })).catch(() => null);
  if (answer?.ok !== true) return false;
  await syncPackage(c, id);
  return true;
};

/** `PUT /cloud/billing/auto` `{ packageId, on }`: adds hours by itself when they run out, or not. */
export const setAuto = async (ctx: Ctx): Promise<Response> => {
  const auth = await paidBy(ctx);
  if (auth instanceof Response) return auth;
  if (typeof auth.body.on !== "boolean" || !chargesCard(ctx.env)) return badRequest("on is true or false, where it is offered");
  await ctx.env.DB.prepare("UPDATE cloud_packages SET auto_add = ? WHERE id = ?").bind(auth.body.on ? 1 : 0, auth.p.id).run();
  return shown(ctx, auth.p.id);
};

/** `POST /cloud/billing/card` `{ packageId }`: a page to give another card; answers its `url`. */
export const newCard = async (ctx: Ctx): Promise<Response> => {
  const auth = await paidBy(ctx);
  if (auth instanceof Response) return auth;
  const page = await openPage(ctx, { mode: "setup", currency: "usd", customer: auth.p.customer, "metadata[aftermath]": "cloud_card", "metadata[package]": auth.p.id });
  return page === null ? pageFailed() : json(200, { url: page.url });
};

/** The card given on that page pays for the package from now on, and at once for a month still owed. */
export const cardGiven = async (c: Call, packageId: string, setupIntent: string): Promise<void> => {
  const intent = await stripeCall(c.env, c.fetch, "GET", `/setup_intents/${encodeURIComponent(setupIntent)}`);
  const card = ref(intent.body.payment_method);
  if (!intent.ok || card === null) throw new Error("Stripe did not say which card was given");
  const set = await stripeCall(c.env, c.fetch, "POST", `/subscriptions/${encodeURIComponent(packageId)}`, new URLSearchParams({ default_payment_method: card }));
  if (!set.ok) throw new Error("the card was not set");
  const invoice = ref(set.body.latest_invoice);
  // Refused again: Stripe's own retries go on.
  if (set.body.status === "past_due" && invoice !== null) await stripeCall(c.env, c.fetch, "POST", `/invoices/${encodeURIComponent(invoice)}/pay`, new URLSearchParams({ payment_method: card }));
  await syncPackage(c, packageId);
};

/** Tells Stripe the price of the package's next month, when it is another one than it knows. */
const syncPrice = async (c: Call, id: string): Promise<void> => {
  const p = await byId(c.env, id);
  if (p === null) return;
  const wanted = p.next_size ?? p.size;
  if (wanted === p.priced_size || !isSizeName(wanted)) return;
  const sub = await stripeCall(c.env, c.fetch, "GET", `/subscriptions/${encodeURIComponent(id)}`);
  const item = ((sub.body.items as { data?: Json[] } | undefined)?.data ?? [])[0];
  if (!sub.ok || item === undefined) throw new Error("Stripe did not say what the subscription is");
  // An inline price needs a product that exists: one per size, made once.
  const product = `aftermath_cloud_${wanted}`;
  const made = await stripeCall(c.env, c.fetch, "POST", "/products", new URLSearchParams({ id: product, name: productName(wanted), ...(c.env.STRIPE_TAX_CODE?.trim() ? { tax_code: c.env.STRIPE_TAX_CODE.trim() } : {}) }));
  if (!made.ok && (made.body.error as Json | undefined)?.code !== "resource_already_exists") throw new Error("the product was not made");
  const answer = await stripeCall(
    c.env,
    c.fetch,
    "POST",
    `/subscriptions/${encodeURIComponent(id)}`,
    new URLSearchParams({
      "items[0][id]": text(item.id) ?? "",
      "items[0][price_data][currency]": "usd",
      "items[0][price_data][product]": product,
      "items[0][price_data][unit_amount]": String(termsOf(c.env, wanted).monthCents),
      "items[0][price_data][recurring][interval]": "month",
      ...((c.env.STRIPE_TAX?.trim() ?? "") === "" ? {} : { "items[0][price_data][tax_behavior]": "exclusive" }),
      // The difference for this month was charged on its own.
      proration_behavior: "none",
    }),
  );
  if (!answer.ok) throw new Error("the new price was not set");
  await c.env.DB.prepare("UPDATE cloud_packages SET priced_size = ? WHERE id = ?").bind(wanted, id).run();
};

/* ---- The cron ---- */

/** Hours added by themselves, payments without an answer, and what an event that never came would have said. */
export const tendPackages = async (c: Call): Promise<void> => {
  const { env, nowS } = c;
  if (!packagesOn(env)) return;
  const { results } = await env.DB.prepare("SELECT * FROM cloud_packages WHERE status NOT IN ('canceled', 'unpaid', 'incomplete_expired') OR period_end > ?").bind(nowS).all<PackageRow>();
  for (const stored of results) {
    try {
      let p = stored;
      if (nowS > p.period_end + 600 && p.status !== "canceled") p = (await syncPackage(c, p.id)) ?? p;
      const open = await env.DB.prepare("SELECT * FROM cloud_charges WHERE package_id = ? AND status = 'pending'").bind(p.id).first<ChargeRow>();
      if (open !== null) {
        if (open.at <= nowS - CHARGE_KEPT_S) await endCharge(env, open.id, "failed");
        else if (open.at <= nowS - CHARGE_RUNS_S) await settleByItself(c, p, open);
        continue;
      }
      await tendHours(c, p);
      if (p.priced_size !== (p.next_size ?? p.size)) await syncPrice(c, p.id);
    } catch (error) {
      console.error(`cloud: package ${stored.id} was not tended`, error);
    }
  }
};

/** Nobody is there to confirm it: a card that asks for more than itself counts as refused, with an email. */
const settleByItself = async (c: Call, p: PackageRow, row: ChargeRow): Promise<void> => {
  const outcome = await ask(c, p, row);
  if (outcome !== "declined" && outcome !== "action") return;
  await endCharge(c.env, row.id, "failed");
  await c.env.DB.prepare("UPDATE cloud_packages SET card_refused_at = ? WHERE id = ?").bind(c.nowS, p.id).run();
  await notify(c.env, p, "refused", c.nowS);
};

const tendHours = async (c: Call, p: PackageRow): Promise<void> => {
  const { env, nowS } = c;
  if (!isActive(p, nowS) || p.host_id === null) return;
  const up = await env.DB.prepare("SELECT up_since FROM cloud_hosts WHERE id = ? AND state IN ('running', 'waking')").bind(p.host_id).first<{ up_since: number | null }>();
  if (up === null) return;
  const h = await hoursLeft(env, p, nowS);
  // The month is over before these are used up, counted from the end of the hour it is in.
  const hourLeft = up.up_since === null ? 0 : 3600 - ((nowS - up.up_since) % 3600);
  if (h.free || nowS + hourLeft + h.left * 3600 >= p.period_end) return;
  const terms = termsOf(env, p.size);
  const byItself =
    p.auto_add === 1 && chargesCard(env) && p.card_refused_at === null && terms.addCents > 0 && allows(await permissionsIn(env.DB, p.account_id, { kind: p.owner_kind, id: p.owner_id }), "billing");
  if (!byItself) {
    if (h.left > 0 && h.left < LOW_HOURS) await notify(env, p, "low", nowS);
    return;
  }
  if (h.left > AUTO_AT_HOURS) return;
  const row = await startCharge(env, p, { kind: "auto", hours: terms.addHours, size: null, cents: terms.addCents }, nowS);
  if (row !== null) await settleByItself(c, p, row);
};
