/**
 * Stripe in memory, as much of it as the Worker asks for: subscriptions, one-off charges, payment
 * pages. Every call is kept; `card` says how the card answers.
 */
type Json = Record<string, unknown>;

export const fakeStripe = (nowS: () => number) => {
  const calls: { method: string; path: string; key: string | undefined; auth: string; form: Record<string, string> }[] = [];
  const subs = new Map<string, Json & { status: string; start: number; end: number; cancel: boolean; card: string; cents: number; metadata: Json }>();
  const products = new Set<string>();
  const intents = new Map<string, Json>();
  const disputes = new Map<string, Json>();
  const refunds: string[] = [];
  /** Payment pages: `open` until they are paid or closed. */
  const pages = new Map<string, "open" | "paid" | "expired">();
  const state = {
    /** `lost`: Stripe charged, but its answer never came. */
    card: "ok" as "ok" | "declined" | "confirm" | "busy" | "lost",
    pages: true,
    down: false,
  };
  /** Invoices by the payment that paid them. */
  const invoices = new Map<string, string>();
  const shape = (id: string) => {
    const s = subs.get(id)!;
    return {
      id,
      status: s.status,
      customer: "cus_1",
      cancel_at_period_end: s.cancel,
      default_payment_method: { id: s.card, card: { last4: s.card === "pm_1" ? "4242" : "1881" } },
      latest_invoice: `in_${id}`,
      metadata: s.metadata,
      items: { data: [{ id: `si_${id}`, current_period_start: s.start, current_period_end: s.end }] },
    };
  };
  const refuse = (status: number, code: string) => Response.json({ error: { code } }, { status });
  const answer = async (url: string, init: RequestInit): Promise<Response> => {
    const path = url.replace("https://api.stripe.com/v1", "");
    const headers = init.headers as Record<string, string>;
    const form = Object.fromEntries(new URLSearchParams(String(init.body ?? "")));
    const method = init.method ?? "GET";
    const key = headers["idempotency-key"];
    calls.push({ method, path, key, auth: headers.authorization!, form });
    if (state.down) return new Response("busy", { status: 503 });
    if (path === "/checkout/sessions") {
      if (!state.pages) return refuse(500, "api_error");
      const id = `cs_${calls.length}`;
      pages.set(id, "open");
      return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
    }
    const expire = /^\/checkout\/sessions\/(.+)\/expire$/.exec(path);
    if (expire !== null) {
      if (pages.get(expire[1]!) !== "open") return refuse(400, "invalid_request");
      pages.set(expire[1]!, "expired");
      return Response.json({ id: expire[1], status: "expired" });
    }
    if (path.startsWith("/disputes/")) return Response.json(disputes.get(path.slice("/disputes/".length)) ?? {});
    if (path === "/refunds") {
      refunds.push(form.payment_intent!);
      return Response.json({ id: "re_1" });
    }
    if (path === "/payment_intents") {
      if (state.card === "busy") return new Response("busy", { status: 503 });
      if (state.card === "declined") return refuse(402, "card_declined");
      if (state.card === "confirm") return refuse(402, "authentication_required");
      const made = intents.get(key!) ?? { id: `pi_${intents.size + 1}`, status: "succeeded", amount_received: Number(form.amount) };
      intents.set(key!, made);
      if (state.card === "lost") throw new Error("connection cut off");
      return Response.json(made);
    }
    if (path === "/products") {
      if (products.has(form.id!)) return refuse(400, "resource_already_exists");
      products.add(form.id!);
      return Response.json({ id: form.id });
    }
    if (path.startsWith("/setup_intents/")) return Response.json({ id: "seti_1", payment_method: "pm_2" });
    if (path.startsWith("/invoice_payments")) {
      const invoice = new URL(url).searchParams.get("invoice");
      if (invoice !== null) return Response.json({ data: [{ payment: { type: "payment_intent", payment_intent: `pi_of_${invoice}` } }] });
      const payment = new URL(url).searchParams.get("payment[payment_intent]")!;
      const sub = invoices.get(payment);
      return Response.json({ data: sub === undefined ? [] : [{ invoice: { id: "in_1", parent: { subscription_details: { subscription: sub } } } }] });
    }
    const pay = /^\/invoices\/in_(.+)\/pay$/.exec(path);
    if (pay !== null) {
      subs.get(pay[1]!)!.status = "active";
      return Response.json({ status: "paid" });
    }
    const m = /^\/subscriptions\/([^?]+)/.exec(path);
    const sub = m === null ? undefined : subs.get(m[1]!);
    if (m === null || sub === undefined) return refuse(404, "resource_missing");
    if (method === "DELETE") {
      if (sub.status === "canceled") return refuse(404, "resource_missing");
      sub.status = "canceled";
    }
    if (method === "POST") {
      if (form.cancel_at_period_end !== undefined) sub.cancel = form.cancel_at_period_end === "true";
      if (form.default_payment_method !== undefined) sub.card = form.default_payment_method;
      if (form["items[0][price_data][unit_amount]"] !== undefined) sub.cents = Number(form["items[0][price_data][unit_amount]"]);
    }
    return Response.json(shape(m[1]!));
  };
  return {
    calls,
    subs,
    intents,
    invoices,
    disputes,
    refunds,
    pages,
    state,
    answer,
    /** What finishing a payment page for a package makes: a paid month from now. */
    subscribe: (id: string, metadata: Json, cents: number, days = 30) =>
      void subs.set(id, { status: "active", start: nowS(), end: nowS() + days * 86_400, cancel: false, card: "pm_1", cents, metadata }),
    /** Another month begins, paid or not. */
    renew: (id: string, status = "active") => {
      const s = subs.get(id)!;
      Object.assign(s, { status, start: s.end, end: s.end + 30 * 86_400 });
    },
    charged: () => calls.filter((c) => c.path === "/payment_intents"),
  };
};
