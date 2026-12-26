import type { Ctx } from "../context.js";
import type { Env } from "../env.js";
import { json, page } from "../http.js";
import { bearer, unauthorized } from "../oidc.js";
import { allows, badRequest, forbidden, ownerFor, permissionsIn, readBody, type Owner } from "./access.js";
import { autoOffered, autoView, creditAuto, validMonthCents } from "./auto-topup.js";
import { balanceOf } from "./balance.js";
import { balanceOn, pricesFrom } from "./hours.js";

/*
 * Paying into the balance, through Stripe Checkout: the app asks for a payment page and opens it in
 * the browser; Stripe's signed webhook is the only thing that ever adds money (the page someone
 * lands on afterwards adds nothing). No card, address or name reaches this Worker's database.
 */

const API = "https://api.stripe.com/v1";
/** The first version with Managed Payments; what the Worker reads of an event is older and stable. */
const API_VERSION = "2026-04-22.dahlia";

export const TOPUP_MIN_CENTS = 2_000;
export const TOPUP_MAX_CENTS = 50_000;
/** What the app offers at once. */
export const TOPUP_CHOICES = [2_000, 5_000, 10_000];
const ENTRIES = 50;
const SIGNATURE_AGE_S = 300;

export const BILLING_DONE_PATH = "/cloud/billing/done";

/** One call to Stripe. It throws only when Stripe did not answer at all. */
export const stripeCall = async (env: Env, fetchFn: typeof fetch, method: "GET" | "POST", path: string, form?: URLSearchParams, idempotencyKey?: string): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> => {
  const response = await fetchFn(`${API}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${env.STRIPE_SECRET_KEY!.trim()}`,
      "stripe-version": API_VERSION,
      "content-type": "application/x-www-form-urlencoded",
      ...(idempotencyKey === undefined ? {} : { "idempotency-key": idempotencyKey }),
    },
    ...(form === undefined ? {} : { body: form.toString() }),
  });
  return { ok: response.ok, status: response.status, body: ((await response.json().catch(() => null)) ?? {}) as Record<string, unknown> };
};

/** `GET /cloud/billing?teamId=`: the balance, what was paid in, and what can be. */
export const billing = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const owner = ownerFor(who.sub, ctx.url.searchParams.get("teamId"));
  if (owner === null) return badRequest("teamId is malformed");
  const permissions = await permissionsIn(ctx.env.DB, who.sub, owner);
  if (!allows(permissions, "view")) return forbidden();
  const { sizes, diskDayCents } = pricesFrom(ctx.env);
  const { results } = await ctx.env.DB
    .prepare("SELECT kind, cents, at FROM cloud_credits WHERE owner_kind = ? AND owner_id = ? ORDER BY at DESC, rowid DESC LIMIT ?")
    .bind(owner.kind, owner.id, ENTRIES)
    .all<{ kind: string; cents: number; at: number }>();
  const team = owner.kind === "team" ? await ctx.env.DB.prepare("SELECT name FROM teams WHERE id = ?").bind(owner.id).first<{ name: string }>() : null;
  return json(200, {
    owner,
    teamName: team?.name ?? null,
    /** False: this deployment takes no payments and holds no host back. */
    on: balanceOn(ctx.env),
    canPay: allows(permissions, "billing"),
    balanceCents: await balanceOf(ctx.env.DB, owner),
    prices: sizes,
    diskDayCents,
    topUp: { minCents: TOPUP_MIN_CENTS, maxCents: TOPUP_MAX_CENTS, choices: TOPUP_CHOICES },
    auto: await autoView(ctx.env, owner),
    entries: results,
  });
};

