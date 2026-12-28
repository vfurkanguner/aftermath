import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { cloudTick } from "../src/cloud/hosts.js";
import { fakeCloud } from "./fake-cloud.js";
import { claims, setup } from "./harness.js";

/*
 * The packages against Stripe itself, in test mode: what `fake-stripe.ts` only assumes. It runs with a
 * test key in `.dev.vars` (`sh infra/auth-worker/scripts/set-stripe-test-key.sh`) and
 * `STRIPE_LIVE_TEST=1`; otherwise it is skipped. A live key is refused. Hosts are the fake provider's.
 * Not covered: the payment page itself, which a person fills in.
 */

const VARS = new URL("../.dev.vars", import.meta.url);
const KEY = (existsSync(VARS) ? /^STRIPE_SECRET_KEY=(\S+)$/m.exec(readFileSync(VARS, "utf8"))?.[1] : undefined) ?? "";
const ON = process.env.STRIPE_LIVE_TEST === "1";
if (ON && !/^(sk|rk)_test_/.test(KEY)) throw new Error("STRIPE_LIVE_TEST needs a Stripe test key: run scripts/set-stripe-test-key.sh");

const SECRET = "whsec_local";
const DAY = 86_400;
type Json = Record<string, any>;

const world = async () => {
  const w = await setup({ CLOUD_IMAGE: "registry.example.test/host:1", CLOUD_PACKAGES: "standard=2000:150:4:50:500:5500,large=3500:150:8:50:1000:10500", STRIPE_SECRET_KEY: KEY, STRIPE_WEBHOOK_SECRET: SECRET });
  w.advance(Math.floor(Date.now() / 1000) - w.nowS());
  const fake = fakeCloud({ billedUnitS: 3600 });
  w.cloud.provider = fake.provider;
  const real = (url: string, init: RequestInit) => fetch(url, init);
  w.fakes.stripe = real;
  const stripe = async (method: "GET" | "POST" | "DELETE", path: string, form?: Record<string, string>): Promise<Json> => {
    const res = await fetch(`https://api.stripe.com/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${KEY}`, "stripe-version": "2026-04-22.dahlia", "content-type": "application/x-www-form-urlencoded" },
      ...(form === undefined ? {} : { body: new URLSearchParams(form).toString() }),
    });
    const body = (await res.json()) as Json;
    if (!res.ok) throw new Error(`${method} ${path}: ${body.error?.message}`);
    return body;
  };
  const token = async () => (await w.tokensFor({ sub: "g-ada", email: "ada@example.com", email_verified: true })).access_token;
  const id = claims(await token()).sub as string;
  const api = async (path: string, method = "GET", body?: unknown): Promise<{ status: number; body: Json }> => {
    const res = await w.call(path, { method, headers: { authorization: `Bearer ${await token()}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Json };
  };
  const pack = async (sub: string): Promise<Json> => (await api("/cloud/billing")).body.packages.find((p: Json) => p.id === sub);
  const event = async (type: string, object: unknown) => {
    const body = JSON.stringify({ id: "evt_1", type, data: { object } });
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const v1 = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${w.nowS()}.${body}`))).toString("hex");
    const res = await w.call("/stripe/webhook", { method: "POST", headers: { "stripe-signature": `t=${w.nowS()},v1=${v1}` }, body });
    expect(res.status).toBe(200);
  };
  /** A paid subscription as the payment page makes one: an inline price, our metadata, the card given there. */
  const subscribe = async (customer: string, card: string, metadata: Record<string, string>, cents: number): Promise<Json> => {
    const product = await stripe("POST", "/products", { name: "Aftermath Cloud Standard (test)" });
    return stripe("POST", "/subscriptions", {
      customer,
      default_payment_method: card,
      "items[0][price_data][currency]": "usd",
      "items[0][price_data][product]": product.id,
      "items[0][price_data][unit_amount]": String(cents),
      "items[0][price_data][recurring][interval]": "month",
      ...Object.fromEntries(Object.entries(metadata).map(([k, v]) => [`metadata[${k}]`, v])),
    });
  };
  /** Opens the real payment page, then pays as that page would: the same metadata, price and card. */
  const buy = async ({ card = "pm_card_visa", clock, hostId }: { card?: string; clock?: string; hostId?: string } = {}) => {
    const opened = await api("/cloud/billing/buy", "POST", { size: "standard", name: "Box", ...(hostId === undefined ? {} : { hostId }) });
    expect(opened.status).toBe(200);
    const session = (await stripe("GET", "/checkout/sessions?limit=20")).data.find((s: Json) => s.metadata.purchase === opened.body.purchase) as Json;
    const customer = await stripe("POST", "/customers", { email: "ada@example.com", ...(clock === undefined ? {} : { test_clock: clock }) });
    const method = await stripe("POST", `/payment_methods/${card}/attach`, { customer: customer.id });
    const sub = await subscribe(customer.id, method.id, session.metadata, session.amount_total);
    await event("checkout.session.completed", { subscription: sub.id, payment_status: "paid", metadata: session.metadata });
    return { id: sub.id as string, customer: customer.id as string, session };
  };
  const useCard = async (p: { id: string; customer: string }, card: string) => {
    const method = await stripe("POST", `/payment_methods/${card}/attach`, { customer: p.customer });
    await stripe("POST", `/subscriptions/${p.id}`, { default_payment_method: method.id });
    await event("customer.subscription.updated", { id: p.id, metadata: { aftermath: "cloud_package" } });
  };
  const price = async (sub: string) => (await stripe("GET", `/subscriptions/${sub}`)).items.data[0].price.unit_amount as number;
  const tick = () => cloudTick(w.env, fake.provider, w.nowS(), real as unknown as typeof fetch);
  /** Moves Stripe's time and the Worker's to `at`. */
  const until = async (clock: string, at: number) => {
    await stripe("POST", `/test_helpers/test_clocks/${clock}/advance`, { frozen_time: String(at) });
    for (let i = 0; (await stripe("GET", `/test_helpers/test_clocks/${clock}`)).status !== "ready"; i++) {
      if (i > 60) throw new Error("Stripe's test clock did not get there");
      await new Promise((r) => setTimeout(r, 1500));
    }
    w.advance(at - w.nowS());
  };
  return { w, id, api, pack, event, stripe, subscribe, buy, useCard, price, tick, until };
};

