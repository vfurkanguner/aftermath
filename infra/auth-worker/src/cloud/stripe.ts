import type { Ctx } from "../context.js";
import type { Env } from "../env.js";
import { json, page } from "../http.js";
import { cardGiven, chargePaid, doneText, makeWantedHosts, syncPackage } from "./payments.js";

/*
 * Stripe itself: one call to it, and its signed webhook, the only thing that ever says something was
 * paid (the page someone lands on afterwards changes nothing). What it means is in `payments.ts`.
 */

const API = "https://api.stripe.com/v1";
/** The first version with Managed Payments; what the Worker reads of an event is older and stable. */
const API_VERSION = "2026-04-22.dahlia";
const SIGNATURE_AGE_S = 300;

/** One call to Stripe. It throws only when Stripe did not answer at all. */
export const stripeCall = async (env: Env, fetchFn: typeof fetch, method: "GET" | "POST" | "DELETE", path: string, form?: URLSearchParams, idempotencyKey?: string): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> => {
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

/** `GET /cloud/billing/done?result=`: where a payment page sends the browser. */
export const billingDonePage = (ctx: Ctx): Response => page(200, doneText(ctx.url.searchParams.get("result")));

/** The subscription a payment was for, when it was one of ours; null: a one-off payment, or someone else's. */
const packageOfPayment = async (env: Env, fetchFn: typeof fetch, payment: string): Promise<string | null> => {
  const asked = await stripeCall(env, fetchFn, "GET", `/invoice_payments?payment[type]=payment_intent&payment[payment_intent]=${encodeURIComponent(payment)}&expand[]=data.invoice`);
  if (!asked.ok) throw new Error("Stripe did not say what the payment was for");
  const invoice = ((asked.body.data as { invoice?: Json }[] | undefined) ?? [])[0]?.invoice;
  return subscriptionOf(invoice ?? {});
};

/** An invoice's subscription: under `parent` since Stripe's 2025-03-31 version, on the invoice before. */
const subscriptionOf = (invoice: Json): string | null =>
  text(((invoice.parent as Json | undefined)?.subscription_details as Json | undefined)?.subscription) ?? text(invoice.subscription);

/**
 * `POST /stripe/webhook`: signed by Stripe or refused. Every event may come twice or out of order: a
 * package is read again at Stripe each time, a charge counts once, a refund only grows (Stripe says
 * the total refunded), a dispute takes back what was paid while it is open or lost.
 */
export const stripeWebhook = async (ctx: Ctx): Promise<Response> => {
  const { env } = ctx;
  const secret = env.STRIPE_WEBHOOK_SECRET?.trim() ?? "";
  if (secret === "") return json(503, { error: "billing_not_set_up" });
  const raw = await ctx.request.text();
  if (!(await signedByStripe(ctx.request.headers.get("stripe-signature"), raw, secret, ctx.nowS))) return json(400, { error: "bad_signature" });
  const event = JSON.parse(raw) as { type?: string; data?: { object?: Json } };
  const object = event.data?.object ?? {};
  const meta = (object.metadata ?? {}) as Json;
  const sync = async (id: string | null) => {
    const p = id === null ? null : await syncPackage(ctx, id);
    if (p !== null) await makeWantedHosts(ctx, { kind: p.owner_kind, id: p.owner_id });
  };
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      if (meta.aftermath === "cloud_package") await sync(text(object.subscription));
      else if (meta.aftermath === "cloud_card" && text(meta.package) !== null && text(object.setup_intent) !== null) await cardGiven(ctx, String(meta.package), String(object.setup_intent));
      else if (meta.aftermath === "cloud_charge" && object.payment_status === "paid") await chargePaid(env, String(meta.charge), text(object.payment_intent), whole(object.amount_total));
      break;
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      if (meta.aftermath === "cloud_package") await sync(text(object.id));
      break;
    case "invoice.paid":
    case "invoice.payment_failed":
      await sync(subscriptionOf(object));
      break;
    case "payment_intent.succeeded":
      if (meta.aftermath === "cloud_charge") await chargePaid(env, String(meta.charge), text(object.id), whole(object.amount_received));
      break;
    case "charge.refunded": {
      const payment = text(object.payment_intent);
      const cents = whole(object.amount_refunded);
      if (payment === null || cents === null) break;
      await env.DB
        .prepare("INSERT INTO cloud_takebacks (id, payment, kind, cents) VALUES (?, ?, 'refund', ?) ON CONFLICT (id) DO UPDATE SET cents = MAX(cents, excluded.cents)")
        .bind(`refund:${payment}`, payment, cents)
        .run();
      break;
    }
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed": {
      const id = text(object.id);
      if (id === null) break;
      // Read again, since events come out of order: it may be over, or a bank's question that became a dispute.
      const asked = await stripeCall(env, ctx.fetch, "GET", `/disputes/${encodeURIComponent(id)}`);
      if (!asked.ok) throw new Error("Stripe did not say what the dispute is");
      const payment = text(asked.body.payment_intent);
      const cents = whole(asked.body.amount);
      if (payment === null || cents === null) break;
      // `warning_…`: the bank only asks, no money was taken.
      const back = asked.body.status === "won" || String(asked.body.status).startsWith("warning_") ? 0 : cents;
      await env.DB
        .prepare("INSERT INTO cloud_takebacks (id, payment, kind, cents) VALUES (?, ?, 'dispute', ?) ON CONFLICT (id) DO UPDATE SET cents = excluded.cents")
        .bind(`dispute:${id}`, payment, back)
        .run();
      // One about a month itself holds the package back until it is won.
      const subscription = await packageOfPayment(env, ctx.fetch, payment);
      if (subscription !== null) {
        await env.DB.prepare("UPDATE cloud_packages SET disputed = (SELECT cents > 0 FROM cloud_takebacks WHERE id = ?) WHERE id = ?").bind(`dispute:${id}`, subscription).run();
      }
      break;
    }
    default:
  }
  return json(200, { received: true });
};