/** `POST /cloud/billing/checkout` `{ teamId?, cents, autoMonthCents? }`: a Stripe payment page to open; answers its `url`. With `autoMonthCents` that payment also saves the card and turns automatic top-up on. */
export const checkout = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const { env } = ctx;
  if (!balanceOn(env)) return json(503, { error: "billing_not_set_up", error_description: "Payments are not set up on this server." });
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  const owner = ownerFor(who.sub, body.teamId);
  if (owner === null) return badRequest("teamId is malformed");
  if (!allows(await permissionsIn(env.DB, who.sub, owner), "billing")) return forbidden("paying for the team needs the billing permission");
  const cents = body.cents;
  if (typeof cents !== "number" || !Number.isInteger(cents) || cents < TOPUP_MIN_CENTS || cents > TOPUP_MAX_CENTS) {
    return badRequest(`cents is a whole number from ${TOPUP_MIN_CENTS} to ${TOPUP_MAX_CENTS}`);
  }
  const auto = body.autoMonthCents;
  if (auto !== undefined && (!autoOffered(env) || !validMonthCents(auto))) return badRequest("autoMonthCents is not offered here, or out of range");
  const account = await env.DB.prepare("SELECT email FROM accounts WHERE id = ?").bind(who.sub).first<{ email: string | null }>();
  const form = new URLSearchParams({
    mode: "payment",
    success_url: `${ctx.issuer}${BILLING_DONE_PATH}?result=paid`,
    cancel_url: `${ctx.issuer}${BILLING_DONE_PATH}?result=cancelled`,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(cents),
    "line_items[0][price_data][product_data][name]": "Aftermath cloud balance",
    "metadata[aftermath]": "cloud_balance",
    "metadata[owner_kind]": owner.kind,
    "metadata[owner_id]": owner.id,
    "metadata[account_id]": who.sub,
  });
  if (account?.email != null) form.set("customer_email", account.email);
  if (auto !== undefined) {
    form.set("metadata[auto_month_cents]", String(auto));
    form.set("customer_creation", "always");
    form.set("payment_intent_data[setup_future_usage]", "off_session");
    form.set("payment_method_types[0]", "card");
  }
  // Tax comes on top of what is added to the balance.
  const tax = env.STRIPE_TAX?.trim() ?? "";
  if (tax !== "") form.set("line_items[0][price_data][tax_behavior]", "exclusive");
  if (tax === "automatic") form.set("automatic_tax[enabled]", "true");
  if (tax === "managed") form.set("managed_payments[enabled]", "true");
  if (env.STRIPE_TAX_CODE?.trim()) form.set("line_items[0][price_data][product_data][tax_code]", env.STRIPE_TAX_CODE.trim());

  const answer = await stripeCall(env, ctx.fetch, "POST", "/checkout/sessions", form).catch(() => null);
  const url = answer?.ok === true ? answer.body.url : undefined;
  if (typeof url !== "string" || !url.startsWith("https://")) return json(502, { error: "payment_page_failed", error_description: "The payment page could not be opened. Try again in a minute." });
  return json(200, { url });
};

/** Where Stripe sends the browser back. It says nothing about whose payment, and adds nothing. */
export const billingDonePage = (ctx: Ctx): Response =>
  ctx.url.searchParams.get("result") === "paid"
    ? page(200, { title: "Payment received", icon: "mark", lead: "Your cloud balance is updated within a minute. You can close this tab.", next: "Go back to Aftermath to use your cloud machine." })
    : page(200, { title: "Nothing was charged", icon: "alert", lead: "You left the payment page before paying. You can close this tab.", next: "Go back to Aftermath to try again." });

/* ---- The webhook ---- */

const encoder = new TextEncoder();

/** Checks `Stripe-Signature` (`t=…,v1=…`; several `v1` while a secret is rolled) over the raw body. */
export const signedByStripe = async (header: string | null, body: string, secret: string, nowS: number): Promise<boolean> => {
  const parts = (header ?? "").split(",").map((p) => p.trim().split("=") as [string, string | undefined]);
  const t = parts.find(([k]) => k === "t")?.[1] ?? "";
  if (!/^\d{1,12}$/.test(t) || Math.abs(nowS - Number(t)) > SIGNATURE_AGE_S) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  for (const [k, v] of parts) {
    if (k !== "v1" || v === undefined || !/^[0-9a-f]{64}$/.test(v)) continue;
    const signature = Uint8Array.from(v.match(/../g)!, (h) => Number.parseInt(h, 16));
    if (await crypto.subtle.verify("HMAC", key, signature, encoder.encode(`${t}.${body}`))) return true;
  }
  return false;
};

