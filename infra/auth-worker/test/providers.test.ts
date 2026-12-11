import { describe, expect, it } from "vite-plus/test";
import { APPLE_ID_TOKEN_GRANT } from "../src/oidc.js";
import { FLOW_COOKIE } from "../src/providers.js";
import { sha256Hex } from "../src/jose.js";
import { claims, DESKTOP_REDIRECT, ISSUER, setup } from "./harness.js";

describe("Google", () => {
  it("goes to Google with PKCE, nonce and state bound to a __Host- cookie, and back with a code", async () => {
    const w = await setup();
    const flow = await w.webSignIn("google");
    expect(flow.started.status).toBe(302);
    expect(flow.to.searchParams.get("client_id")).toBe("google-client");
    expect(flow.to.searchParams.get("redirect_uri")).toBe(`${ISSUER}/callback/google`);
    expect(flow.to.searchParams.get("code_challenge_method")).toBe("S256");
    expect(flow.started.headers.get("set-cookie")).toMatch(/^__Host-aftermath_flow=[^;]+; Path=\/; Max-Age=900; Secure; HttpOnly; SameSite=None$/);
    expect(flow.back.status).toBe(303);
    expect(flow.back.headers.get("set-cookie")).toContain(`${FLOW_COOKIE}=; Path=/; Max-Age=0`);
    expect(`${flow.landed!.origin}${flow.landed!.pathname}`).toBe(DESKTOP_REDIRECT);
    expect(flow.code).toBeTruthy();
    // Google got the secret from the Worker's env, and the verifier behind the challenge.
    expect(w.google.seen[0]!.get("client_secret")).toBe("google-secret");
  });

  it("a callback without this browser's cookie, or with another state, goes nowhere", async () => {
    const w = await setup();
    const flow = await w.webSignIn("google");
    const state = flow.to.searchParams.get("state")!;
    const noCookie = await w.call(`/callback/google?code=google-code&state=${state}`);
    expect(noCookie.status).toBe(400);
    expect(noCookie.headers.get("location")).toBeNull();
    const wrongState = await w.call(`/callback/google?code=google-code&state=forged`, { headers: { cookie: `${FLOW_COOKIE}=${flow.cookie}` } });
    expect(wrongState.status).toBe(400);
  });

  it("refuses an ID token with another nonce or audience", async () => {
    const w = await setup();
    w.google.identity = { sub: "g-9", email: "x@example.com", email_verified: true, nonce: "other" } as never;
    expect((await w.webSignIn("google")).back.status).toBe(502);
    const w2 = await setup();
    w2.google.identity = { sub: "g-9", aud: "someone-else" } as never;
    expect((await w2.webSignIn("google")).back.status).toBe(502);
  });

  it("a cancelled Google page returns access_denied to the app", async () => {
    const w = await setup();
    const flow = await w.webSignIn("google");
    const started = await w.call(
      w.authorizeQuery({ client_id: "aftermath-desktop", redirect_uri: DESKTOP_REDIRECT, response_type: "code", scope: "openid", state: "st", code_challenge: "a".repeat(43), code_challenge_method: "S256", provider: "google" }),
    );
    const cookie = /__Host-aftermath_flow=([^;]*)/.exec(started.headers.get("set-cookie")!)![1];
    const state = new URL(started.headers.get("location")!).searchParams.get("state")!;
    const back = await w.call(`/callback/google?error=access_denied&state=${state}`, { headers: { cookie: `${FLOW_COOKIE}=${cookie}` } });
    const to = new URL(back.headers.get("location")!);
    expect(to.searchParams.get("error")).toBe("access_denied");
    expect(to.searchParams.get("state")).toBe("st");
    expect(flow.code).toBeTruthy();
  });

  it("is not offered, and its routes refuse, when its vars are missing", async () => {
    const w = await setup({ GOOGLE_CLIENT_ID: "" });
    const flow = await w.call("/start/google?request=x");
    expect(flow.status).toBe(400);
    expect((await w.call("/callback/google?code=c&state=s")).status).toBe(404);
  });
});

describe("Sign in with Apple (web)", () => {
  it("posts back cross-site, exchanges the code with a client secret signed by the .p8 key, and returns a code", async () => {
    const w = await setup();
    const flow = await w.webSignIn("apple");
    expect(flow.to.origin).toBe("https://appleid.apple.com");
    expect(flow.to.searchParams.get("response_mode")).toBe("form_post");
    expect(flow.to.searchParams.get("client_id")).toBe("com.example.aftermath.signin");
    expect(flow.to.searchParams.get("redirect_uri")).toBe(`${ISSUER}/callback/apple`);
    expect(flow.back.status).toBe(303);
    expect(w.apple.secretClaims).toMatchObject({ iss: "TEAM123456", sub: "com.example.aftermath.signin", aud: "https://appleid.apple.com" });
    const tokens = (await (await w.exchange(flow.code!, flow.verifier)).json()) as { id_token: string };
    expect(claims(tokens.id_token)).toMatchObject({ email: "ada@example.com", email_verified: true });
  });

  it("refuses a nonce that is not this flow's", async () => {
    const w = await setup();
    w.apple.identity = { sub: "a-2", email: "x@example.com", email_verified: "true", nonce: "forged" } as never;
    expect((await w.webSignIn("apple")).back.status).toBe(502);
  });
});