describe.skipIf(!ON).concurrent("packages at Stripe, in test mode", { timeout: 120_000 }, () => {
  it("bought, hours added and refunded, larger, smaller, cancelled and kept", async () => {
    const t = await world();
    const p = await t.buy();
    expect(p.session).toMatchObject({ mode: "subscription", livemode: false, amount_total: 2000, currency: "usd", customer_email: "ada@example.com", metadata: { aftermath: "cloud_package", owner_id: t.id, size: "standard" } });
    expect(await t.pack(p.id)).toMatchObject({ active: true, size: "standard", hoursLeft: 150, cardLast4: "4242", autoAdd: true });

    const added = await t.api("/cloud/billing/hours", "POST", { packageId: p.id, hours: 50 });
    expect(added.body).toMatchObject({ outcome: "paid", package: { hoursLeft: 200 } });
    const paid = (await t.stripe("GET", `/payment_intents?customer=${p.customer}&limit=10`)).data.find((x: Json) => x.metadata.aftermath === "cloud_charge") as Json;
    expect(paid).toMatchObject({ amount_received: 500, status: "succeeded" });
    await t.stripe("POST", "/refunds", { payment_intent: paid.id, amount: "250" });
    await t.event("charge.refunded", await t.stripe("GET", `/charges/${paid.latest_charge}`));
    expect((await t.pack(p.id)).hoursLeft).toBe(175);

    expect((await t.api("/cloud/billing/change", "POST", { packageId: p.id, size: "large" })).body).toMatchObject({ outcome: "paid", package: { size: "large" } });
    expect(await t.price(p.id)).toBe(3500);
    expect((await t.api("/cloud/billing/change", "POST", { packageId: p.id, size: "standard" })).body.package).toMatchObject({ size: "large", nextSize: "standard" });
    expect(await t.price(p.id)).toBe(2000);
    // Only the month, the hours and the difference were charged: Stripe added no proration of its own.
    const all = (await t.stripe("GET", `/payment_intents?customer=${p.customer}&limit=10`)).data as Json[];
    expect(all.map((x) => x.amount_received).sort((a, b) => a - b)).toEqual([500, 1500, 2000]);

    for (const cancel of [true, false]) {
      expect((await t.api("/cloud/billing/cancel", "POST", { packageId: p.id, cancel })).body.package.cancels).toBe(cancel);
      expect((await t.stripe("GET", `/subscriptions/${p.id}`)).cancel_at_period_end).toBe(cancel);
    }
    expect((await t.api("/cloud/billing/card", "POST", { packageId: p.id })).body.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    await t.stripe("DELETE", `/subscriptions/${p.id}`);
  });

  it("a refused card says so; one the bank wants confirmed gets a payment page, the same one when asked again", async () => {
    const t = await world();
    const p = await t.buy();
    await t.useCard(p, "pm_card_chargeCustomerFail");
    const hours = () => t.api("/cloud/billing/hours", "POST", { packageId: p.id, hours: 50 });
    expect((await hours()).body).toMatchObject({ outcome: "declined", package: { cardRefused: true, hoursLeft: 150 } });
    await t.useCard(p, "pm_card_authenticationRequired");
    const first = (await hours()).body;
    expect(first).toMatchObject({ outcome: "action", package: { hoursLeft: 150 } });
    expect(first.package.paying.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect((await hours()).body.package.paying.url).toBe(first.package.paying.url);
    await t.stripe("DELETE", `/subscriptions/${p.id}`);
  });

  it("paid twice for one host: the second gets its money back and ends", async () => {
    const t = await world();
    const first = await t.buy();
    const hostId = (await t.pack(first.id)).hostId as string;
    // Both pages were opened while the host had no package.
    t.w.sqlite.prepare("UPDATE cloud_packages SET status = 'canceled' WHERE id = ?").run(first.id);
    const second = await t.buy({ hostId });
    const third = { ...second.session.metadata, purchase: "p-other" };
    const card = (await t.stripe("GET", `/subscriptions/${second.id}`)).default_payment_method as string;
    const sub = await t.subscribe(second.customer, card, third, 2000);
    await t.event("checkout.session.completed", { subscription: sub.id, payment_status: "paid", metadata: third });
    expect((await t.stripe("GET", `/subscriptions/${sub.id}`)).status).toBe("canceled");
    const charges = (await t.stripe("GET", `/charges?customer=${second.customer}`)).data as Json[];
    expect(charges.map((c) => c.amount_refunded).sort((a, b) => a - b)).toEqual([0, 2000]);
    expect((await t.stripe("GET", `/subscriptions/${second.id}`)).status).toBe("active");
    await t.stripe("DELETE", `/subscriptions/${second.id}`);
  });

  it("renews; a refused renewal is owed until a new card pays it", async () => {
    const t = await world();
    const clock = (await t.stripe("POST", "/test_helpers/test_clocks", { frozen_time: String(t.w.nowS()), name: "Aftermath packages" })).id as string;
    try {
      const p = await t.buy({ clock });
      const end = (await t.pack(p.id)).renewsAt as number;
      await t.until(clock, end + 2 * 3600);
      await t.tick();
      const renewed = await t.pack(p.id);
      expect(renewed).toMatchObject({ active: true, hoursLeft: 150, pastDue: false });
      expect(renewed.renewsAt).toBeGreaterThan(end + 27 * DAY);

      await t.useCard(p, "pm_card_chargeCustomerFail");
      await t.until(clock, renewed.renewsAt + 2 * 3600);
      await t.tick();
      expect(await t.pack(p.id)).toMatchObject({ active: true, pastDue: true, cardRefused: true });

      const intent = await t.stripe("POST", "/setup_intents", { customer: p.customer, payment_method: "pm_card_visa", confirm: "true", usage: "off_session", "payment_method_types[0]": "card" });
      await t.event("checkout.session.completed", { setup_intent: intent.id, metadata: { aftermath: "cloud_card", package: p.id } });
      await t.event("customer.subscription.updated", { id: p.id, metadata: { aftermath: "cloud_package" } });
      expect(await t.pack(p.id)).toMatchObject({ active: true, pastDue: false, cardRefused: false, cardLast4: "4242" });
    } finally {
      // Stripe deletes it by itself after a while; its refusal must not hide what failed.
      await t.stripe("DELETE", `/test_helpers/test_clocks/${clock}`).catch(() => undefined);
    }
  });
});
