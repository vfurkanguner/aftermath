// Sign-in 1: the auth Worker (infra/auth-worker, spec 2026-12-11 "The Worker"), end to end over
// real HTTP. The Worker's own code (`handle`) serves a loopback server on an in-memory SQLite
// database with the real migrations (behind D1's API); a second loopback server stands in for the
// desktop app's redirect listener (`aftermath-desktop`, RFC 8252). The sign-in pages are driven in
// the capture browser (headless Chromium); the token, directory and provider exchanges go over
// HTTP as the apps send them. Google's and Apple's endpoints are faked behind the Worker's fetch.
// The desktop and iOS apps do not talk to the Worker yet (later cards), so no Electron app runs.
//
// How this can fail (written before the test):
// - the sign-in page offers a provider whose vars are missing, or hides one that is set up;
// - an unknown client or a redirect outside the rules is sent somewhere instead of refused;
// - the email link is used by opening it (a scanner would burn it), works twice, or never lands
//   back on the app's loopback redirect with the request's state;
// - the code redeems without the PKCE verifier, or twice;
// - a used refresh token still works after rotation, or revoke leaves it working;
// - Google's callback completes without the flow cookie, or with a forged state;
// - a native Apple ID token for another audience or nonce signs someone in;
// - a Mac row can be overwritten or deleted by another account, or the list shows other accounts'.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { type Browser, chromium, expect, test } from "@playwright/test";
import { handle } from "../infra/auth-worker/src/app";
import type { Env } from "../infra/auth-worker/src/env";
import { b64url, randomToken, sha256b64url, sha256Hex } from "../infra/auth-worker/src/jose";
import { APPLE_ID_TOKEN_GRANT } from "../infra/auth-worker/src/oidc";
import { APPLE_KEYS, FLOW_COOKIE, GOOGLE_TOKEN } from "../infra/auth-worker/src/providers";
import { d1 } from "../infra/auth-worker/test/harness";
import { captureBrowserExecutable } from "./helpers/auth-browser";

const UI_MS = 10_000;
const APP_PATH = "/api/auth/oauth2/callback/aftermath";
const MIGRATIONS = new URL("../infra/auth-worker/migrations/", import.meta.url);
const enc = new TextEncoder();

const listen = async (server: Server): Promise<number> => {
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return (server.address() as AddressInfo).port;
};

const bodyOf = (req: IncomingMessage): Promise<Buffer> =>
  new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => ok(Buffer.concat(chunks)));
    req.on("error", fail);
  });

const signJwt = async (alg: "ES256" | "RS256", key: CryptoKey, header: Record<string, unknown>, payload: Record<string, unknown>): Promise<string> => {
  const input = `${b64url(enc.encode(JSON.stringify({ alg, ...header })))}.${b64url(enc.encode(JSON.stringify(payload)))}`;
  const params = alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" };
  return `${input}.${b64url(await crypto.subtle.sign(params, key, enc.encode(input)))}`;
};

const claimsOf = (jwt: string): Record<string, unknown> => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>;

interface Landing {
  code: string | null;
  state: string | null;
  iss: string | null;
  error: string | null;
}

