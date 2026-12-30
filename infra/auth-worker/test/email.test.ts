import { describe, expect, it } from "vite-plus/test";
import { claims, DESKTOP_REDIRECT, pkce, setup } from "./harness.js";

type World = Awaited<ReturnType<typeof setup>>;

/** The sealed request from the email form the sign-in page leads to. */
const sealedRequest = async (w: World, challenge: string): Promise<string> => {
  const response = await w.call(
    w.authorizeQuery({ client_id: "aftermath-desktop", redirect_uri: DESKTOP_REDIRECT, response_type: "code", scope: "openid email", state: "st", code_challenge: challenge, code_challenge_method: "S256", provider: "email" }),
  );
  expect(response.status).toBe(200);
  return /name="request" value="([^"]+)"/.exec(await response.text())![1]!;
};

/** What a browser sends on a top-level navigation (the app's flow: begin → redirect here). */
const NAVIGATION = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };

const linkToken = (w: World, index = -1): string => /token=([A-Za-z0-9_-]+)/.exec(w.mail.at(index)!.text)![1]!;

describe("email links", () => {
  it("on a test deployment, a tester taken off the list is out at once", async () => {
    const w = await setup({ TESTERS_ONLY: "1", TESTERS: "ada@example.com" });
    const tokens = await w.tokensFor({ sub: "g-ada", email: "ada@example.com", email_verified: true });
    const billing = async () => (await w.call("/cloud/billing", { headers: { authorization: `Bearer ${tokens.access_token}` } })).status;
    const before = await billing();
    expect(before).not.toBe(401);
    w.env.TESTERS = "bob@example.com";
    expect(await billing()).toBe(401);
    const refreshed = await w.form("/token", { grant_type: "refresh_token", client_id: "aftermath-desktop", refresh_token: tokens.refresh_token });
    expect(refreshed.status).toBe(400);
  });

  it("on a test deployment go to its testers only; with none named, to nobody", async () => {
    for (const [testers, sent] of [["bob@example.com, Ada@Example.com", 1], ["bob@example.com", 0], ["", 0], [undefined, 0]] as const) {
      const w = await setup({ TESTERS_ONLY: "1", TESTERS: testers });
      const { challenge } = await pkce();
      const answer = await w.form("/email/start", { request: await sealedRequest(w, challenge), email: "ada@example.com" });
      expect(w.mail).toHaveLength(sent);
      if (sent === 0) expect(await answer.text()).toContain("Only its testers can sign in.");
      // The address the app already knows gets its link without the form.
      if (sent === 0) await w.call(w.authorizeQuery({ client_id: "aftermath-desktop", redirect_uri: DESKTOP_REDIRECT, response_type: "code", scope: "openid email", state: "st", code_challenge: challenge, code_challenge_method: "S256", provider: "email", login_hint: "ada@example.com" }), { headers: NAVIGATION });
      expect(w.mail).toHaveLength(sent);
      // No other way in either.
      if (sent === 0) expect((await w.webSignIn("google").catch(() => ({ code: null }))).code).toBeNull();
      expect(w.sqlite.prepare("SELECT COUNT(*) AS n FROM accounts").get()).toEqual({ n: 0 });
    }
  });

  it("are not offered, and their routes refuse, unless EMAIL_ENABLED=1", async () => {
    for (const off of [{ EMAIL_ENABLED: "0" }, { EMAIL_ENABLED: undefined }, { EMAIL_FROM: "" }, { EMAIL: undefined }]) {
      const w = await setup(off);
      expect((await w.form("/email/start", { request: "x", email: "a@example.com" })).status).toBe(404);
      expect((await w.form("/email/verify", { token: "x".repeat(43) })).status).toBe(404);
      expect(w.mail).toHaveLength(0);
    }
  });

  it("send one link from EMAIL_FROM; opening it shows a button, and only the POST signs in", async () => {
    const w = await setup();
    const { verifier, challenge } = await pkce();
    const sent = await w.form("/email/start", { request: await sealedRequest(w, challenge), email: " Ada@Example.com " });
    expect(sent.status).toBe(200);
    expect(w.mail).toHaveLength(1);
    expect(w.mail[0]).toMatchObject({ to: "ada@example.com", from: { email: "signin@example.com", name: "Aftermath" } });
    const token = linkToken(w);

    // Only the hash is stored.
    const row = w.sqlite.prepare("SELECT token_hash, email, expires_at FROM email_links").get()!;
    expect(row.token_hash).not.toBe(token);
    expect(row.expires_at).toBe(w.nowS() + 600);

    const opened = await w.call(`/email/verify?token=${token}`);
    expect(opened.status).toBe(200);
    expect(await opened.text()).toContain('method="post"');
    expect(w.sqlite.prepare("SELECT used_at FROM email_links").get()!.used_at).toBeNull();

    const used = await w.form("/email/verify", { token });
    expect(used.status).toBe(303);
    const to = new URL(used.headers.get("location")!);
    expect(to.searchParams.get("state")).toBe("st");
    const tokens = (await (await w.exchange(to.searchParams.get("code")!, verifier)).json()) as { id_token: string };
    expect(claims(tokens.id_token)).toMatchObject({ email: "ada@example.com", email_verified: true });
  });

  it("opened in the browser that asked for it, the link signs in at once; elsewhere, or loaded ahead, it does not", async () => {
    const w = await setup();
    const { verifier, challenge } = await pkce();
    const sent = await w.form("/email/start", { request: await sealedRequest(w, challenge), email: "ada@example.com" });
    const cookie = sent.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^__Host-aftermath-email=[\w-]{43}; Path=\/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$/);
    const token = linkToken(w);
    expect(cookie).not.toContain(token);
    const mine = cookie.split(";")[0]!;
    const open = (headers: Record<string, string>, method = "GET") => w.call(`/email/verify?token=${token}`, { method, headers });
    for (const [headers, method] of [
      [NAVIGATION],
      [{ cookie: mine }],
      [{ ...NAVIGATION, cookie: `${mine.slice(0, -1)}${mine.endsWith("A") ? "B" : "A"}` }],
      [{ ...NAVIGATION, cookie: mine, "sec-purpose": "prefetch;prerender" }],
      [{ ...NAVIGATION, cookie: mine }, "HEAD"],
    ] as const) {
      expect((await open(headers, method)).status).toBe(200);
      expect(w.sqlite.prepare("SELECT used_at FROM email_links").get()!.used_at).toBeNull();
    }
    const used = await open({ ...NAVIGATION, cookie: mine });
    expect(used.status).toBe(303);
    expect(used.headers.get("set-cookie")).toContain("Max-Age=0");
    const tokens = (await (await w.exchange(new URL(used.headers.get("location")!).searchParams.get("code")!, verifier)).json()) as { id_token: string };
    expect(claims(tokens.id_token)).toMatchObject({ email: "ada@example.com" });
    // Once.
    expect((await open({ ...NAVIGATION, cookie: mine })).status).toBe(400);
  });

  it("with the app's login_hint, the link goes out at once; a malformed hint only fills the form", async () => {
    const w = await setup();
    const { verifier, challenge } = await pkce();
    const base = { client_id: "aftermath-desktop", redirect_uri: DESKTOP_REDIRECT, response_type: "code", scope: "openid email", state: "st", code_challenge: challenge, code_challenge_method: "S256", provider: "email" };
    const odd = await w.call(w.authorizeQuery({ ...base, login_hint: "not-an-address" }));
    expect(odd.status).toBe(200);
    expect(await odd.text()).toContain('value="not-an-address"');
    expect(w.mail).toHaveLength(0);

    const sent = await w.call(w.authorizeQuery({ ...base, login_hint: " Ada@Example.com " }), { headers: NAVIGATION });
    expect(sent.status).toBe(200);
    expect(await sent.text()).toContain("Check your inbox");
    expect(w.mail).toHaveLength(1);
    expect(w.mail[0]).toMatchObject({ to: "ada@example.com" });
    const used = await w.form("/email/verify", { token: linkToken(w) });
    const to = new URL(used.headers.get("location")!);
    const tokens = (await (await w.exchange(to.searchParams.get("code")!, verifier)).json()) as { id_token: string };
    expect(claims(tokens.id_token)).toMatchObject({ email: "ada@example.com" });
  });

  it("send the hinted link once per sign-in request: reloading or going back to the page sends no more", async () => {
    const w = await setup();
    const { challenge } = await pkce();
    const base = { client_id: "aftermath-desktop", redirect_uri: DESKTOP_REDIRECT, response_type: "code", scope: "openid email", state: "st", code_challenge: challenge, code_challenge_method: "S256", provider: "email", login_hint: "ada@example.com" };
    for (let i = 0; i < 3; i++) {
      const page = await w.call(w.authorizeQuery(base), { headers: NAVIGATION });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("Check your inbox");
    }
    expect(w.mail).toHaveLength(1);
    // A new sign-in from the app (its Resend: a new PKCE request) sends a new link.
    const again = await pkce();
    await w.call(w.authorizeQuery({ ...base, code_challenge: again.challenge }), { headers: NAVIGATION });
    expect(w.mail).toHaveLength(2);
  });

  it("a reload after 'Email not sent' tries again instead of claiming it was sent", async () => {
    const w = await setup();
    const { challenge } = await pkce();
    const base = { client_id: "aftermath-desktop", redirect_uri: DESKTOP_REDIRECT, response_type: "code", scope: "openid email", state: "st", code_challenge: challenge, code_challenge_method: "S256", provider: "email", login_hint: "ada@example.com" };
    const send = w.env.EMAIL!.send;
    w.env.EMAIL!.send = async () => {
      throw new Error("provider down");
    };
    expect((await w.call(w.authorizeQuery(base), { headers: NAVIGATION })).status).toBe(502);
    w.env.EMAIL!.send = send;
    const retried = await w.call(w.authorizeQuery(base), { headers: NAVIGATION });
    expect(retried.status).toBe(200);
    expect(w.mail).toHaveLength(1);
    // The failed row still counts toward the address's limit, and its link never works.
    expect(w.sqlite.prepare("SELECT COUNT(*) AS n FROM email_links").get()!.n).toBe(2);
  });

  it("send at once only on a top-level navigation: an image, frame, prefetch or script only gets the filled-in form", async () => {
    const w = await setup();
    const { challenge } = await pkce();
    const query = w.authorizeQuery({
      client_id: "aftermath-desktop",
      redirect_uri: DESKTOP_REDIRECT,
      response_type: "code",
      scope: "openid email",
      state: "st",
      code_challenge: challenge,
      code_challenge_method: "S256",
      provider: "email",
      login_hint: "victim@example.com",
    });
    const embeds: Record<string, string>[] = [
      { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" },
      { "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" },
      { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" },
      {},
    ];
    for (const headers of embeds) {
      const page = await w.call(query, { headers });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('value="victim@example.com"');
    }
    expect(w.mail).toHaveLength(0);
  });

  it("work once", async () => {
    const w = await setup();
    const { challenge } = await pkce();
    await w.form("/email/start", { request: await sealedRequest(w, challenge), email: "ada@example.com" });
    const token = linkToken(w);
    expect((await w.form("/email/verify", { token })).status).toBe(303);
    const again = await w.form("/email/verify", { token });
    expect(again.status).toBe(400);
    expect(again.headers.get("location")).toBeNull();
  });

  it("end after 10 minutes", async () => {
    const w = await setup();
    const { challenge } = await pkce();
    await w.form("/email/start", { request: await sealedRequest(w, challenge), email: "ada@example.com" });
    w.advance(600);
    expect((await w.form("/email/verify", { token: linkToken(w) })).status).toBe(400);
  });

  it("an unknown token signs no one in", async () => {
    const w = await setup();
    expect((await w.form("/email/verify", { token: "A".repeat(43) })).status).toBe(400);
  });

  it("join the account of the same verified email", async () => {
    const w = await setup();
    const google = claims((await w.tokensFor({ sub: "g-1", email: "ada@example.com", email_verified: true })).id_token).sub;
    const { verifier, challenge } = await pkce();
    await w.form("/email/start", { request: await sealedRequest(w, challenge), email: "ada@example.com" });
    const to = new URL((await w.form("/email/verify", { token: linkToken(w) })).headers.get("location")!);
    const tokens = (await (await w.exchange(to.searchParams.get("code")!, verifier)).json()) as { id_token: string };
    expect(claims(tokens.id_token).sub).toBe(google);
  });

  it("are limited to 3 per address per 10 minutes, and per client IP", async () => {
    const w = await setup();
    const { challenge } = await pkce();
    const request = await sealedRequest(w, challenge);
    for (let i = 0; i < 3; i += 1) expect((await w.form("/email/start", { request, email: "ada@example.com" })).status).toBe(200);
    expect((await w.form("/email/start", { request, email: "ADA@example.com" })).status).toBe(429);
    expect((await w.form("/email/start", { request, email: "bob@example.com" })).status).toBe(200);
    expect(w.mail).toHaveLength(4);
    w.advance(601);
    expect((await w.form("/email/start", { request: await sealedRequest(w, challenge), email: "ada@example.com" })).status).toBe(200);

    w.limits.email = false;
    expect((await w.form("/email/start", { request, email: "carol@example.com" })).status).toBe(429);
    expect(w.limiterKeys).toContain("email:203.0.113.7");
    expect(w.limiterKeys.join(" ")).not.toContain("carol");
  });

  it("refuse a malformed address and a forged or expired request", async () => {
    const w = await setup();
    const { challenge } = await pkce();
    const request = await sealedRequest(w, challenge);
    expect((await w.form("/email/start", { request, email: "not an address" })).status).toBe(400);
    expect((await w.form("/email/start", { request: `${request}x`, email: "ada@example.com" })).status).toBe(400);
    w.advance(15 * 60 + 1);
    expect((await w.form("/email/start", { request, email: "ada@example.com" })).status).toBe(400);
    expect(w.mail).toHaveLength(0);
  });
});
