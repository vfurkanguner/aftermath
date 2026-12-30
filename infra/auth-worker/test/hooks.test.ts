import { describe, expect, it } from "vite-plus/test";
import { cleanup } from "../src/app.js";
import { CALL_BYTES_MAX, CALL_KEPT_S, CALLS_A_MINUTE } from "../src/hooks.js";
import { ISSUER, type ProviderIdentity, setup, START_MS } from "./harness.js";

const HOOKS = "https://hooks.example.test";
const BOB: ProviderIdentity = { sub: "g-bob", email: "bob@example.com", email_verified: true };
type World = Awaited<ReturnType<typeof setup>>;

const api = async (w: World, method: string, path: string, token: string, body?: unknown) => {
  const r = await w.call(path, { method, headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: (await r.json()) as any };
};
const pull = async (w: World, token: string, hooks: string[], done: number[] = []) => (await api(w, "POST", "/hooks/pull", token, { hooks, done })).body;
const send = (w: World, url: string, body: string, headers: Record<string, string>) => w.call(url, { method: "POST", body, headers });

const webhook = async () => {
  const w = await setup({ HOOK_URL: HOOKS });
  const { access_token: token } = await w.tokensFor();
  const { body } = await api(w, "POST", "/hooks", token, { kind: "webhook" });
  return { w, token, ...(body as { id: string; url: string; secret: string }) };
};

describe("webhooks", () => {
  it("keeps a call until the Mac has it", async () => {
    const { w, token, id, url, secret } = await webhook();
    expect(url).toBe(`${HOOKS}/w/${id}`);
    expect((await send(w, url, '{"title":"Crash"}', { authorization: `Bearer ${secret}` })).status).toBe(202);
    const first = await pull(w, token, [id]);
    expect(first.calls).toMatchObject([{ hook: id, body: '{"title":"Crash"}' }]);
    // Not told it arrived: it comes again.
    expect((await pull(w, token, [id])).calls).toHaveLength(1);
    expect((await pull(w, token, [id], [first.calls[0].id])).calls).toHaveLength(0);
  });

  it("takes the secret in each way services send one, and nothing without it", async () => {
    const { w, url, secret } = await webhook();
    expect((await send(w, url, "a", { "x-aftermath-secret": secret })).status).toBe(202);
    expect((await send(w, url, "b", { authorization: `Basic ${btoa(`any:${secret}`)}` })).status).toBe(202);
    for (const headers of [{}, { authorization: "Bearer nope" }, { authorization: "Basic %%%" }]) expect((await send(w, url, "c", headers as Record<string, string>)).status).toBe(401);
    expect((await send(w, `${HOOKS}/w/${"x".repeat(22)}`, "c", { "x-aftermath-secret": secret })).status).toBe(401);
    expect(w.sqlite.prepare("SELECT COUNT(*) AS n FROM hook_calls").get()).toEqual({ n: 2 });
  });

  it("refuses a call that is too large", async () => {
    const { w, url, secret } = await webhook();
    expect((await send(w, url, "x".repeat(CALL_BYTES_MAX + 1), { "x-aftermath-secret": secret })).status).toBe(413);
  });

  it("pauses after too many calls in a minute, until its owner turns it on", async () => {
    const { w, token, id, url, secret } = await webhook();
    const call = async () => (await send(w, url, "x", { "x-aftermath-secret": secret })).status;
    for (let n = 0; n < CALLS_A_MINUTE; n++) expect(await call()).toBe(202);
    expect(await call()).toBe(429);
    w.advance(120);
    expect(await call()).toBe(429);
    expect((await pull(w, token, [id])).paused).toEqual([id]);
    await api(w, "PATCH", `/hooks/${id}`, token, { on: true });
    expect(await call()).toBe(202);
    expect((await pull(w, token, [id])).paused).toEqual([]);
  });

  it("gives a new secret, and the old one stops", async () => {
    const { w, token, id, url, secret } = await webhook();
    const next = (await api(w, "PATCH", `/hooks/${id}`, token, { secret: true })).body.secret as string;
    expect((await send(w, url, "x", { "x-aftermath-secret": secret })).status).toBe(401);
    expect((await send(w, url, "x", { "x-aftermath-secret": next })).status).toBe(202);
  });

  it("is its own account's only", async () => {
    const { w, token, id, url, secret } = await webhook();
    await send(w, url, "x", { "x-aftermath-secret": secret });
    const bob = (await w.tokensFor(BOB)).access_token;
    expect(await pull(w, bob, [id], [1])).toMatchObject({ calls: [], gone: [id] });
    for (const method of ["DELETE", "PATCH"]) expect((await api(w, method, `/hooks/${id}`, bob, { on: true })).status).toBe(404);
    expect((await pull(w, token, [id])).calls).toHaveLength(1);
    expect((await w.call("/hooks/pull", { method: "POST", body: "{}" })).status).toBe(401);
  });

  it("ends with its calls, and old calls are cleaned", async () => {
    const { w, token, id, url, secret } = await webhook();
    await send(w, url, "x", { "x-aftermath-secret": secret });
    await cleanup(w.env, START_MS + (CALL_KEPT_S + 60) * 1000);
    expect((await pull(w, token, [id])).calls).toEqual([]);
    await api(w, "DELETE", `/hooks/${id}`, token);
    expect((await send(w, url, "x", { "x-aftermath-secret": secret })).status).toBe(401);
    expect((await pull(w, token, [id])).gone).toEqual([id]);
  });

  it("has a host that answers nothing else", async () => {
    const { w } = await webhook();
    for (const path of ["/", "/authorize", "/jwks", "/hooks/pull"]) expect((await w.call(`${HOOKS}${path}`)).status).toBe(404);
  });
});

const SIGNING = "slack-signing";
const slackWorld = async () => {
  const w = await setup({ SLACK_CLIENT_ID: "1.2", SLACK_CLIENT_SECRET: "slack-secret", SLACK_SIGNING_SECRET: SIGNING });
  const seen: { method: string; params: URLSearchParams; token: string | null }[] = [];
  const state = { signedOut: false, inSecret: true };
  w.fakes.slack = async (url, init) => {
    const method = url.split("/").at(-1)!;
    const params = new URLSearchParams(String(init.body));
    seen.push({ method, params, token: new Headers(init.headers).get("authorization") });
    if (method === "oauth.v2.access") return Response.json(params.get("code") === "good" ? { ok: true, access_token: "xoxb-1", team: { id: "T1", name: "Acme" }, authed_user: { id: "UADA" } } : { ok: false, error: "invalid_code" });
    if (state.signedOut) return Response.json({ ok: false, error: "token_revoked" });
    if (method === "users.conversations") {
      const secret = { id: "G1", name: "salaries", is_private: true };
      return Response.json({ ok: true, channels: params.get("user") === null ? [{ id: "C1", name: "bugs" }, secret] : state.inSecret ? [secret] : [] });
    }
    if (method === "users.info") return Response.json({ ok: true, user: { profile: { display_name: params.get("user") === "UADA" ? "Ada" : "Mert" } } });
    return Response.json({ ok: true });
  };
  const { access_token: token } = await w.tokensFor();
  const event = async (event: Record<string, unknown>, more: { secret?: string; at?: number } = {}) => {
    const body = JSON.stringify({ type: "event_callback", team_id: "T1", authorizations: [{ user_id: "UBOT" }], event });
    const at = String(more.at ?? w.nowS());
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(more.secret ?? SIGNING), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${at}:${body}`)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    return (await w.call("/slack/events", { method: "POST", body, headers: { "x-slack-request-timestamp": at, "x-slack-signature": `v0=${mac}` } })).status;
  };
  const connect = async () => {
    const { url } = (await api(w, "POST", "/hooks/slack/connect", token)).body as { url: string };
    const slack = new URL(url);
    const state = slack.searchParams.get("state")!;
    const asked = await w.call(`/slack/callback?code=good&state=${encodeURIComponent(state)}`);
    return { slack, state, page: await asked.text(), yes: () => w.form("/slack/callback", { code: "good", state }) };
  };
  return { w, token, seen, state, event, connect };
};
const mention = (more: Record<string, unknown> = {}) => ({ type: "app_mention", channel: "C1", user: "UMERT", ts: "1700000000.000100", text: "<@UBOT> Total is wrong &amp; <https://a.example|here>", ...more });

describe("Slack", () => {
  it("connects only once the person says yes to the account that asked", async () => {
    const { w, token, connect } = await slackWorld();
    expect((await api(w, "GET", "/hooks/slack", token)).body).toEqual({ connected: false });
    const { slack, page, yes } = await connect();
    expect(slack.searchParams.get("redirect_uri")).toBe(`${ISSUER}/slack/callback`);
    expect(page).toContain("ada@example.com");
    expect((await api(w, "GET", "/hooks/slack", token)).body.connected).toBe(false);
    expect((await yes()).headers.get("location")).toBe("/slack/done");
    expect((await api(w, "GET", "/hooks/slack", token)).body).toEqual({ connected: true, workspace: "Acme", channels: [{ id: "C1", name: "bugs" }, { id: "G1", name: "salaries" }] });
    expect(JSON.stringify(w.sqlite.prepare("SELECT * FROM slack_workspaces").all())).not.toContain("xoxb");
  });

  it("refuses a state it did not sign, and one that is old", async () => {
    const { w, connect } = await slackWorld();
    expect((await w.form("/slack/callback", { code: "good", state: "x.y.z" })).status).toBe(400);
    const { yes } = await connect();
    w.advance(16 * 60);
    expect((await yes()).status).toBe(400);
  });

  it("tells a channel's messages to its hooks, once each, and answers in the thread", async () => {
    const { w, token, event, connect, seen } = await slackWorld();
    await (await connect()).yes();
    expect((await api(w, "POST", "/hooks", token, { kind: "slack", channel: "C9" })).status).toBe(409);
    const { id } = (await api(w, "POST", "/hooks", token, { kind: "slack", channel: "C1" })).body as { id: string };
    expect(await event(mention())).toBe(200);
    await event(mention());
    await event(mention({ type: "message", ts: "1700000001.000100" }));
    await event(mention({ channel: "C2", ts: "1700000002.000100" }));
    const { calls } = await pull(w, token, [id]);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0].body)).toEqual({ user: "Mert", mine: false, text: "Total is wrong & here", thread: "1700000000.000100", url: "https://slack.com/archives/C1/p1700000000000100" });
    expect((await api(w, "POST", `/hooks/${id}/reply`, token, { thread: "1700000000.000100", text: "Fixed <!channel>" })).status).toBe(200);
    const reply = seen.at(-1)!;
    expect([reply.method, reply.token, reply.params.get("channel"), reply.params.get("text")]).toEqual(["chat.postMessage", "Bearer xoxb-1", "C1", "Fixed &lt;!channel&gt;"]);
  });

  it("follows every new message when asked, never a bot's, an edit or a reply", async () => {
    const { w, token, event, connect } = await slackWorld();
    await (await connect()).yes();
    const { id } = (await api(w, "POST", "/hooks", token, { kind: "slack", channel: "C1", every: true })).body as { id: string };
    const message = (more: Record<string, unknown>) => event(mention({ type: "message", ...more }));
    await message({ user: "UADA", text: "mine" });
    await message({ ts: "2.1", bot_id: "B1" });
    await message({ ts: "2.2", subtype: "message_changed" });
    await message({ ts: "2.3", thread_ts: "2.0" });
    const { calls } = await pull(w, token, [id]);
    expect(calls.map((c: { body: string }) => JSON.parse(c.body))).toMatchObject([{ user: "Ada", mine: true, text: "mine" }]);
  });

  it("shows a private channel only while the person who connected is in it", async () => {
    const { w, token, event, connect, state } = await slackWorld();
    await (await connect()).yes();
    const { id } = (await api(w, "POST", "/hooks", token, { kind: "slack", channel: "G1" })).body as { id: string };
    await event(mention({ channel: "G1" }));
    expect((await pull(w, token, [id])).calls).toHaveLength(1);
    state.inSecret = false;
    w.advance(10 * 60);
    expect((await api(w, "GET", "/hooks/slack", token)).body.channels).toEqual([{ id: "C1", name: "bugs" }]);
    expect((await api(w, "POST", "/hooks", token, { kind: "slack", channel: "G1" })).status).toBe(409);
    await event(mention({ channel: "G1", ts: "1700000009.000100" }));
    expect((await pull(w, token, [id])).calls).toHaveLength(1);
    expect((await api(w, "POST", `/hooks/${id}/reply`, token, { thread: "1700000000.000100", text: "Hi" })).status).toBe(502);
  });

  it("believes only what Slack signed, lately", async () => {
    const { event, w } = await slackWorld();
    expect(await event(mention(), { secret: "other" })).toBe(404);
    expect(await event(mention(), { at: w.nowS() - 600 })).toBe(404);
  });

  it("says when Slack signed it out", async () => {
    const { w, token, event, connect, state } = await slackWorld();
    await (await connect()).yes();
    const { id } = (await api(w, "POST", "/hooks", token, { kind: "slack", channel: "C1" })).body as { id: string };
    expect((await pull(w, token, [id])).slack).toBe(true);
    await event({ type: "app_uninstalled" });
    expect((await pull(w, token, [id])).slack).toBe(false);
    await (await connect()).yes();
    state.signedOut = true;
    expect((await api(w, "GET", "/hooks/slack", token)).body).toEqual({ connected: false });
  });

  it("is off without the app's secrets", async () => {
    const w = await setup();
    const { access_token: token } = await w.tokensFor();
    expect((await api(w, "POST", "/hooks/slack/connect", token)).status).toBe(503);
    expect((await api(w, "GET", "/hooks/slack", token)).body).toEqual({ connected: false, off: true });
    expect((await w.call("/slack/events", { method: "POST", body: "{}" })).status).toBe(503);
  });
});