/** The Worker on a loopback port, the desktop app's redirect listener, fake Google/Apple, a mailbox. */
async function startWorld(overrides: Partial<Env> = {}) {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync(MIGRATIONS).toSorted()) sqlite.exec(readFileSync(new URL(file, MIGRATIONS), "utf8"));
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const providerKey = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const appleRsa = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const appleKid = `apple-${randomToken(6)}`;
  const appleJwks = { keys: [{ ...(await crypto.subtle.exportKey("jwk", appleRsa.publicKey)), kid: appleKid, alg: "RS256", use: "sig" }] };

  const mail: { to: string; text: string }[] = [];
  const google = { identity: { sub: "g-ada", email: "ada@example.com", email_verified: true } as Record<string, unknown>, nonce: "", challenge: "" };

  const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === GOOGLE_TOKEN) {
      const body = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
      if (body.get("code") !== "google-code" || (await sha256b64url(body.get("code_verifier") ?? "")) !== google.challenge) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      const now = Math.floor(Date.now() / 1000);
      const idToken = await signJwt("ES256", providerKey.privateKey, { kid: "g" }, { iss: "https://accounts.google.com", aud: "google-client", nonce: google.nonce, iat: now, exp: now + 600, ...google.identity });
      return Response.json({ id_token: idToken });
    }
    if (url === APPLE_KEYS) return Response.json(appleJwks);
    return new Response("unexpected", { status: 599 });
  };

  const env: Env = {
    DB: d1(sqlite),
    EMAIL: {
      send: async (message) => {
        mail.push({ to: message.to, text: message.text });
        return {};
      },
    },
    SIGNING_KEY: JSON.stringify(await crypto.subtle.exportKey("jwk", signing.privateKey)),
    GOOGLE_CLIENT_ID: "google-client",
    GOOGLE_CLIENT_SECRET: "google-secret-for-e2e",
    APPLE_SERVICES_ID: "com.example.aftermath.signin",
    APPLE_TEAM_ID: "TEAM123456",
    APPLE_KEY_ID: "KEY1234567",
    // Only presence matters for the page; the web Apple exchange is unit-tested.
    APPLE_PRIVATE_KEY: "set",
    APPLE_BUNDLE_ID: "com.example.aftermath",
    EMAIL_ENABLED: "1",
    EMAIL_FROM: "Aftermath <signin@example.com>",
    ...overrides,
  };

  const worker = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = await bodyOf(req);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    const request = new Request(`http://${req.headers.host}${req.url}`, {
      method: req.method,
      headers,
      ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: new Uint8Array(body) }),
    });
    const response = await handle(request, env, { fetch: fakeFetch as typeof fetch });
    const out: Record<string, string | string[]> = {};
    response.headers.forEach((value, name) => {
      if (name !== "set-cookie") out[name] = value;
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length > 0) out["set-cookie"] = cookies;
    res.writeHead(response.status, out);
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  const workerPort = await listen(worker);
  const issuer = `http://127.0.0.1:${workerPort}`;

  const landings: Landing[] = [];
  const app = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    // The browser also asks for /favicon.ico: only the redirect path is a landing.
    if (url.pathname !== APP_PATH) {
      res.writeHead(404);
      res.end();
      return;
    }
    landings.push({ code: url.searchParams.get("code"), state: url.searchParams.get("state"), iss: url.searchParams.get("iss"), error: url.searchParams.get("error") });
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>Aftermath</title><h1>Signed in</h1>");
  });
  const appPort = await listen(app);
  const redirectUri = `http://127.0.0.1:${appPort}${APP_PATH}`;

  const authorizeUrl = (challenge: string, extra: Record<string, string> = {}): string =>
    `${issuer}/authorize?${new URLSearchParams({
      client_id: "aftermath-desktop",
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid email directory",
      state: "app-state",
      nonce: "app-nonce",
      code_challenge: challenge,
      code_challenge_method: "S256",
      ...extra,
    }).toString()}`;

  const post = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> =>
    fetch(`${issuer}${path}`, { method: "POST", redirect: "manual", body: new URLSearchParams(fields).toString(), headers: { "content-type": "application/x-www-form-urlencoded", ...headers } });

  const exchange = (code: string, verifier: string, redirect = redirectUri): Promise<Response> =>
    post("/token", { grant_type: "authorization_code", code, code_verifier: verifier, client_id: "aftermath-desktop", redirect_uri: redirect });

  /** A Google sign-in over HTTP, as the browser would do it: the app's landing on the way back. */
  const googleSignIn = async (identity?: Record<string, unknown>): Promise<{ verifier: string; landing: Landing; started: Response }> => {
    if (identity !== undefined) google.identity = identity;
    const verifier = randomToken(32);
    const started = await fetch(authorizeUrl(await sha256b64url(verifier), { provider: "google" }), { redirect: "manual" });
    const to = new URL(started.headers.get("location")!);
    google.nonce = to.searchParams.get("nonce")!;
    google.challenge = to.searchParams.get("code_challenge")!;
    const cookie = /__Host-aftermath_flow=([^;]*)/.exec(started.headers.get("set-cookie") ?? "")![1]!;
    const back = await fetch(`${issuer}/callback/google?code=google-code&state=${encodeURIComponent(to.searchParams.get("state")!)}`, {
      redirect: "manual",
      headers: { cookie: `${FLOW_COOKIE}=${cookie}` },
    });
    const landed = new URL(back.headers.get("location")!);
    const landing = { code: landed.searchParams.get("code"), state: landed.searchParams.get("state"), iss: landed.searchParams.get("iss"), error: landed.searchParams.get("error") };
    return { verifier, landing, started };
  };

  const tokensFor = async (identity?: Record<string, unknown>) => {
    const { verifier, landing } = await googleSignIn(identity);
    return (await (await exchange(landing.code!, verifier)).json()) as { id_token: string; access_token: string; refresh_token: string };
  };

  const appleIdToken = (claims: Record<string, unknown>): Promise<string> => {
    const now = Math.floor(Date.now() / 1000);
    return signJwt("RS256", appleRsa.privateKey, { kid: appleKid }, { iss: "https://appleid.apple.com", aud: "com.example.aftermath", sub: "a-ada", email: "ada@example.com", email_verified: "true", iat: now, exp: now + 600, ...claims });
  };

  const close = async (): Promise<void> => {
    await Promise.all([worker, app].map((s) => new Promise<void>((ok) => s.close(() => ok()))));
  };

  return { sqlite, issuer, redirectUri, mail, google, landings, authorizeUrl, post, exchange, googleSignIn, tokensFor, appleIdToken, close };
}