type Json = Record<string, unknown>;
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const whole = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

/**
 * What refunds and disputes take back of a payment, from what Stripe said of each: the same share of the
 * balance it bought, together never more than all of it. One statement, so two webhooks at once agree;
 * nothing while the payment itself is not here (it may still come, or it was never ours).
 */
export const settle = (env: Env, payment: string, nowS: number) =>
  (["refund", "dispute"] as const).map((kind) =>
    env.DB
      .prepare(
        `WITH t AS (SELECT * FROM cloud_credits WHERE id = 'stripe:' || ?1),
           b AS (SELECT COALESCE(SUM(CASE kind WHEN 'refund' THEN cents END), 0) AS refunded, COALESCE(SUM(cents), 0) AS back FROM cloud_takebacks WHERE payment = ?1),
           c AS (SELECT t.*, MIN(t.cents, CAST(ROUND(1.0 * t.cents * b.refunded / MAX(1, t.paid_cents)) AS INTEGER)) AS refund, MIN(t.cents, CAST(ROUND(1.0 * t.cents * b.back / MAX(1, t.paid_cents)) AS INTEGER)) AS both FROM t, b)
         INSERT INTO cloud_credits (id, owner_kind, owner_id, kind, cents, paid_cents, account_id, at)
         SELECT ?2 || ':' || ?1, owner_kind, owner_id, ?2, CASE ?2 WHEN 'refund' THEN 0 - refund ELSE refund - both END, NULL, NULL, ?3 FROM c
         WHERE EXISTS (SELECT 1 FROM cloud_takebacks WHERE payment = ?1 AND kind = ?2)
         ON CONFLICT (id) DO UPDATE SET cents = excluded.cents`,
      )
      .bind(payment, kind, nowS),
  );

/** A paid checkout of ours becomes balance, once; the first one of an account also brings the welcome credit. */
const paid = async (env: Env, fetchFn: typeof fetch, session: Json, nowS: number): Promise<void> => {
  const meta = (session.metadata ?? {}) as Json;
  if (meta.aftermath !== "cloud_balance" || session.payment_status !== "paid") return;
  const payment = text(session.payment_intent);
  const kind = meta.owner_kind === "team" ? "team" : meta.owner_kind === "account" ? "account" : null;
  const ownerId = text(meta.owner_id);
  const cents = whole(session.amount_subtotal);
  if (payment === null || kind === null || ownerId === null || cents === null || session.currency !== "usd") throw new Error("a paid checkout that cannot be read");
  const account = text(meta.account_id);
  const statements = [];
  const monthCents = Number(meta.auto_month_cents);
  const customer = text(session.customer);
  if (validMonthCents(monthCents) && customer !== null && account !== null && autoOffered(env)) {
    const intent = await stripeCall(env, fetchFn, "GET", `/payment_intents/${payment}`);
    if (intent.status >= 500 || intent.status === 429) throw new Error("Stripe did not say which card paid"); // It sends the event again.
    const card = text(intent.body.payment_method);
    // Only with the payment itself: the event sent again later does not turn on what was turned off since.
    if (intent.ok && card !== null) {
      statements.push(
        env.DB
          .prepare(
            `INSERT OR REPLACE INTO cloud_auto_topups (owner_kind, owner_id, account_id, customer, payment_method, month_cents)
             SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM cloud_credits WHERE id = ?)`,
          )
          .bind(kind, ownerId, account, customer, card, monthCents, `stripe:${payment}`),
      );
    }
  }
  statements.push(
    env.DB
      .prepare("INSERT OR IGNORE INTO cloud_credits (id, owner_kind, owner_id, kind, cents, paid_cents, account_id, at) VALUES (?, ?, ?, 'topup', ?, ?, ?, ?)")
      .bind(`stripe:${payment}`, kind, ownerId, cents, whole(session.amount_total) ?? cents, account, nowS),
    env.DB.prepare("DELETE FROM cloud_balance_notices WHERE owner_kind = ? AND owner_id = ?").bind(kind, ownerId),
  );
  const welcome = Number(env.CLOUD_WELCOME_CENTS ?? 0);
  if (account !== null && Number.isInteger(welcome) && welcome > 0) {
    // Only with the account's first payment ever: a webhook repeated later finds the payment there already.
    statements.push(
      env.DB
        .prepare(
          `INSERT OR IGNORE INTO cloud_credits (id, owner_kind, owner_id, kind, cents, paid_cents, account_id, at)
           SELECT ?, ?, ?, 'welcome', ?, NULL, ?, ? WHERE NOT EXISTS (SELECT 1 FROM cloud_credits WHERE account_id = ? AND kind = 'topup' AND id != ?)`,
        )
        .bind(`welcome:${account}`, kind, ownerId, welcome, account, nowS, account, `stripe:${payment}`),
    );
  }
  // A refund or dispute that came before it counts now.
  await env.DB.batch([...statements, ...settle(env, payment, nowS)]);
};

