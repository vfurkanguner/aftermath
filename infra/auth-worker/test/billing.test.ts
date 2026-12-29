import { describe, expect, it } from "vite-plus/test";
import { cloudTick } from "../src/cloud/hosts.js";
import { termsFrom } from "../src/cloud/packages.js";
import { signedByStripe } from "../src/cloud/stripe.js";
import type { Env } from "../src/env.js";
import { fakeCloud } from "./fake-cloud.js";
import { fakeStripe } from "./fake-stripe.js";
import { claims, setup } from "./harness.js";

const SECRET = "whsec_test";
const PACKAGES = "standard=2000:150:4:50:500:5500,large=3500:150:8:50:1000:10500";
/** Few hours, so that a test uses them up: 4 a month, 2 at a time, 2 times at most. */
const SMALL = "standard=2000:4:4:2:500:3000,large=3500:4:8:2:1000:5500";
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sign = async (body: string, at: number, secret = SECRET) => {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${at}.${body}`)));
};

type Package = {
  id: string;
  size: string;
  purchase: string;
  hostId: string | null;
  active: boolean;
  pastDue: boolean;
  renewsAt: number;
  cancels: boolean;
  nextSize: string | null;
  hoursLeft: number;
  free: boolean;
  adds: { hours: number; cents: number }[];
  autoAdd: boolean | null;
  cardLast4: string | null;
  cardRefused: boolean;
  paying: { kind: string; hours: number; cents: number; url: string | null } | null;
};
type Billing = { on: boolean; canPay: boolean; teamName: string | null; hosts: number; hostsMax: number; packages: Package[] };

const world = async (env: Partial<Env> = {}) => {
  const w = await setup({ CLOUD_IMAGE: "registry.example.test/host:1", CLOUD_PACKAGES: PACKAGES, STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: SECRET, ...env });
  const fake = fakeCloud({ billedUnitS: 3600 });
  w.cloud.provider = fake.provider;
  const stripe = fakeStripe(w.nowS);
  w.fakes.stripe = stripe.answer;
  const user = async (sub: string, email: string) => {
    const mint = async () => (await w.tokensFor({ sub, email, email_verified: true })).access_token;
    const id = claims(await mint()).sub as string;
    const api = async (path: string, method = "GET", body?: unknown) =>
      w.call(path, { method, headers: { authorization: `Bearer ${await mint()}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const billing = async (q = "") => (await (await api(`/cloud/billing${q}`)).json()) as Billing;
    return { id, api, billing, pack: async () => (await billing()).packages[0]!, bill: (path: string, body: unknown, method = "POST") => api(`/cloud/billing/${path}`, method, body) };
  };
  type User = Awaited<ReturnType<typeof user>>;
  const ada = await user("g-ada", "ada@example.com");
  w.mail.length = 0;
  const event = async (type: string, object: unknown, over: { at?: number; secret?: string } = {}) => {
    const body = JSON.stringify({ id: "evt_1", type, data: { object } });
    const at = over.at ?? w.nowS();
    return w.call("/stripe/webhook", { method: "POST", headers: { "stripe-signature": `t=${at},v1=${await sign(body, at, over.secret)},v0=00` }, body });
  };
  /** Stripe says something of a dispute; `late`: an event that comes after a newer one. */
  const dispute = (type: string, object: { id: string; payment_intent: string; amount: number; status: string }, late = false) => {
    if (!late) stripe.disputes.set(object.id, object);
    return event(`charge.dispute.${type}`, object);
  };
  const metaOf = (form: Record<string, string>, prefix: string) =>
    Object.fromEntries(Object.entries(form).flatMap(([k, v]) => (k.startsWith(`${prefix}[`) ? [[k.slice(prefix.length + 1, -1), v]] : [])));
  let n = 0;
  /** Opens the payment page and finishes it; the subscription's id, and Stripe's event for it. */
  const page = async (body: Record<string, unknown> = {}, who: User = ada) => {
    const res = await who.bill("buy", { size: "standard", name: "Box", ...body });
    expect(res.status).toBe(200);
    const { purchase } = (await res.json()) as { purchase: string };
    const { form } = stripe.calls.at(-1)!;
    const sub = `sub_${++n}`;
    stripe.subscribe(sub, metaOf(form, "subscription_data[metadata]"), Number(form["line_items[0][price_data][unit_amount]"]));
    return { sub, purchase, form, done: { subscription: sub, payment_status: "paid", metadata: metaOf(form, "metadata") } };
  };
  const buy = async (body: Record<string, unknown> = {}, who: User = ada) => {
    const p = await page(body, who);
    expect((await event("checkout.session.completed", p.done)).status).toBe(200);
    const row = w.sqlite.prepare("SELECT host_id FROM cloud_packages WHERE id = ?").get(p.sub) as { host_id: string };
    return { ...p, host: row.host_id };
  };
  const beat = async (index = 0, active = true) =>
    (await (
      await w.call("/cloud/host/heartbeat", { method: "POST", headers: { authorization: `Bearer ${fake.specs()[index]!.secret.AFTERMATH_CONTROL_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ active }) })
    ).json()) as { agentsAtOnce?: number };
  const host = async (id: string) => ((await (await ada.api(`/cloud/hosts/${id}`)).json()) as { host: { state: string; size: string; held: string | null } }).host;
  const tick = () => cloudTick(w.env, fake.provider, w.nowS(), w.fakes.stripe as unknown as typeof fetch);
  /** Time passes as it does: a busy host's report and a cron run every 5 minutes. */
  const run = async (minutes: number, busy = true) => {
    for (let i = 0; i < minutes; i += 5) {
      w.advance(5 * 60);
      if (busy && fake.servers.size > 0) await beat();
      await tick();
    }
  };
  /** Days pass, a cron run every few hours. */
  const days = async (count: number) => {
    for (let h = 0; h < count * 24; h += 4) {
      w.advance(4 * 3600);
      await tick();
    }
  };
  const subjects = () => w.mail.map((m) => m.subject);
  return { w, fake, stripe, ada, user, event, dispute, page, buy, beat, host, tick, run, days, subjects };
};

describe("buying a package", () => {
  it("on a test deployment, a package bought elsewhere in the same Stripe sandbox gets no host", async () => {
    const t = await world({ TESTERS_ONLY: "1", TESTERS: "ada@example.com" });
    const theirs = await t.page();
    t.stripe.subscribe("sub_elsewhere", { ...theirs.done.metadata, owner_id: "someone", account_id: "someone" }, 2000);
    expect((await t.event("checkout.session.completed", { ...theirs.done, subscription: "sub_elsewhere" })).status).toBe(200);
    expect(t.w.sqlite.prepare("SELECT COUNT(*) AS n FROM cloud_hosts").get()).toEqual({ n: 0 });
    expect(t.w.sqlite.prepare("SELECT COUNT(*) AS n FROM cloud_packages").get()).toEqual({ n: 0 });
    // A tester's own does.
    await t.event("checkout.session.completed", theirs.done);
    expect(t.w.sqlite.prepare("SELECT COUNT(*) AS n FROM cloud_hosts").get()).toEqual({ n: 1 });
  });

  it("opens a payment page; opening or finishing the page starts nothing by itself", async () => {
    const t = await world({ STRIPE_TAX: "managed", STRIPE_TAX_CODE: "txcd_1" });
    const { form } = await t.page();
    expect(t.stripe.calls[0]).toMatchObject({ path: "/checkout/sessions", auth: "Bearer sk_test_x" });
    expect(form).toMatchObject({
      mode: "subscription",
      "line_items[0][price_data][unit_amount]": "2000",
      "line_items[0][price_data][recurring][interval]": "month",
      "adaptive_pricing[enabled]": "false",
      "line_items[0][price_data][tax_behavior]": "exclusive",
      "line_items[0][price_data][product_data][tax_code]": "txcd_1",
      "managed_payments[enabled]": "true",
      "subscription_data[metadata][owner_id]": t.ada.id,
      // Not offered where Stripe works out tax.
      "subscription_data[metadata][auto_add]": "0",
      customer_email: "ada@example.com",
    });
    expect(await (await t.w.call("/cloud/billing/done?result=paid")).text()).toContain("Payment received");
    expect(await t.ada.billing()).toMatchObject({ on: true, canPay: true, packages: [], hosts: 0 });
    expect((await t.ada.bill("buy", { size: "huge" })).status).toBe(400);
    expect((await t.w.call("/cloud/billing/buy", { method: "POST" })).status).toBe(401);
    t.stripe.state.pages = false;
    const failed = await t.ada.bill("buy", { size: "standard" });
    expect([failed.status, ((await failed.json()) as { error_description: string }).error_description]).toEqual([502, "The payment page did not open. You haven't paid anything. Try again in a minute."]);
  });

  it("only an event Stripe signed makes the package and its host, once however often it comes", async () => {
    const t = await world();
    const { sub, purchase, done } = await t.page({ size: "large", name: "Atlas" });
    expect((await t.event("checkout.session.completed", done, { secret: "whsec_other" })).status).toBe(400);
    expect((await t.event("checkout.session.completed", done, { at: t.w.nowS() - 301 })).status).toBe(400);
    expect((await t.w.call("/stripe/webhook", { method: "POST", body: "{}" })).status).toBe(400);
    expect((await t.ada.billing()).packages).toEqual([]);
    for (const type of ["checkout.session.completed", "checkout.session.completed"]) expect((await t.event(type, done)).status).toBe(200);
    await t.event("invoice.paid", { parent: { subscription_details: { subscription: sub } } });
    expect(t.fake.specs()).toHaveLength(1);
    expect(t.fake.specs()[0]!.size.name).toBe("large");
    const p = await t.ada.pack();
    expect(p).toMatchObject({ id: sub, purchase, size: "large", active: true, hoursLeft: 150, free: false, autoAdd: true, cardLast4: "4242", cancels: false, paying: null });
    expect(p.adds).toEqual([{ hours: 50, cents: 1000 }, { hours: 100, cents: 2000 }, { hours: 200, cents: 4000 }]);
    expect((await t.beat()).agentsAtOnce).toBe(8);
    // Someone else's subscription in the same Stripe account.
    t.stripe.subscribe("sub_other", {}, 900);
    expect((await t.event("invoice.paid", { subscription: "sub_other" })).status).toBe(200);
    expect((await t.ada.billing()).packages).toHaveLength(1);
  });

  it("when Stripe can't be asked, the event is refused, so that Stripe sends it again", async () => {
    const t = await world();
    const { done } = await t.page();
    t.stripe.state.down = true;
    expect((await t.event("checkout.session.completed", done).catch(() => ({ status: 500 }))).status).toBeGreaterThanOrEqual(500);
    t.stripe.state.down = false;
    expect((await t.event("checkout.session.completed", done)).status).toBe(200);
    expect(t.fake.specs()).toHaveLength(1);
  });

  it("accepts either signature while the secret is rolled, and no other scheme", async () => {
    const good = await sign("{}", 1000);
    expect(await signedByStripe(`t=1000,v1=${"0".repeat(64)},v1=${good}`, "{}", SECRET, 1000)).toBe(true);
    expect(await signedByStripe(`t=1000,v0=${good}`, "{}", SECRET, 1000)).toBe(false);
    expect(await signedByStripe(`t=1000,v1=${good}`, "{} ", SECRET, 1000)).toBe(false);
    expect(await signedByStripe(`t=1000,v1=${good.slice(2)}`, "{}", SECRET, 1000)).toBe(false);
    expect(await signedByStripe(null, "{}", SECRET, 1000)).toBe(false);
  });

  it("a host needs a package; three is the most; a deployment without Stripe asks for none", async () => {
    const t = await world();
    const refused = await t.ada.api("/cloud/hosts", "POST", { name: "Box" });
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([402, "package_needed"]);
    expect(t.fake.calls).toEqual([]);
    for (let i = 0; i < 3; i++) await t.buy();
    const full = await t.ada.bill("buy", { size: "standard" });
    expect([full.status, ((await full.json()) as { error_description: string }).error_description]).toEqual([409, "You already have 3 cloud hosts. Remove one in Machines to add another."]);
    const free = await world({ STRIPE_SECRET_KEY: "" });
    expect((await free.ada.api("/cloud/hosts", "POST", { name: "Box" })).status).toBe(202);
    expect(await free.ada.billing()).toMatchObject({ on: false, setUp: true, packages: [] });
    expect((await free.beat()).agentsAtOnce).toBeUndefined();
    expect((await free.ada.bill("buy", { size: "standard" })).status).toBe(503);
  });

  it("a team's package is its own: members see it, only those with billing pay", async () => {
    const t = await world();
    const bob = await t.user("g-bob", "bob@example.com");
    const team = ((await (await t.ada.api("/cloud/teams", "POST", { name: "Lab" })).json()) as { team: { teamId: string } }).team.teamId;
    await t.ada.api(`/cloud/teams/${team}/members/${bob.id}`, "PUT", { role: "member" });
    expect((await bob.api(`/cloud/billing?teamId=${team}`)).status).toBe(403);
    await bob.api(`/cloud/teams/${team}/join`, "POST");
    const { sub } = await t.buy({ teamId: team });
    expect(await bob.billing(`?teamId=${team}`)).toMatchObject({ canPay: false, teamName: "Lab", packages: [{ id: sub }] });
    expect((await t.ada.billing()).packages).toEqual([]);
    expect((await bob.bill("buy", { teamId: team, size: "standard" })).status).toBe(403);
    expect((await bob.bill("hours", { packageId: sub, hours: 50 })).status).toBe(403);
    const eve = await t.user("g-eve", "eve@example.com");
    for (const path of ["hours", "change", "cancel", "card"]) expect((await eve.bill(path, { packageId: sub, hours: 50, size: "large", cancel: true })).status).toBe(404);
  });
});

describe("a package's hours", () => {
  it("count from the host's first report; hours added by hand are paid with the card and stay", async () => {
    const t = await world({ CLOUD_PACKAGES: SMALL });
    const { sub, host } = await t.buy({ autoAdd: false });
    await t.run(5, false); // Not up yet: it costs nothing.
    expect((await t.ada.pack()).hoursLeft).toBe(4);
    await t.beat();
    await t.run(60 + 5);
    expect((await t.ada.pack()).hoursLeft).toBe(2);
    expect((await t.ada.bill("hours", { packageId: sub, hours: 3 })).status).toBe(400);
    const added = (await (await t.ada.bill("hours", { packageId: sub, hours: 2 })).json()) as { outcome: string; package: Package };
    expect(added).toMatchObject({ outcome: "paid", package: { hoursLeft: 4, adds: [{ hours: 2, cents: 500 }] } });
    expect(t.stripe.charged()[0]!.form).toMatchObject({ amount: "500", customer: "cus_1", payment_method: "pm_1", off_session: "true" });
    // The next month brings its own hours; what was added is still there.
    await t.ada.api(`/cloud/hosts/${host}/sleep`, "POST");
    await t.days(30);
    t.stripe.renew(sub);
    await t.days(1);
    expect(await t.ada.pack()).toMatchObject({ hoursLeft: 6, active: true });
  });

  it("used up: the host sleeps at the end of its last hour, with one email before and one then; hours wake it", async () => {
    const t = await world({ CLOUD_PACKAGES: SMALL });
    const { sub, host } = await t.buy({ autoAdd: false });
    await t.beat();
    await t.run(3 * 60 + 45);
    expect((await t.host(host)).state).toBe("running");
    expect(t.subjects()).toEqual(["Your cloud host has a few hours left"]);
    await t.run(10);
    expect(await t.host(host)).toMatchObject({ state: "asleep", held: "hours" });
    expect(t.subjects()).toEqual(["Your cloud host has a few hours left", "Your cloud host went to sleep"]);
    const refused = await t.ada.api(`/cloud/hosts/${host}/wake`, "POST");
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([402, "no_hours_left"]);
    await t.ada.bill("hours", { packageId: sub, hours: 2 });
    expect((await t.host(host)).held).toBeNull();
    expect((await t.ada.api(`/cloud/hosts/${host}/wake`, "POST")).status).toBe(200);
    await t.beat();
    await t.run(5);
    expect((await t.host(host)).state).toBe("running");
    expect((await t.ada.pack()).hoursLeft).toBe(1);
  });

  it("are added by themselves when they run out, never past the most a month costs; the rest is free", async () => {
    const t = await world({ CLOUD_PACKAGES: SMALL });
    const { host } = await t.buy();
    await t.beat();
    await t.run(20 * 60);
    expect((await t.host(host)).state).toBe("running");
    expect(t.stripe.charged().map((c) => c.form.amount)).toEqual(["500", "500"]);
    expect(await t.ada.pack()).toMatchObject({ free: true, hoursLeft: 0, adds: [] });
    expect(t.w.mail).toEqual([]);
  });

  it("not added just before the month ends", async () => {
    const t = await world({ CLOUD_PACKAGES: SMALL });
    const { sub } = await t.buy();
    const s = t.stripe.subs.get(sub)!;
    s.end = t.w.nowS() + 4 * 3600;
    await t.event("customer.subscription.updated", { id: sub, metadata: { aftermath: "cloud_package" } });
    await t.beat();
    await t.run(3 * 60 + 50);
    expect(t.stripe.charged()).toEqual([]);
  });

  it("an hour that starts in the new month is the new month's, even before Stripe says it is paid", async () => {
    const t = await world({ CLOUD_PACKAGES: SMALL });
    const { sub, host } = await t.buy({ autoAdd: false });
    t.stripe.subs.get(sub)!.end = t.w.nowS() + 2 * 3600;
    await t.event("customer.subscription.updated", { id: sub, metadata: { aftermath: "cloud_package" } });
    await t.beat();
    await t.run(4 * 60 + 5);
    // Two hours of the first month, three of the second.
    expect((await t.ada.pack()).hoursLeft).toBe(1);
    t.stripe.renew(sub);
    await t.event("invoice.paid", { subscription: sub });
    expect(await t.ada.pack()).toMatchObject({ hoursLeft: 1 });
    expect((await t.host(host)).state).toBe("running");
  });

  it("a schedule without hours is skipped with one email, and runs once there are some", async () => {
    const t = await world({ CLOUD_PACKAGES: SMALL });
    const { sub, host } = await t.buy({ autoAdd: false });
    await t.beat();
    await t.run(3 * 60 + 30);
    const token = t.fake.specs()[0]!.secret.AFTERMATH_CONTROL_TOKEN;
    await t.w.call("/cloud/host/heartbeat", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ active: true, nextWakeAt: t.w.nowS() + 7200 }) });
    for (let i = 0; i < 30; i++) {
      t.w.advance(300);
      await t.tick();
    }
    expect((await t.host(host)).state).toBe("asleep");
    expect(t.subjects().filter((s) => s.includes("skipped"))).toEqual(["A scheduled run on your cloud host was skipped"]);
    await t.ada.bill("hours", { packageId: sub, hours: 2 });
    await t.run(5, false);
    expect((await t.host(host)).state).toBe("waking");
  });

  it("a stop the provider refused at the end is tried again at the next tick", async () => {
    const t = await world({ CLOUD_PACKAGES: SMALL });
    const { host } = await t.buy({ autoAdd: false });
    await t.beat();
    t.fake.failing.add("stop");
    await t.run(4 * 60);
    expect((await t.host(host)).state).toBe("running");
    t.fake.failing.delete("stop");
    await t.run(5);
    expect((await t.host(host)).state).toBe("asleep");
  });

  it("a refund takes back its share, whatever order Stripe says it in; a dispute takes all until it is won", async () => {
    const t = await world();
    const { sub } = await t.buy();
    const left = async () => (await t.ada.pack()).hoursLeft;
    // One that comes before its payment waits for it.
    await t.event("charge.refunded", { payment_intent: "pi_1", amount_refunded: 250 });
    await t.ada.bill("hours", { packageId: sub, hours: 50 });
    expect(await left()).toBe(175);
    await t.event("charge.refunded", { payment_intent: "pi_1", amount_refunded: 500 });
    await t.event("charge.refunded", { payment_intent: "pi_1", amount_refunded: 250 });
    expect(await left()).toBe(150);
    await t.ada.bill("hours", { packageId: sub, hours: 100 });
    const dispute = { id: "dp_1", payment_intent: "pi_2", amount: 1000 };
    await t.dispute("created", { ...dispute, status: "needs_response" });
    expect(await left()).toBe(150);
    await t.dispute("closed", { ...dispute, status: "won" });
    await t.dispute("created", { ...dispute, status: "needs_response" }, true);
    expect(await left()).toBe(250);
  });

  it("a dispute about the month itself holds the package back until it is won", async () => {
    const t = await world();
    const { sub, host } = await t.buy();
    t.stripe.invoices.set("pi_month", sub);
    const dispute = { id: "dp_1", payment_intent: "pi_month", amount: 2000 };
    await t.dispute("created", { ...dispute, status: "needs_response" });
    expect((await t.ada.pack()).active).toBe(false);
    await t.beat();
    await t.run(60);
    expect(await t.host(host)).toMatchObject({ state: "asleep", held: "package" });
    await t.dispute("closed", { ...dispute, status: "won" });
    expect((await t.ada.pack()).active).toBe(true);
  });

  it("a bank that only asks about a payment stops nothing, until it becomes a dispute", async () => {
    const t = await world();
    const { sub } = await t.buy();
    t.stripe.invoices.set("pi_month", sub);
    const dispute = { id: "dp_1", payment_intent: "pi_month", amount: 2000 };
    await t.dispute("created", { ...dispute, status: "warning_needs_response" });
    await t.dispute("updated", { ...dispute, status: "warning_under_review" });
    expect((await t.ada.pack()).active).toBe(true);
    await t.dispute("updated", { ...dispute, status: "needs_response" });
    expect((await t.ada.pack()).active).toBe(false);
  });

  it("hours added after a stop the provider refused keep the host up", async () => {
    const t = await world({ CLOUD_PACKAGES: SMALL });
    const { sub, host } = await t.buy({ autoAdd: false });
    await t.beat();
    t.fake.failing.add("stop");
    await t.run(4 * 60);
    t.fake.failing.delete("stop");
    await t.ada.bill("hours", { packageId: sub, hours: 4 });
    await t.run(5);
    expect((await t.host(host)).state).toBe("running");
  });
});

describe("the card", () => {
  it("refused by itself: one email, never tried again until something is paid", async () => {
    const t = await world({ CLOUD_PACKAGES: SMALL });
    const { sub, host } = await t.buy();
    await t.beat();
    t.stripe.state.card = "declined";
    await t.run(5 * 60);
    expect(t.stripe.charged()).toHaveLength(1);
    expect(t.subjects().filter((s) => s === "Your card was declined")).toHaveLength(1);
    expect((await t.host(host)).state).toBe("asleep");
    expect(await t.ada.pack()).toMatchObject({ cardRefused: true, paying: null });
    // A person tries: said at once.
    expect(await (await t.ada.bill("hours", { packageId: sub, hours: 2 })).json()).toMatchObject({ outcome: "declined", package: { cardRefused: true } });
    // Another card.
    expect(await (await t.ada.bill("card", { packageId: sub })).json()).toMatchObject({ url: expect.stringContaining("https://checkout.stripe.com/") });
    expect(t.stripe.calls.at(-1)!.form).toMatchObject({ mode: "setup", customer: "cus_1" });
    t.stripe.state.card = "ok";
    await t.event("checkout.session.completed", { setup_intent: "seti_1", metadata: { aftermath: "cloud_card", package: sub } });
    expect(await t.ada.pack()).toMatchObject({ cardRefused: false, cardLast4: "1881" });
  });

  it("one the bank wants confirmed is finished on a payment page", async () => {
    const t = await world();
    const { sub } = await t.buy();
    t.stripe.state.card = "confirm";
    const res = (await (await t.ada.bill("hours", { packageId: sub, hours: 50 })).json()) as { outcome: string; package: Package };
    expect(res).toMatchObject({ outcome: "action", package: { hoursLeft: 150, paying: { kind: "hours", hours: 50, cents: 500, url: expect.stringContaining("https://") } } });
    const charge = t.stripe.calls.at(-1)!.form["metadata[charge]"];
    const done = { payment_status: "paid", payment_intent: "pi_9", amount_total: 500, metadata: { aftermath: "cloud_charge", charge } };
    for (let i = 0; i < 2; i++) await t.event("checkout.session.completed", done);
    expect(await t.ada.pack()).toMatchObject({ hoursLeft: 200, paying: null });
  });

  it("an answer that got lost is asked for again with the same key, never charged anew", async () => {
    const t = await world({ CLOUD_PACKAGES: SMALL });
    const { sub } = await t.buy({ autoAdd: false });
    t.stripe.state.card = "lost";
    expect(await (await t.ada.bill("hours", { packageId: sub, hours: 2 })).json()).toMatchObject({ outcome: "pending", package: { paying: { kind: "hours", url: null } } });
    expect((await t.ada.bill("hours", { packageId: sub, hours: 2 })).status).toBe(409);
    t.stripe.state.card = "ok";
    await t.run(10, false);
    expect(new Set(t.stripe.charged().map((c) => c.key)).size).toBe(1);
    expect(t.stripe.intents.size).toBe(1);
    expect(await t.ada.pack()).toMatchObject({ hoursLeft: 6, paying: null });
  });

  it("a renewal it refuses: three days while Stripe tries again, then the host sleeps; a new card pays it", async () => {
    const t = await world();
    const { sub, host } = await t.buy();
    await t.beat();
    await t.days(30);
    t.stripe.renew(sub, "past_due");
    await t.event("invoice.payment_failed", { parent: { subscription_details: { subscription: sub } } });
    expect(t.subjects()).toContain("Your card was declined");
    expect(await t.ada.pack()).toMatchObject({ active: true, pastDue: true, cardRefused: true });
    t.w.advance(3 * 86_400);
    expect(await t.ada.pack()).toMatchObject({ active: false, pastDue: true });
    await t.ada.api(`/cloud/hosts/${host}/sleep`, "POST");
    expect((await t.ada.api(`/cloud/hosts/${host}/wake`, "POST")).status).toBe(402);
    await t.event("checkout.session.completed", { setup_intent: "seti_1", metadata: { aftermath: "cloud_card", package: sub } });
    expect(await t.ada.pack()).toMatchObject({ active: true, pastDue: false, cardRefused: false });
  });

  it("where Stripe works out tax, hours are paid on its page and none are added by themselves", async () => {
    const t = await world({ STRIPE_TAX: "automatic", CLOUD_PACKAGES: SMALL });
    const { sub } = await t.buy();
    expect((await t.ada.pack()).autoAdd).toBeNull();
    expect((await t.ada.bill("auto", { packageId: sub, on: true }, "PUT")).status).toBe(400);
    expect(await (await t.ada.bill("hours", { packageId: sub, hours: 2 })).json()).toMatchObject({ outcome: "action" });
    expect(t.stripe.calls.at(-1)!.form).toMatchObject({ mode: "payment", "automatic_tax[enabled]": "true" });
    await t.beat();
    await t.run(4 * 60);
    expect(t.stripe.charged()).toEqual([]);
  });

  it("whoever may no longer pay for the team is not charged for it", async () => {
    const t = await world({ CLOUD_PACKAGES: SMALL });
    const { sub } = await t.buy();
    const team = ((await (await t.ada.api("/cloud/teams", "POST", { name: "Lab" })).json()) as { team: { teamId: string } }).team.teamId;
    const bob = await t.user("g-bob", "bob@example.com");
    t.w.sqlite.prepare("UPDATE cloud_packages SET owner_kind = 'team', owner_id = ?, account_id = ? WHERE id = ?").run(team, bob.id, sub);
    await t.beat();
    await t.run(4 * 60);
    expect(t.stripe.charged()).toEqual([]);
  });
});

describe("changing a package", () => {
  it("larger: the difference is charged now, hours stay, the host gets a larger server once it is quiet", async () => {
    const t = await world();
    const { sub, host } = await t.buy();
    await t.beat();
    await t.run(30);
    const res = await (await t.ada.bill("change", { packageId: sub, size: "large" })).json();
    expect(res).toMatchObject({ outcome: "paid", package: { size: "large", hoursLeft: 149 } });
    expect(t.stripe.charged()[0]!.form.amount).toBe("1500");
    // Next month's price, without charging this month again.
    const change = t.stripe.calls.find((c) => c.form["items[0][price_data][unit_amount]"] !== undefined)!;
    expect(change.form).toMatchObject({ "items[0][price_data][unit_amount]": "3500", proration_behavior: "none", "items[0][price_data][product]": "aftermath_cloud_large" });
    expect((await t.beat()).agentsAtOnce).toBe(8);
    await t.run(10); // Busy: left alone.
    expect(t.fake.calls.filter((c) => c.op === "update")).toEqual([]);
    await t.beat(0, false);
    await t.run(10, false);
    expect(t.fake.calls.filter((c) => c.op === "update")).toHaveLength(1);
    await t.beat();
    expect(await t.host(host)).toMatchObject({ state: "running", size: "large" });
    await t.beat(0, false);
    await t.run(10, false);
    expect(t.fake.calls.filter((c) => c.op === "update")).toHaveLength(1);
  });

  it("smaller: from the next month, and can be taken back until then", async () => {
    const t = await world();
    const { sub, host } = await t.buy({ size: "large" });
    expect(await (await t.ada.bill("change", { packageId: sub, size: "standard" })).json()).toMatchObject({ package: { size: "large", nextSize: "standard" } });
    expect(t.stripe.subs.get(sub)!.cents).toBe(2000);
    await t.ada.bill("change", { packageId: sub, size: "large" });
    expect([(await t.ada.pack()).nextSize, t.stripe.subs.get(sub)!.cents]).toEqual([null, 3500]);
    await t.ada.bill("change", { packageId: sub, size: "standard" });
    expect(t.stripe.charged()).toEqual([]);
    await t.days(30);
    t.stripe.renew(sub);
    await t.event("invoice.paid", { subscription: sub });
    expect(await t.ada.pack()).toMatchObject({ size: "standard", nextSize: null });
    expect((await t.host(host)).size).toBe("standard");
  });

  it("a price Stripe was not told is told by the cron", async () => {
    const t = await world();
    const { sub } = await t.buy({ size: "large" });
    t.stripe.state.down = true;
    expect((await t.ada.bill("change", { packageId: sub, size: "standard" })).status).toBe(200);
    expect(t.stripe.subs.get(sub)!.cents).toBe(3500);
    t.stripe.state.down = false;
    await t.tick();
    expect(t.stripe.subs.get(sub)!.cents).toBe(2000);
  });

  it("cancelled: works to the end of its month, then sleeps; can be kept until then", async () => {
    const t = await world();
    const { sub, host } = await t.buy();
    expect(await (await t.ada.bill("cancel", { packageId: sub, cancel: true })).json()).toMatchObject({ package: { cancels: true, active: true } });
    await t.ada.bill("cancel", { packageId: sub, cancel: false });
    expect(t.stripe.subs.get(sub)!.cancel).toBe(false);
    t.stripe.state.down = true;
    expect((await t.ada.bill("cancel", { packageId: sub, cancel: true })).status).toBe(502);
    t.stripe.state.down = false;
    await t.ada.bill("cancel", { packageId: sub, cancel: true });
    t.w.advance(30 * 86_400 - 1800);
    await t.beat();
    await t.run(20);
    expect((await t.host(host)).state).toBe("running");
    t.stripe.subs.get(sub)!.status = "canceled";
    await t.run(60);
    expect(await t.host(host)).toMatchObject({ state: "asleep", held: "package" });
    expect(t.subjects().at(-1)).toBe("Your cloud host went to sleep");
    expect((await t.ada.bill("hours", { packageId: sub, hours: 50 })).status).toBe(409);
    // A new package takes the host over, files and all.
    const again = await t.buy({ hostId: host });
    expect(again.host).toBe(host);
    expect(t.fake.specs()).toHaveLength(1);
    expect((await t.ada.api(`/cloud/hosts/${host}/wake`, "POST")).status).toBe(200);
    expect((await t.ada.billing()).packages.map((p) => p.id)).toEqual([again.sub]);
    expect((await t.ada.bill("buy", { size: "standard", hostId: host })).status).toBe(409);
  });

  it("a refused renewal can always be stopped, also once the host sleeps for it; a new package leaves none behind", async () => {
    const t = await world();
    const { sub, host } = await t.buy();
    await t.beat();
    await t.days(30);
    t.stripe.renew(sub, "past_due");
    await t.event("invoice.payment_failed", { parent: { subscription_details: { subscription: sub } } });
    t.w.advance(4 * 86_400);
    expect((await t.ada.pack()).active).toBe(false);
    expect((await t.ada.bill("cancel", { packageId: sub, cancel: false })).status).toBe(409);
    t.stripe.state.down = true;
    expect((await t.ada.bill("cancel", { packageId: sub, cancel: true })).status).toBe(502);
    t.stripe.state.down = false;
    expect((await t.ada.bill("cancel", { packageId: sub, cancel: true })).status).toBe(200);
    expect(t.stripe.subs.get(sub)!.status).toBe("canceled");
    // Bought anew while the old one is refused: the old one is over at Stripe too.
    const second = await t.buy({ hostId: host });
    t.stripe.renew(second.sub, "past_due");
    t.w.advance(34 * 86_400);
    await t.event("invoice.payment_failed", { parent: { subscription_details: { subscription: second.sub } } });
    const third = await t.buy({ hostId: host });
    expect(third.host).toBe(host);
    expect(t.stripe.subs.get(second.sub)!.status).toBe("canceled");
    // So is one whose host is removed.
    t.stripe.renew(third.sub, "past_due");
    t.w.advance(34 * 86_400);
    await t.event("invoice.payment_failed", { parent: { subscription_details: { subscription: third.sub } } });
    expect((await t.ada.api(`/cloud/hosts/${host}`, "DELETE")).status).toBe(202);
    expect(t.stripe.subs.get(third.sub)!.status).toBe("canceled");
  });

  it("added hours go on with the next package, on the same host or another", async () => {
    const t = await world();
    const end = async (sub: string) => {
      t.stripe.subs.get(sub)!.status = "canceled";
      await t.event("customer.subscription.deleted", { id: sub, metadata: { aftermath: "cloud_package" } });
    };
    const first = await t.buy();
    await t.ada.bill("hours", { packageId: first.sub, hours: 50 });
    await end(first.sub);
    const second = await t.buy({ hostId: first.host });
    expect((await t.ada.pack()).hoursLeft).toBe(200);
    await end(second.sub);
    await t.ada.api(`/cloud/hosts/${first.host}`, "DELETE");
    await t.tick();
    await t.buy();
    expect((await t.ada.pack()).hoursLeft).toBe(200);
  });

  it("paid twice for one host: the second gets its money back, however often Stripe says so", async () => {
    const t = await world();
    const { sub, host } = await t.buy();
    t.stripe.subs.get(sub)!.status = "canceled";
    await t.event("customer.subscription.deleted", { id: sub, metadata: { aftermath: "cloud_package" } });
    const [a, b] = [await t.page({ hostId: host }), await t.page({ hostId: host })];
    await t.event("checkout.session.completed", a.done);
    t.stripe.state.down = true;
    expect((await t.event("checkout.session.completed", b.done)).status).toBe(500);
    t.stripe.state.down = false;
    for (let i = 0; i < 2; i++) await t.event("checkout.session.completed", b.done);
    expect((await t.ada.billing()).packages.map((p) => p.id)).toEqual([a.sub]);
    expect([t.stripe.subs.get(a.sub)!.status, t.stripe.subs.get(b.sub)!.status]).toEqual(["active", "canceled"]);
    expect(new Set(t.stripe.refunds)).toEqual(new Set([`pi_of_in_${b.sub}`]));
  });

  it("a payment page asked for again is the same one; another payment closes it, and waits for one just paid", async () => {
    const t = await world();
    const { sub } = await t.buy();
    t.stripe.state.card = "confirm";
    const large = async () => ((await (await t.ada.bill("change", { packageId: sub, size: "large" })).json()) as { package?: Package }).package?.paying?.url;
    const url = await large();
    expect(await large()).toBe(url);
    const id = url!.split("/").at(-1)!;
    t.stripe.pages.set(id, "paid");
    expect((await t.ada.bill("hours", { packageId: sub, hours: 50 })).status).toBe(409);
    t.stripe.pages.set(id, "open");
    t.stripe.state.card = "ok";
    expect(await (await t.ada.bill("hours", { packageId: sub, hours: 50 })).json()).toMatchObject({ outcome: "paid", package: { paying: null } });
    expect(t.stripe.pages.get(id)).toBe("expired");
  });

  it("nothing is sold where no host can be made", async () => {
    const t = await world({ CLOUD_IMAGE: "" });
    expect((await t.ada.bill("buy", { size: "standard" })).status).toBe(503);
  });

  it("removing the host stops the renewal; the paid time still runs a new one", async () => {
    const t = await world();
    const { sub, host } = await t.buy();
    await t.beat();
    t.stripe.state.down = true;
    expect((await t.ada.api(`/cloud/hosts/${host}`, "DELETE")).status).toBe(502);
    expect((await t.host(host)).state).toBe("running");
    t.stripe.state.down = false;
    expect((await t.ada.api(`/cloud/hosts/${host}`, "DELETE")).status).toBe(202);
    expect(await t.ada.pack()).toMatchObject({ id: sub, hostId: null, cancels: true, active: true });
    await t.tick();
    expect(t.fake.specs()).toHaveLength(0);
    expect((await t.ada.api("/cloud/hosts", "POST", { name: "Again" })).status).toBe(202);
    expect((await t.ada.api("/cloud/hosts", "POST", { name: "Twice" })).status).toBe(402);
    expect((await t.ada.pack()).hoursLeft).toBe(149);
  });
});

describe("a host whose package ended", () => {
  const ended = async (env: Partial<Env> = {}) => {
    const t = await world(env);
    const { sub, host } = await t.buy();
    await t.beat();
    await t.ada.api(`/cloud/hosts/${host}/sleep`, "POST");
    Object.assign(t.stripe.subs.get(sub)!, { status: "canceled" });
    await t.event("customer.subscription.deleted", { id: sub, metadata: { aftermath: "cloud_package" } });
    await t.tick();
    return { ...t, sub, host, exists: async () => (await t.ada.api(`/cloud/hosts/${host}`)).status === 200 };
  };

  it("is deleted after 30 days, with an email a week and a day before", async () => {
    const t = await ended();
    await t.days(22);
    expect(t.subjects()).toEqual([]);
    await t.days(1);
    expect(t.subjects()).toEqual(["Your cloud host will be deleted on January 10, 2027"]);
    await t.days(6);
    expect(t.subjects()).toHaveLength(2);
    expect(await t.exists()).toBe(true);
    await t.days(1);
    expect(await t.exists()).toBe(false);
    expect([t.fake.volumes.size, t.subjects().at(-1)]).toEqual([0, "Your cloud host was deleted"]);
  });

  it("a new package ends the count, even on the last day", async () => {
    const t = await ended();
    await t.days(29);
    await t.buy({ hostId: t.host });
    await t.days(5);
    expect(await t.exists()).toBe(true);
  });

  it("nothing is deleted without both warnings, nor when only the hours ran out, nor without Stripe", async () => {
    const off = await ended({ EMAIL_ENABLED: "0" });
    await off.days(40);
    expect(await off.exists()).toBe(true);
    const free = await ended();
    free.w.env.STRIPE_SECRET_KEY = "";
    await free.days(40);
    expect(await free.exists()).toBe(true);
    const t = await world({ CLOUD_PACKAGES: "standard=2000:1:4:2:500:3000" });
    const { sub, host } = await t.buy({ autoAdd: false });
    await t.beat();
    await t.run(60);
    expect((await t.host(host)).held).toBe("hours");
    t.stripe.subs.get(sub)!.end += 60 * 86_400;
    await t.event("invoice.paid", { subscription: sub });
    await t.days(40);
    expect((await t.host(host)).state).toBe("asleep");
  });
});

it("malformed packages are an error, never a free host", () => {
  for (const bad of ["standard=20", "huge=2000:150:4:50:500:5500", "standard=2000:150:0:50:500:5500", "standard=2000:150:4:50:500:1000"]) {
    expect(() => termsFrom({ CLOUD_PACKAGES: bad } as Env)).toThrow("CLOUD_PACKAGES is malformed");
  }
  expect(termsFrom({} as Env)).toEqual({});
  expect(termsFrom({ CLOUD_PACKAGES: PACKAGES } as Env).large).toEqual({ monthCents: 3500, hours: 150, agents: 8, addHours: 50, addCents: 1000, maxCents: 10500 });
});