type World = Awaited<ReturnType<typeof startWorld>>;

let world: World | null = null;
let browser: Browser | null = null;

test.afterEach(async () => {
  await browser?.close().catch(() => undefined);
  browser = null;
  await world?.close().catch(() => undefined);
  world = null;
});

const openBrowser = async () => {
  browser = await chromium.launch({ headless: true, executablePath: captureBrowserExecutable() });
  return (await browser.newContext()).newPage();
};

test("auth-worker-page-offers-configured-providers-and-refuses-foreign-redirects", async () => {
  world = await startWorld({ GOOGLE_CLIENT_SECRET: undefined, EMAIL_ENABLED: "0" });
  const page = await openBrowser();
  const challenge = await sha256b64url(randomToken(32));

  await page.goto(world.authorizeUrl(challenge));
  await expect(page.getByRole("heading", { name: "Sign in to Aftermath" })).toBeVisible({ timeout: UI_MS });
  await expect(page.getByRole("link", { name: "Continue with Apple" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Continue with Google" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Email me a link" })).toHaveCount(0);

  for (const foreign of ["https://evil.example/cb", "http://192.168.1.20:5000/cb", "aftermath://auth/callback"]) {
    await page.goto(world.authorizeUrl(challenge, { redirect_uri: foreign }));
    await expect(page.getByRole("heading", { name: "Sign-in refused" })).toBeVisible({ timeout: UI_MS });
    expect(new URL(page.url()).origin).toBe(world.issuer);
  }
  await page.goto(world.authorizeUrl(challenge, { client_id: "someone-else" }));
  await expect(page.getByRole("heading", { name: "Sign-in refused" })).toBeVisible({ timeout: UI_MS });

  // No PKCE S256: the error goes back to the app, with its state.
  await page.goto(world.authorizeUrl(challenge, { code_challenge_method: "plain" }));
  await expect(page.getByRole("heading", { name: "Signed in" })).toBeVisible({ timeout: UI_MS });
  expect(world.landings).toEqual([{ code: null, state: "app-state", iss: world.issuer, error: "invalid_request" }]);
});