/**
 * `POST /stripe/webhook`: signed by Stripe or refused. Every event may come twice or out of order:
 * a payment is added once, a refund only grows (Stripe says the total refunded), a dispute takes the
 * money back while it is open or lost and gives it back when won.
 */
export const stripeWebhook = async (ctx: Ctx): Promise<Response> => {
  const { env } = ctx;
  const secret = env.STRIPE_WEBHOOK_SECRET?.trim() ?? "";
  if (secret === "") return json(503, { error: "billing_not_set_up" });
  const raw = await ctx.request.text();
  if (!(await signedByStripe(ctx.request.headers.get("stripe-signature"), raw, secret, ctx.nowS))) return json(400, { error: "bad_signature" });
  const event = JSON.parse(raw) as { type?: string; data?: { object?: Json } };
  const object = event.data?.object ?? {};
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      await paid(env, ctx.fetch, object, ctx.nowS);
      break;
    case "payment_intent.succeeded":
      await creditAuto(env, object, ctx.nowS);
      break;
    case "charge.refunded": {
      const payment = text(object.payment_intent);
      const cents = whole(object.amount_refunded);
      if (payment === null || cents === null) break;
      await env.DB.batch([
        env.DB
          .prepare("INSERT INTO cloud_takebacks (id, payment, kind, cents) VALUES (?, ?, 'refund', ?) ON CONFLICT (id) DO UPDATE SET cents = MAX(cents, excluded.cents)")
          .bind(`refund:${payment}`, payment, cents),
        ...settle(env, payment, ctx.nowS),
      ]);
      break;
    }
    case "charge.dispute.created":
    case "charge.dispute.closed": {
      const payment = text(object.payment_intent);
      const id = text(object.id);
      const cents = whole(object.amount);
      if (payment === null || id === null || cents === null) break;
      const back = object.status === "won" || object.status === "warning_closed" ? 0 : cents;
      // A `created` delivered after `closed` was still sent as it was then: only `closed` changes what is known.
      const known = event.type === "charge.dispute.closed" ? "DO UPDATE SET cents = excluded.cents" : "DO NOTHING";
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO cloud_takebacks (id, payment, kind, cents) VALUES (?, ?, 'dispute', ?) ON CONFLICT (id) ${known}`).bind(`dispute:${id}`, payment, back),
        ...settle(env, payment, ctx.nowS),
      ]);
      break;
    }
    default:
  }
  return json(200, { received: true });
};