describe("Sign in with Apple (native iOS ID token)", () => {
  const grant = async (w: Awaited<ReturnType<typeof setup>>, idToken: string, nonce: string, clientId = "aftermath-ios") =>
    w.form("/token", { grant_type: APPLE_ID_TOKEN_GRANT, client_id: clientId, id_token: idToken, nonce });

  it("accepts Apple's signature, the bundle id audience and the hashed nonce", async () => {
    const w = await setup();
    const token = await w.appleIdToken({ nonce: await sha256Hex("raw-nonce") });
    const response = await grant(w, token, "raw-nonce");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { id_token: string; refresh_token: string };
    expect(claims(body.id_token)).toMatchObject({ aud: "aftermath-ios", email: "ada@example.com" });
    expect((await w.refresh(body.refresh_token, "aftermath-ios")).status).toBe(200);
  });

  it("refuses another audience, a wrong nonce, an expired token, a forged signature, and the desktop client", async () => {
    const w = await setup();
    const nonce = await sha256Hex("raw");
    expect((await grant(w, await w.appleIdToken({ nonce, aud: "com.example.other" }), "raw")).status).toBe(400);
    expect((await grant(w, await w.appleIdToken({ nonce }), "other-raw")).status).toBe(400);
    expect((await grant(w, await w.appleIdToken({ nonce, exp: w.nowS() - 1 }), "raw")).status).toBe(400);
    expect((await grant(w, await w.appleIdToken({ nonce, iss: "https://evil.example" }), "raw")).status).toBe(400);
    const forger = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign"]);
    expect((await grant(w, await w.appleIdToken({ nonce }, forger.privateKey, w.appleRsaKid), "raw")).status).toBe(400);
    const desktop = await grant(w, await w.appleIdToken({ nonce }), "raw", "aftermath-desktop");
    expect(await desktop.json()).toMatchObject({ error: "unauthorized_client" });
  });

  it("is refused when APPLE_BUNDLE_ID is not set", async () => {
    const w = await setup({ APPLE_BUNDLE_ID: undefined });
    const response = await grant(w, await w.appleIdToken({ nonce: await sha256Hex("raw") }), "raw");
    expect(await response.json()).toMatchObject({ error: "unsupported_grant_type" });
  });
});

describe("identity linking", () => {
  it("the same verified email joins one account across Google, Apple and email", async () => {
    const w = await setup();
    w.google.identity = { sub: "g-1", email: "Ada@Example.com", email_verified: true };
    const g = await w.webSignIn("google");
    const gSub = claims(((await (await w.exchange(g.code!, g.verifier)).json()) as { id_token: string }).id_token).sub;
    w.apple.identity = { sub: "a-1", email: "ada@example.com", email_verified: "true" };
    const a = await w.webSignIn("apple");
    const aSub = claims(((await (await w.exchange(a.code!, a.verifier)).json()) as { id_token: string }).id_token).sub;
    expect(aSub).toBe(gSub);
    expect(w.sqlite.prepare("SELECT COUNT(*) AS n FROM accounts").get()!.n).toBe(1);
    expect(w.sqlite.prepare("SELECT COUNT(*) AS n FROM identities").get()!.n).toBe(2);
  });

  it("the same identity always lands on its account, even after its email changes", async () => {
    const w = await setup();
    const first = claims((await w.tokensFor({ sub: "g-1", email: "one@example.com", email_verified: true })).id_token).sub;
    const again = claims((await w.tokensFor({ sub: "g-1", email: "two@example.com", email_verified: true })).id_token).sub;
    expect(again).toBe(first);
  });

  it("an unverified email, or a different (private relay) address, makes a separate account", async () => {
    const w = await setup();
    const verified = claims((await w.tokensFor({ sub: "g-1", email: "ada@example.com", email_verified: true })).id_token).sub;
    const unverified = claims((await w.tokensFor({ sub: "g-2", email: "ada@example.com", email_verified: false })).id_token).sub;
    expect(unverified).not.toBe(verified);
    w.apple.identity = { sub: "a-7", email: "x7y8@privaterelay.appleid.com", email_verified: "true" };
    const a = await w.webSignIn("apple");
    const relay = claims(((await (await w.exchange(a.code!, a.verifier)).json()) as { id_token: string }).id_token).sub;
    expect(relay).not.toBe(verified);
    // An unverified identity never pulls a later one in either.
    const third = claims((await w.tokensFor({ sub: "g-3", email: "bob@example.com", email_verified: false })).id_token).sub;
    const fourth = claims((await w.tokensFor({ sub: "g-4", email: "bob@example.com", email_verified: true })).id_token).sub;
    expect(fourth).not.toBe(third);
  });
});