test("auth-worker-email-link-signs-in-once-through-the-browser", async () => {
  world = await startWorld();
  const page = await openBrowser();
  const verifier = randomToken(32);

  await page.goto(world.authorizeUrl(await sha256b64url(verifier)));
  for (const name of ["Continue with Apple", "Continue with Google", "Email me a link"]) await expect(page.getByRole("link", { name })).toBeVisible({ timeout: UI_MS });
  await page.getByRole("link", { name: "Email me a link" }).click();
  await expect(page.getByRole("heading", { name: "Email me a link" })).toBeVisible({ timeout: UI_MS });
  await page.getByRole("textbox", { name: "Email address" }).fill("Ada@Example.com");
  await page.getByRole("button", { name: "Send the link" }).click();
  await expect(page.getByRole("heading", { name: "Check your inbox" })).toBeVisible({ timeout: UI_MS });

  expect(world.mail).toHaveLength(1);
  expect(world.mail[0]!.to).toBe("ada@example.com");
  const link = /(http:\/\/127\.0\.0\.1:\d+\/email\/verify\?token=[A-Za-z0-9_-]+)/.exec(world.mail[0]!.text)![1]!;
  const token = new URL(link).searchParams.get("token")!;
  // Only the link's hash is stored.
  expect(world.sqlite.prepare("SELECT token_hash FROM email_links").get()!.token_hash).not.toBe(token);

  // Opening the link elsewhere (what a mail scanner does) uses nothing: a button does.
  const elsewhere = await (await page.context().browser()!.newContext()).newPage();
  await elsewhere.goto(link);
  await expect(elsewhere.getByRole("button", { name: "Continue to Aftermath" })).toBeVisible({ timeout: UI_MS });
  expect(world.sqlite.prepare("SELECT used_at FROM email_links").get()!.used_at).toBeNull();

  // In the browser that asked for it, it goes on to the app by itself.
  await page.goto(link);
  await expect(page.getByRole("heading", { name: "Signed in" })).toBeVisible({ timeout: UI_MS });
  expect(page.url().startsWith(world.redirectUri)).toBe(true);
  const landing = world.landings.at(-1)!;
  expect(landing).toMatchObject({ state: "app-state", iss: world.issuer, error: null });

  // Without the verifier the code is useless; with it, it works once.
  expect((await world.exchange(landing.code!, randomToken(32))).status).toBe(400);
  const tokens = await world.exchange(landing.code!, verifier);
  expect(tokens.status).toBe(200);
  const idToken = ((await tokens.json()) as { id_token: string }).id_token;
  expect(claimsOf(idToken)).toMatchObject({ iss: world.issuer, aud: "aftermath-desktop", email: "ada@example.com", email_verified: true, nonce: "app-nonce" });
  expect((await world.exchange(landing.code!, verifier)).status).toBe(400);

  // The link is used up.
  await elsewhere.getByRole("button", { name: "Continue to Aftermath" }).click();
  await expect(elsewhere.getByRole("heading", { name: "Link expired" })).toBeVisible({ timeout: UI_MS });
  expect(world.landings).toHaveLength(1);
});

test("auth-worker-email-links-are-limited-per-address", async () => {
  world = await startWorld();
  const page = await openBrowser();
  await page.goto(world.authorizeUrl(await sha256b64url(randomToken(32)), { provider: "email" }));
  const request = await page.locator('input[name="request"]').inputValue({ timeout: UI_MS });
  for (let i = 0; i < 3; i += 1) expect((await world.post("/email/start", { request, email: "ada@example.com" })).status).toBe(200);
  await page.getByRole("textbox", { name: "Email address" }).fill("ADA@example.com");
  await page.getByRole("button", { name: "Send the link" }).click();
  await expect(page.getByRole("heading", { name: "Too many links" })).toBeVisible({ timeout: UI_MS });
  expect(world.mail).toHaveLength(3);
});

