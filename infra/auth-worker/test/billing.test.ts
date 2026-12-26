import { describe, expect, it } from "vite-plus/test";
import { cloudTick } from "../src/cloud/hosts.js";
import { signedByStripe } from "../src/cloud/stripe.js";
import type { Env } from "../src/env.js";
import { fakeCloud } from "./fake-cloud.js";
import { claims, setup } from "./harness.js";

const SECRET = "whsec_test";
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sign = async (body: string, at: number, secret = SECRET) => {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${at}.${body}`)));
};

type Billing = { on: boolean; canPay: boolean; balanceCents: number; entries: { kind: string; cents: number }[] };

const world = async (env: Partial<Env> = {}) => {
  const w = await setup({ CLOUD_IMAGE: "registry.example.test/host:1", CLOUD_PRICES: "standard=20,large=40,disk=17", STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: SECRET, ...env });
  const fake = fakeCloud({ billedUnitS: 3600 });
  w.cloud.provider = fake.provider;
  const forms: { url: string; auth: string; form: URLSearchParams }[] = [];
  w.fakes.stripe = async (url, init) => {
    forms.push({ url, auth: (init.headers as Record<string, string>).authorization!, form: new URLSearchParams(String(init.body)) });
    return Response.json({ id: "cs_1", url: "https://checkout.stripe.com/c/pay/cs_1" });
  };
  const user = async (sub: string, email: string) => {
    const mint = async () => (await w.tokensFor({ sub, email, email_verified: true })).access_token;
    const id = claims(await mint()).sub as string;
    const api = async (path: string, method = "GET", body?: unknown) =>
      w.call(path, { method, headers: { authorization: `Bearer ${await mint()}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { id, email, api, billing: async (q = "") => (await (await api(`/cloud/billing${q}`)).json()) as Billing };
  };
  type User = Awaited<ReturnType<typeof user>>;
  const ada = await user("g-ada", "ada@example.com");
  w.mail.length = 0;
  const event = async (type: string, object: unknown, over: { at?: number; secret?: string } = {}) => {
    const body = JSON.stringify({ id: "evt_1", type, data: { object } });
    const at = over.at ?? w.nowS();
    return w.call("/stripe/webhook", { method: "POST", headers: { "stripe-signature": `t=${at},v1=${await sign(body, at, over.secret)},v0=00` }, body });
  };
  const session = (who: User, cents: number, payment: string, over: Record<string, unknown> = {}) => ({
    payment_status: "paid",
    payment_intent: payment,
    currency: "usd",
    amount_subtotal: cents,
    amount_total: cents,
    metadata: { aftermath: "cloud_balance", owner_kind: "account", owner_id: who.id, account_id: who.id },
    ...over,
  });
  const pay = (who: User, cents: number, payment = "pi_1") => event("checkout.session.completed", session(who, cents, payment));
  const beat = (n = 0, active = true) =>
    w.call("/cloud/host/heartbeat", { method: "POST", headers: { authorization: `Bearer ${fake.specs()[n]!.secret.AFTERMATH_CONTROL_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ active }) });
  const create = async (who: User = ada, body: Record<string, unknown> = {}) => {
    const res = await who.api("/cloud/hosts", "POST", { name: "Box", ...body });
    return { res, id: ((await res.clone().json()) as { host?: { hostId: string } }).host?.hostId ?? "" };
  };
  const state = async (id: string) => ((await (await ada.api(`/cloud/hosts/${id}`)).json()) as { host: { state: string } }).host.state;
  /** Time passes as it does: a busy host's report and a cron run every 5 minutes. */
  const run = async (minutes: number, busy = true) => {
    for (let i = 0; i < minutes; i += 5) {
      w.advance(5 * 60);
      if (busy && fake.servers.size > 0) await beat();
      await cloudTick(w.env, fake.provider, w.nowS());
    }
  };
  return { w, fake, forms, ada, user, event, session, pay, beat, create, state, run };
};

describe("paying into the balance", () => {
  it("opens a Stripe payment page for the amount; opening or finishing the page adds nothing by itself", async () => {
    const t = await world({ STRIPE_TAX: "managed", STRIPE_TAX_CODE: "txcd_1" });
    expect(await (await t.ada.api("/cloud/billing/checkout", "POST", { cents: 5000 })).json()).toEqual({ url: "https://checkout.stripe.com/c/pay/cs_1" });
    const { url, auth, form } = t.forms[0]!;
    expect([url, auth]).toEqual(["https://api.stripe.com/v1/checkout/sessions", "Bearer sk_test_x"]);
    expect(Object.fromEntries(form)).toMatchObject({
      mode: "payment",
      "line_items[0][price_data][unit_amount]": "5000",
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][tax_behavior]": "exclusive",
      "line_items[0][price_data][product_data][tax_code]": "txcd_1",
      "managed_payments[enabled]": "true",
      "metadata[owner_id]": t.ada.id,
      customer_email: "ada@example.com",
    });
    expect(await (await t.w.call("/cloud/billing/done?result=paid")).text()).toContain("Payment received");
    expect(await t.ada.billing()).toMatchObject({ on: true, canPay: true, balanceCents: 0, entries: [] });
    for (const cents of [1999, 50_001, 2000.5, "2000", undefined]) expect((await t.ada.api("/cloud/billing/checkout", "POST", { cents })).status).toBe(400);
    expect((await t.w.call("/cloud/billing/checkout", { method: "POST" })).status).toBe(401);
  });

  it("only a webhook Stripe signed adds money, once however often it comes; tax is not balance", async () => {
    const t = await world();
    const paid = t.session(t.ada, 2000, "pi_1", { amount_total: 2400 });
    expect((await t.event("checkout.session.completed", paid, { secret: "whsec_other" })).status).toBe(400);
    expect((await t.event("checkout.session.completed", paid, { at: t.w.nowS() - 301 })).status).toBe(400);
    expect((await t.w.call("/stripe/webhook", { method: "POST", body: "{}" })).status).toBe(400);
    expect((await t.ada.billing()).balanceCents).toBe(0);
    for (let i = 0; i < 2; i++) expect((await t.event("checkout.session.completed", paid)).status).toBe(200);
    expect(await t.ada.billing()).toMatchObject({ balanceCents: 2000, entries: [{ kind: "topup", cents: 2000 }] });
    // Not paid yet (a bank debit): nothing until it is. Someone else's sale in the same Stripe account: nothing.
    const slow = t.session(t.ada, 3000, "pi_2");
    await t.event("checkout.session.completed", { ...slow, payment_status: "unpaid" });
    await t.event("checkout.session.completed", { ...slow, payment_intent: "pi_x", metadata: {} });
    expect((await t.ada.billing()).balanceCents).toBe(2000);
    await t.event("checkout.session.async_payment_succeeded", slow);
    expect((await t.ada.billing()).balanceCents).toBe(5000);
  });

  it("accepts either signature while the secret is rolled, and no other scheme", async () => {
    const good = await sign("{}", 1000);
    expect(await signedByStripe(`t=1000,v1=${"0".repeat(64)},v1=${good}`, "{}", SECRET, 1000)).toBe(true);
    expect(await signedByStripe(`t=1000,v0=${good}`, "{}", SECRET, 1000)).toBe(false);
    expect(await signedByStripe(`t=1000,v1=${good}`, "{} ", SECRET, 1000)).toBe(false);
    expect(await signedByStripe(`t=1000,v1=${good.slice(2)}`, "{}", SECRET, 1000)).toBe(false);
    expect(await signedByStripe(null, "{}", SECRET, 1000)).toBe(false);
  });

  it("a refund takes back its share, whatever order Stripe says it in; a dispute takes all until it is won", async () => {
    const t = await world();
    await t.event("checkout.session.completed", t.session(t.ada, 2000, "pi_1", { amount_total: 2400 }));
    await t.event("charge.refunded", { payment_intent: "pi_1", amount_refunded: 2400 });
    await t.event("charge.refunded", { payment_intent: "pi_1", amount_refunded: 1200 });
    expect((await t.ada.billing()).balanceCents).toBe(0);
    await t.event("charge.refunded", { payment_intent: "pi_unknown", amount_refunded: 9999 });
    await t.pay(t.ada, 5000, "pi_2");
    await t.event("charge.dispute.created", { id: "dp_1", payment_intent: "pi_2", amount: 5000, status: "needs_response" });
    expect((await t.ada.billing()).balanceCents).toBe(0);
    await t.event("charge.dispute.closed", { id: "dp_1", payment_intent: "pi_2", amount: 5000, status: "won" });
    await t.event("charge.dispute.created", { id: "dp_1", payment_intent: "pi_2", amount: 5000, status: "needs_response" });
    expect((await t.ada.billing()).balanceCents).toBe(5000);
  });

  it("a refund or dispute that comes before its payment still counts once the payment is here", async () => {
    const t = await world();
    await t.event("charge.refunded", { payment_intent: "pi_1", amount_refunded: 5000 });
    await t.event("charge.dispute.created", { id: "dp_2", payment_intent: "pi_2", amount: 2000, status: "needs_response" });
    expect(await t.ada.billing()).toMatchObject({ balanceCents: 0, entries: [] });
    await t.pay(t.ada, 5000, "pi_1");
    await t.pay(t.ada, 2000, "pi_2");
    expect((await t.ada.billing()).balanceCents).toBe(0);
    await t.event("charge.dispute.closed", { id: "dp_2", payment_intent: "pi_2", amount: 2000, status: "won" });
    expect((await t.ada.billing()).balanceCents).toBe(2000);
  });

  it("a refund and a dispute of one payment take back what each is about, never more than was paid", async () => {
    const t = await world();
    await t.pay(t.ada, 3000, "pi_0");
    await t.pay(t.ada, 5000, "pi_1");
    await t.event("charge.refunded", { payment_intent: "pi_1", amount_refunded: 2500 });
    await t.event("charge.dispute.created", { id: "dp_1", payment_intent: "pi_1", amount: 2000, status: "needs_response" });
    expect((await t.ada.billing()).balanceCents).toBe(3500);
    await t.event("charge.dispute.created", { id: "dp_2", payment_intent: "pi_1", amount: 5000, status: "needs_response" });
    expect((await t.ada.billing()).balanceCents).toBe(3000);
  });

  it("the welcome credit comes with an account's first payment only", async () => {
    const t = await world({ CLOUD_WELCOME_CENTS: "300" });
    await t.pay(t.ada, 2000, "pi_1");
    await t.pay(t.ada, 2000, "pi_1");
    await t.pay(t.ada, 2000, "pi_2");
    expect((await t.ada.billing()).balanceCents).toBe(4300);
  });

  it("a team's balance is its own: members see it, only those with billing pay", async () => {
    const t = await world();
    const bob = await t.user("g-bob", "bob@example.com");
    const team = ((await (await t.ada.api("/cloud/teams", "POST", { name: "Lab" })).json()) as { team: { teamId: string } }).team.teamId;
    await t.ada.api(`/cloud/teams/${team}/members/${bob.id}`, "PUT", { role: "member" });
    expect((await bob.api(`/cloud/billing?teamId=${team}`)).status).toBe(403);
    await bob.api(`/cloud/teams/${team}/join`, "POST");
    await t.event("checkout.session.completed", t.session(t.ada, 2000, "pi_1", { metadata: { aftermath: "cloud_balance", owner_kind: "team", owner_id: team, account_id: t.ada.id } }));
    expect(await bob.billing(`?teamId=${team}`)).toMatchObject({ balanceCents: 2000, canPay: false, teamName: "Lab" });
    expect((await t.ada.billing()).balanceCents).toBe(0);
    expect((await bob.api("/cloud/billing/checkout", "POST", { teamId: team, cents: 2000 })).status).toBe(403);
    expect((await t.ada.api("/cloud/billing/checkout", "POST", { teamId: team, cents: 2000 })).status).toBe(200);
  });
});

describe("a host runs as long as the balance covers it", () => {
  it("is not made or woken without an hour's balance; a deployment without Stripe asks for none", async () => {
    const t = await world();
    const refused = await t.create();
    expect(refused.res.status).toBe(402);
    expect(await refused.res.json()).toMatchObject({ error: "balance_empty" });
    expect(t.fake.calls).toEqual([]);
    expect((await (await world({ STRIPE_SECRET_KEY: "" })).create()).res.status).toBe(202);
  });

  it("sleeps at the end of the last hour it can pay, busy or not; says so by email, once; money wakes it", async () => {
    const t = await world();
    await t.pay(t.ada, 2000);
    // Leaves 97 cents: a day of disk and four hours.
    t.w.sqlite.prepare("INSERT INTO cloud_credits (id, owner_kind, owner_id, kind, cents, at) VALUES ('x', 'account', ?, 'refund', -1903, 0)").run(t.ada.id);
    const { id } = await t.create();
    await t.beat();
    await t.run(3 * 60 + 45);
    expect(await t.state(id)).toBe("running");
    expect((await t.ada.billing()).balanceCents).toBe(0);
    expect(t.w.mail.map((m) => m.subject)).toEqual(["Your Aftermath cloud balance is low"]);
    await t.run(10);
    expect(await t.state(id)).toBe("asleep");
    expect(t.fake.volumes.size).toBe(1);
    expect(t.w.mail.map((m) => [m.to, m.subject])).toEqual([
      ["ada@example.com", "Your Aftermath cloud balance is low"],
      ["ada@example.com", "Your Aftermath cloud machine went to sleep"],
    ]);

    // Asleep with nothing left: a kept disk makes no debt, and nothing wakes it.
    await t.run(24 * 60);
    expect((await t.ada.billing()).balanceCents).toBe(0);
    expect((await t.ada.api(`/cloud/hosts/${id}/wake`, "POST")).status).toBe(402);
    expect(t.w.mail).toHaveLength(2);

    await t.pay(t.ada, 2000, "pi_2");
    expect((await t.ada.api(`/cloud/hosts/${id}/wake`, "POST")).status).toBe(200);
    await t.beat();
    await t.run(5);
    expect(await t.state(id)).toBe("running");
  });

  describe("with the balance used up", () => {
    const broke = async (env: Partial<Env> = {}) => {
      const t = await world(env);
      await t.pay(t.ada, 2000);
      const { id } = await t.create();
      await t.beat();
      await t.ada.api(`/cloud/hosts/${id}/sleep`, "POST");
      t.w.sqlite.prepare("INSERT INTO cloud_credits (id, owner_kind, owner_id, kind, cents, at) VALUES ('x', 'account', ?, 'refund', -2000, 0)").run(t.ada.id);
      /** Days pass, a cron run at each hour. */
      const days = async (n: number) => {
        for (let h = 0; h < n * 24; h++) {
          t.w.advance(3600);
          await cloudTick(t.w.env, t.fake.provider, t.w.nowS());
        }
      };
      await cloudTick(t.w.env, t.fake.provider, t.w.nowS());
      return { ...t, id, days, subjects: () => t.w.mail.map((m) => m.subject), exists: async () => (await t.ada.api(`/cloud/hosts/${id}`)).status === 200 };
    };

    it("a sleeping host is deleted after 30 days, with an email a week and a day before", async () => {
      const t = await broke();
      await t.days(22);
      expect(t.subjects()).toEqual([]);
      await t.days(1);
      expect(t.subjects()).toEqual(["Your Aftermath cloud machine will be deleted on January 10, 2027"]);
      await t.days(6);
      expect(t.subjects()).toHaveLength(2);
      expect(t.subjects()[1]).toBe(t.subjects()[0]);
      expect(await t.exists()).toBe(true);
      await t.days(1);
      expect(await t.exists()).toBe(false);
      expect([t.fake.volumes.size, t.subjects().at(-1)]).toEqual([0, "Your Aftermath cloud machine was deleted"]);
    });

    it("any payment ends the count, even on the last day; the next one starts from the beginning", async () => {
      const t = await broke();
      await t.days(29);
      await t.pay(t.ada, 2000, "pi_2");
      await t.days(2);
      expect(await t.exists()).toBe(true);
      t.w.sqlite.prepare("INSERT INTO cloud_credits (id, owner_kind, owner_id, kind, cents, at) VALUES ('y', 'account', ?, 'refund', -2000, 0)").run(t.ada.id);
      await t.days(20);
      expect([await t.exists(), t.subjects().length]).toEqual([true, 2]);
    });

    it("nothing is deleted without both warnings: not without email, and a refused one moves the date", async () => {
      const off = await broke({ EMAIL_ENABLED: "0" });
      await off.days(60);
      expect(await off.exists()).toBe(true);
      const t = await broke();
      const send = t.w.env.EMAIL!.send;
      t.w.env.EMAIL!.send = async () => {
        throw new Error("no");
      };
      await t.days(40);
      expect(await t.exists()).toBe(true);
      t.w.env.EMAIL!.send = send;
      await t.days(6);
      expect([await t.exists(), t.subjects()[0]]).toEqual([true, "Your Aftermath cloud machine will be deleted on January 27, 2027"]);
      await t.days(2);
      expect(await t.exists()).toBe(false);
    });

    it("a deployment that takes no payments deletes nothing", async () => {
      const free = await broke({ STRIPE_SECRET_KEY: "" });
      await free.days(60);
      expect(await free.exists()).toBe(true);
    });
  });

  it("what ran while hosts were free is never owed once Stripe is set up", async () => {
    const t = await world({ STRIPE_SECRET_KEY: "" });
    await t.create();
    await t.beat();
    await t.run(5 * 60);
    t.w.env.STRIPE_SECRET_KEY = "sk_test_x";
    expect(await t.ada.billing()).toMatchObject({ on: true, balanceCents: 0 });
  });

  /** A balance of exactly `cents`. */
  const leave = (t: Awaited<ReturnType<typeof world>>, cents: number) => {
    const paid = Number((t.w.sqlite.prepare("SELECT (SELECT COALESCE(SUM(cents), 0) FROM cloud_credits) - (SELECT COALESCE(SUM(cents), 0) FROM cloud_hours) - (SELECT COALESCE(SUM(cents), 0) FROM cloud_disk_days) AS n").get() as { n: number }).n);
    t.w.sqlite.prepare("INSERT INTO cloud_credits (id, owner_kind, owner_id, kind, cents, at) VALUES (?, 'account', ?, 'refund', ?, 0)").run(`set-${cents}-${paid}`, t.ada.id, cents - paid);
  };

  it("one hour's balance starts one host, not several at once", async () => {
    const t = await world({ CLOUD_PRICES: "standard=20" });
    await t.pay(t.ada, 2000);
    const ids = [await t.create(), await t.create()].map((h) => h.id);
    for (const n of [0, 1]) await t.beat(n);
    for (const id of ids) await t.ada.api(`/cloud/hosts/${id}/sleep`, "POST");
    t.w.advance(60);
    leave(t, 20);
    const wakes = [];
    for (const id of ids) wakes.push((await t.ada.api(`/cloud/hosts/${id}/wake`, "POST")).status);
    expect(wakes).toEqual([200, 402]);
    // Up, its hour not counted by the cron yet: still spent.
    await t.beat(0);
    expect((await t.ada.api(`/cloud/hosts/${ids[1]}/wake`, "POST")).status).toBe(402);
    expect((await t.ada.billing()).balanceCents).toBe(0);
  });

  it("a stop the provider refused at the end of the hour is tried again at the next tick", async () => {
    const t = await world({ CLOUD_PRICES: "standard=20" });
    await t.pay(t.ada, 2000);
    const { id } = await t.create();
    await t.beat();
    await t.run(5);
    leave(t, 0);
    t.fake.failing.add("stop");
    await t.run(60);
    expect(await t.state(id)).toBe("running");
    t.fake.failing.delete("stop");
    await t.run(5);
    expect(await t.state(id)).toBe("asleep");
  });

  it("a host at its monthly cap needs a balance again for the hour that starts the next month", async () => {
    const t = await world({ CLOUD_PRICES: "standard=20:20" });
    await t.pay(t.ada, 2000);
    // Up from 23:05 on the last day of the year.
    t.w.advance((Date.UTC(2026, 11, 31, 23, 5) - Date.UTC(2026, 11, 11, 12)) / 1000);
    const { id } = await t.create();
    await t.beat();
    await t.run(5);
    leave(t, 0);
    await t.run(50);
    expect(await t.state(id)).toBe("asleep");
    expect((await t.ada.billing()).balanceCents).toBe(0);
  });

  it("an idle host updated midway through its hour sleeps before its owner pays for another", async () => {
    const t = await world({ CLOUD_PRICES: "standard=20" });
    await t.pay(t.ada, 2000);
    const { id } = await t.create();
    await t.beat();
    await t.run(30);
    t.w.env.CLOUD_IMAGE = "registry.example.test/host:2";
    await t.ada.api(`/cloud/hosts/${id}`, "PATCH", { idleMinutes: 5 });
    await t.ada.api(`/cloud/hosts/${id}/update`, "POST");
    await t.beat(0, false);
    for (let i = 0; i < 4; i++) {
      t.w.advance(300);
      await t.beat(0, false);
      await cloudTick(t.w.env, t.fake.provider, t.w.nowS());
    }
    expect(await t.state(id)).toBe("asleep");
    expect((await t.ada.billing()).balanceCents).toBe(1980);
  });

  it("a schedule the balance can't cover is skipped with one email, and runs again once paid", async () => {
    const t = await world({ CLOUD_PRICES: "standard=20" });
    await t.pay(t.ada, 2000);
    const { id } = await t.create();
    const token = t.fake.specs()[0]!.secret.AFTERMATH_CONTROL_TOKEN;
    const at = t.w.nowS() + 7200;
    await t.w.call("/cloud/host/heartbeat", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ active: false, nextWakeAt: at }) });
    await t.ada.api(`/cloud/hosts/${id}/sleep`, "POST");
    leave(t, 10);
    await t.run(125, false);
    await t.run(10, false);
    expect(await t.state(id)).toBe("asleep");
    expect(t.w.mail.map((m) => m.subject)).toEqual(["A scheduled run on your Aftermath cloud machine was skipped"]);
    await t.pay(t.ada, 2000, "pi_2");
    await t.run(5, false);
    expect(await t.state(id)).toBe("waking");
  });

  it("two hosts share a balance: the one it no longer covers sleeps", async () => {
    const t = await world({ CLOUD_PRICES: "standard=20" });
    await t.pay(t.ada, 2000);
    t.w.sqlite.prepare("INSERT INTO cloud_credits (id, owner_kind, owner_id, kind, cents, at) VALUES ('x', 'account', ?, 'refund', -1940, 0)").run(t.ada.id);
    const a = await t.create();
    const b = await t.create();
    for (const n of [0, 1]) await t.beat(n);
    for (let i = 0; i < 11; i++) {
      t.w.advance(300);
      for (const n of [0, 1]) await t.beat(n);
      await cloudTick(t.w.env, t.fake.provider, t.w.nowS());
    }
    expect([await t.state(a.id), await t.state(b.id)].sort()).toEqual(["asleep", "running"]);
  });

  it("keeping the disk costs a day at a time, awake or asleep, until the host is removed", async () => {
    const t = await world();
    await t.pay(t.ada, 5000);
    const { id } = await t.create();
    await t.beat();
    await t.ada.api(`/cloud/hosts/${id}/sleep`, "POST");
    for (let day = 0; day < 3; day++) {
      await cloudTick(t.w.env, t.fake.provider, t.w.nowS());
      await cloudTick(t.w.env, t.fake.provider, t.w.nowS());
      t.w.advance(86_400);
    }
    // One started hour and three days.
    expect((await t.ada.billing()).balanceCents).toBe(5000 - 20 - 3 * 17);
    await t.ada.api(`/cloud/hosts/${id}`, "DELETE");
    await cloudTick(t.w.env, t.fake.provider, t.w.nowS());
    const { charges } = (await (await t.ada.api("/cloud/usage?from=2026-01-01")).json()) as { charges: { cents: number; hosts: unknown[] } };
    expect(charges).toMatchObject({ cents: 71, hosts: [{ hostId: id, hours: 1, hourCents: 20, diskCents: 51 }] });
  });
});

describe("automatic top-up", () => {
  /** Turned on with a $20 payment and a $`month` limit; `answers` are Stripe's to each charge, the last one repeating. */
  const on = async (month = 10_000, answers: (() => Response | Promise<Response>)[] = []) => {
    const t = await world({ CLOUD_PRICES: "standard=20" });
    const calls: { path: string; key: string | undefined; form: URLSearchParams }[] = [];
    let charges = 0;
    t.w.fakes.stripe = async (url, init) => {
      const path = url.replace("https://api.stripe.com/v1", "");
      const form = new URLSearchParams(String(init.body ?? ""));
      calls.push({ path, key: (init.headers as Record<string, string>)["idempotency-key"], form });
      if (path === "/checkout/sessions") return Response.json({ url: "https://checkout.stripe.com/c/pay/cs_1" });
      if (path === "/payment_intents/pi_1") return Response.json({ id: "pi_1", payment_method: "pm_1" });
      if (path !== "/payment_intents") return Response.json({});
      const answer = answers[Math.min(charges++, answers.length - 1)];
      if (answer !== undefined) return answer();
      return Response.json(intent(form, `pi_auto_${charges}`));
    };
    const intent = (form: URLSearchParams, id: string) => ({
      id,
      status: "succeeded",
      currency: "usd",
      amount_received: Number(form.get("amount")),
      metadata: Object.fromEntries([...form].flatMap(([k, v]) => (k.startsWith("metadata[") ? [[k.slice(9, -1), v]] : []))),
    });
    expect((await t.ada.api("/cloud/billing/checkout", "POST", { cents: 2000, autoMonthCents: month })).status).toBe(200);
    const asked = calls[0]!.form;
    const first = t.session(t.ada, 2000, "pi_1", { customer: "cus_1", metadata: { aftermath: "cloud_balance", owner_kind: "account", owner_id: t.ada.id, account_id: t.ada.id, auto_month_cents: asked.get("metadata[auto_month_cents]") } });
    expect((await t.event("checkout.session.completed", first)).status).toBe(200);
    const tick = () => cloudTick(t.w.env, t.fake.provider, t.w.nowS(), t.w.fakes.stripe as typeof fetch);
    const spend = (cents: number) => void t.w.sqlite.prepare("INSERT INTO cloud_credits (id, owner_kind, owner_id, kind, cents, at) VALUES (?, 'account', ?, 'refund', ?, 0)").run(`spent-${Math.random()}`, t.ada.id, -cents);
    const auto = async () => ((await t.ada.billing()) as unknown as { auto: { cents: number; monthCents: number | null } | null }).auto;
    const charged = () => calls.filter((c) => c.path === "/payment_intents");
    return { ...t, calls, asked, first, intent, tick, spend, auto, charged };
  };

  it("is turned on by a payment that saves the card, and charges it once the balance is low", async () => {
    const t = await on();
    expect(Object.fromEntries(t.asked)).toMatchObject({ customer_creation: "always", "payment_intent_data[setup_future_usage]": "off_session", "payment_method_types[0]": "card" });
    expect(await t.auto()).toEqual({ cents: 2000, monthCents: 10_000 });
    t.spend(1950);
    await t.tick();
    expect(t.charged()).toHaveLength(0); // No machine: nothing uses the balance.
    t.spend(-1950);
    await t.create();
    await t.beat();
    await t.tick();
    expect(t.charged()).toHaveLength(0);
    t.spend(1900);
    await t.tick();
    expect(Object.fromEntries(t.charged()[0]!.form)).toMatchObject({ amount: "2000", customer: "cus_1", payment_method: "pm_1", off_session: "true", confirm: "true", receipt_email: "ada@example.com" });
    expect((await t.ada.billing()).balanceCents).toBe(2080);
    // The webhook says the same payment again; the next run finds enough.
    await t.event("payment_intent.succeeded", t.intent(t.charged()[0]!.form, "pi_auto_1"));
    await t.tick();
    expect((await t.ada.billing()).balanceCents).toBe(2080);
    expect(t.charged()).toHaveLength(1);
    expect(t.w.mail).toEqual([]);
    // Refunded like any other payment.
    await t.event("charge.refunded", { payment_intent: "pi_auto_1", amount_refunded: 2000 });
    expect((await t.ada.billing()).balanceCents).toBe(80);
  });

  it("stops at the monthly limit, says the balance is low, and goes on in the next month", async () => {
    const t = await on(2000);
    await t.create();
    await t.beat();
    t.spend(1930);
    await t.tick();
    t.spend(2000);
    await t.tick();
    expect(t.charged()).toHaveLength(1);
    expect(t.w.mail.map((m) => m.subject)).toEqual(["Your Aftermath cloud balance is low"]);
    expect((await t.ada.api("/cloud/billing/auto", "PUT", { monthCents: 4000 })).status).toBe(200);
    await t.tick();
    expect(t.charged()).toHaveLength(2);
    t.spend(2000);
    await t.tick();
    expect(t.charged()).toHaveLength(2);
    t.w.advance(31 * 86_400);
    await t.tick();
    expect(t.charged()).toHaveLength(3);
  });

  it("a declined card turns it off with one email, and the card is forgotten", async () => {
    const t = await on(10_000, [() => Response.json({ error: { type: "card_error", code: "card_declined" } }, { status: 402 })]);
    await t.create();
    await t.beat();
    t.spend(1980);
    await t.tick();
    await t.tick();
    expect(t.charged()).toHaveLength(1);
    expect(t.calls.at(-1)!.path).toBe("/payment_methods/pm_1/detach");
    expect(await t.auto()).toEqual({ cents: 2000, monthCents: null });
    expect(t.w.mail.map((m) => m.subject)).toContain("Automatic top-up of your Aftermath cloud balance is off");
    // Stripe sending the first payment's event again does not turn it back on.
    await t.event("checkout.session.completed", t.first);
    expect((await t.auto())!.monthCents).toBeNull();
  });

  it("an answer that got lost is asked for again with the same key, never charged anew", async () => {
    const t: Awaited<ReturnType<typeof on>> = await on(10_000, [() => Promise.reject(new Error("cut off")), () => new Response("busy", { status: 503 }), () => Response.json(t.intent(t.charged()[0]!.form, "pi_auto_1"))]);
    await t.create();
    await t.beat();
    t.spend(1950);
    for (let i = 0; i < 4; i++) await t.tick();
    expect(t.charged()).toHaveLength(3);
    expect(new Set(t.charged().map((c) => c.key)).size).toBe(1);
    expect((await t.ada.billing()).balanceCents).toBe(2030);
  });

  it("a charge nobody could say the outcome of for a day turns it off instead of charging again", async () => {
    const t = await on(10_000, [() => new Response("busy", { status: 503 })]);
    await t.create();
    await t.beat();
    t.spend(1950);
    await t.tick();
    t.w.advance(24 * 3600);
    await t.tick();
    expect(t.charged()).toHaveLength(1);
    expect((await t.auto())!.monthCents).toBeNull();
  });

  it("off forgets the card; limits are checked; not offered where Stripe works out tax", async () => {
    const t = await on();
    expect((await t.ada.api("/cloud/billing/auto", "PUT", { monthCents: 100 })).status).toBe(400);
    expect((await t.ada.api("/cloud/billing/auto", "PUT", { monthCents: null })).status).toBe(200);
    expect(t.calls.at(-1)!.path).toBe("/payment_methods/pm_1/detach");
    expect((await t.ada.api("/cloud/billing/auto", "PUT", { monthCents: 5000 })).status).toBe(409);
    t.w.env.STRIPE_TAX = "automatic";
    expect(await t.auto()).toBeNull();
    expect((await t.ada.api("/cloud/billing/checkout", "POST", { cents: 2000, autoMonthCents: 5000 })).status).toBe(400);
  });

  it("whoever may no longer pay for the team is not charged for it", async () => {
    const t = await on();
    const team = ((await (await t.ada.api("/cloud/teams", "POST", { name: "Lab" })).json()) as { team: { teamId: string } }).team.teamId;
    const bob = await t.user("g-bob", "bob@example.com");
    t.w.sqlite.prepare("UPDATE cloud_auto_topups SET owner_kind = 'team', owner_id = ?, account_id = ?").run(team, bob.id);
    await t.tick();
    expect(t.charged()).toHaveLength(0);
    expect(t.w.sqlite.prepare("SELECT * FROM cloud_auto_topups").all()).toEqual([]);
  });
});