test("auth-worker-google-sign-in-refresh-rotation-and-revoke", async () => {
  world = await startWorld();
  const { verifier, landing, started } = await world.googleSignIn();
  expect(started.headers.get("set-cookie")).toMatch(/^__Host-aftermath_flow=[^;]+; Path=\/; Max-Age=900; Secure; HttpOnly; SameSite=None$/);
  expect(landing).toMatchObject({ state: "app-state", iss: world.issuer, error: null });

  // A callback without this browser's flow cookie goes nowhere.
  const stray = await fetch(`${world.issuer}/callback/google?code=google-code&state=forged`, { redirect: "manual" });
  expect(stray.status).toBe(400);
  expect(stray.headers.get("location")).toBeNull();

  const first = (await (await world.exchange(landing.code!, verifier)).json()) as { id_token: string; refresh_token: string };
  const sub = claimsOf(first.id_token).sub;
  expect(sub).not.toBe("g-ada");

  const rotated = await world.post("/token", { grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: "aftermath-desktop" });
  expect(rotated.status).toBe(200);
  const second = (await rotated.json()) as { id_token: string; refresh_token: string };
  expect(claimsOf(second.id_token).sub).toBe(sub);
  // The used one is refused, and that ends the whole line.
  expect((await world.post("/token", { grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: "aftermath-desktop" })).status).toBe(400);
  expect((await world.post("/token", { grant_type: "refresh_token", refresh_token: second.refresh_token, client_id: "aftermath-desktop" })).status).toBe(400);

  // Revoke (sign out) ends a fresh sign-in's token.
  const again = await world.tokensFor();
  expect((await world.post("/revoke", { token: again.refresh_token, client_id: "aftermath-desktop" })).status).toBe(200);
  expect((await world.post("/token", { grant_type: "refresh_token", refresh_token: again.refresh_token, client_id: "aftermath-desktop" })).status).toBe(400);

  // Discovery and JWKS describe this issuer.
  const config = (await (await fetch(`${world.issuer}/.well-known/openid-configuration`)).json()) as Record<string, unknown>;
  expect(config).toMatchObject({ issuer: world.issuer, jwks_uri: `${world.issuer}/jwks`, code_challenge_methods_supported: ["S256"] });
  const jwks = (await (await fetch(`${world.issuer}/jwks`)).json()) as { keys: Record<string, unknown>[] };
  expect(jwks.keys.length).toBe(1);
  expect(jwks.keys[0]).not.toHaveProperty("d");
});

test("auth-worker-native-apple-joins-the-same-verified-email-account", async () => {
  world = await startWorld();
  const google = await world.tokensFor({ sub: "g-ada", email: "ada@example.com", email_verified: true });
  const grant = async (idToken: string, nonce: string) =>
    world!.post("/token", { grant_type: APPLE_ID_TOKEN_GRANT, client_id: "aftermath-ios", id_token: idToken, nonce });

  const nonce = await sha256Hex("raw-nonce");
  const ok = await grant(await world.appleIdToken({ nonce }), "raw-nonce");
  expect(ok.status).toBe(200);
  const apple = (await ok.json()) as { id_token: string };
  expect(claimsOf(apple.id_token)).toMatchObject({ aud: "aftermath-ios", sub: claimsOf(google.id_token).sub });

  expect((await grant(await world.appleIdToken({ nonce, aud: "com.example.other" }), "raw-nonce")).status).toBe(400);
  expect((await grant(await world.appleIdToken({ nonce }), "another-nonce")).status).toBe(400);
});

test("auth-worker-directory-macs-belong-to-their-account", async () => {
  world = await startWorld();
  const ada = await world.tokensFor({ sub: "g-ada", email: "ada@example.com", email_verified: true });
  const eve = await world.tokensFor({ sub: "g-eve", email: "eve@example.com", email_verified: true });
  const mac = { name: "Ada's MacBook", noisePub: "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmE=", routes: [{ kind: "tailscale", host: "100.64.0.1", port: 7443 }] };
  const call = (token: string, method: string, path: string, body?: unknown) =>
    fetch(`${world!.issuer}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  expect((await fetch(`${world.issuer}/directory/macs`)).status).toBe(401);
  expect((await call(ada.id_token, "GET", "/directory/macs")).status).toBe(401);

  expect((await call(ada.access_token, "PUT", "/directory/macs/host-ada-0001", mac)).status).toBe(200);
  const listed = (await (await call(ada.access_token, "GET", "/directory/macs")).json()) as { macs: { hostId: string; name: string; noisePub: string; routes: unknown }[] };
  expect(listed.macs).toEqual([expect.objectContaining({ hostId: "host-ada-0001", name: mac.name, noisePub: mac.noisePub, routes: mac.routes })]);

  expect((await call(eve.access_token, "PUT", "/directory/macs/host-ada-0001", { ...mac, name: "Hijacked" })).status).toBe(403);
  expect(((await (await call(eve.access_token, "GET", "/directory/macs")).json()) as { macs: unknown[] }).macs).toEqual([]);
  expect((await call(eve.access_token, "DELETE", "/directory/macs/host-ada-0001")).status).toBe(404);

  expect((await call(ada.access_token, "DELETE", "/directory/macs/host-ada-0001")).status).toBe(204);
  expect(((await (await call(ada.access_token, "GET", "/directory/macs")).json()) as { macs: unknown[] }).macs).toEqual([]);
});
