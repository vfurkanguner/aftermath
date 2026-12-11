import { generateKeyPairSync, verify } from "node:crypto";
import { checkAppleClient, checkEmailSender, maskEmail } from "@aftermath/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { CALLBACK_PATH as RELAY_CALLBACK, handle, PORT_COOKIE, START_PATH } from "../../../../infra/apple-relay/src/relay.js";
import { APPLE_AUDIENCE, APPLE_SECRET_TTL_S, appleSecretCache, mintAppleClientSecret } from "./apple-secret.js";
import { makeEmailLimiter, sendEmail } from "./cloudflare-email.js";

/*
 * Amendment 2026-12-10's pure pieces: the Apple form's checks and client-secret JWT, the Cloudflare
 * sender (against a mocked `fetch`), the per-address limiter and the relay Worker's two routes.
 */

const p256 = () => generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = (key: ReturnType<typeof p256>["privateKey"]): string => key.export({ type: "pkcs8", format: "pem" }).toString();

const appleClient = (privateKey: string) => ({
  servicesId: "com.example.aftermath.signin",
  teamId: "ABCDE12345",
  keyId: "KEY1234567",
  privateKey,
  returnUrl: "https://signin.example.com/apple/callback",
});

const decode = (part: string): Record<string, unknown> => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;

describe("the Apple form", () => {
  it("accepts a well-formed client and upper-cases the ids", () => {
    const { privateKey } = p256();
    const { value, errors } = checkAppleClient({ ...appleClient(pem(privateKey)), teamId: " abcde12345 " });
    expect(errors).toEqual({});
    expect(value.teamId).toBe("ABCDE12345");
  });

  it("names each wrong field, and refuses a localhost, IP or http return URL", () => {
    for (const returnUrl of ["http://signin.example.com/apple/callback", "https://localhost/apple/callback", "https://10.0.0.2/apple/callback"]) {
      expect(checkAppleClient({ ...appleClient("x"), returnUrl }).errors.returnUrl).toBeDefined();
    }
    const { errors } = checkAppleClient({ servicesId: "nodots", teamId: "short", keyId: "", privateKey: "not a key", returnUrl: "" });
    expect(Object.keys(errors).sort()).toEqual(["keyId", "privateKey", "returnUrl", "servicesId", "teamId"]);
  });
});

describe("the email form", () => {
  it("accepts an account id, a token and a sender; refuses each malformed one", () => {
    const good = { accountId: "0123456789abcdef0123456789ABCDEF", apiToken: "cf_token_0123456789abcdefghij", from: "signin@example.com" };
    expect(checkEmailSender(good).errors).toEqual({});
    expect(checkEmailSender(good).value.accountId).toBe("0123456789abcdef0123456789abcdef");
    expect(Object.keys(checkEmailSender({ accountId: "x", apiToken: "short", from: "nope" }).errors).sort()).toEqual(["accountId", "apiToken", "from"]);
  });

  it("masks an address to its first letter and domain", () => {
    expect(maskEmail("owner@example.com")).toBe("o•••@example.com");
    expect(maskEmail("bad")).toBe("•••");
  });
});

describe("Apple's client secret", () => {
  it("is an ES256 JWT with Apple's claims, signed by the .p8 key", () => {
    const { privateKey, publicKey } = p256();
    const now = Date.UTC(2026, 11, 10);
    const { jwt, expiresAtMs } = mintAppleClientSecret(appleClient(pem(privateKey)), now);
    const [header, payload, signature] = jwt.split(".") as [string, string, string];
    expect(decode(header)).toEqual({ alg: "ES256", kid: "KEY1234567", typ: "JWT" });
    expect(decode(payload)).toEqual({
      iss: "ABCDE12345",
      sub: "com.example.aftermath.signin",
      aud: APPLE_AUDIENCE,
      iat: now / 1000,
      exp: now / 1000 + APPLE_SECRET_TTL_S,
    });
    expect(expiresAtMs).toBe(now + APPLE_SECRET_TTL_S * 1000);
    const ok = verify("sha256", Buffer.from(`${header}.${payload}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
    expect(ok).toBe(true);
  });

  it("refuses a key that is not P-256", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(() => mintAppleClientSecret(appleClient(rsa))).toThrow();
    expect(appleSecretCache()(appleClient(rsa))).toBeNull();
  });

  it("is kept until a minute before it ends, then minted again", () => {
    const { privateKey } = p256();
    const client = appleClient(pem(privateKey));
    const mint = vi.fn(mintAppleClientSecret);
    const cache = appleSecretCache(mint);
    const t0 = Date.UTC(2026, 11, 10);
    const first = cache(client, t0);
    expect(cache(client, t0 + 30 * 60 * 1000)).toBe(first);
    expect(mint).toHaveBeenCalledTimes(1);
    cache(client, t0 + (APPLE_SECRET_TTL_S - 30) * 1000);
    expect(mint).toHaveBeenCalledTimes(2);
  });
});

describe("the Cloudflare sender", () => {
  const sender = { accountId: "0123456789abcdef0123456789abcdef", apiToken: "secret-token-value-123456", from: "signin@example.com" };
  const message = { to: "owner@example.com", subject: "s", text: "t", html: "<p>h</p>" };

  it("posts the REST API's shape with the bearer token", async () => {
    const fetch = vi.fn(async () => Response.json({ success: true, errors: [], result: { delivered: ["owner@example.com"], permanent_bounces: [], queued: [] } }));
    expect(await sendEmail(sender, message, { apiBase: "http://127.0.0.1:9/cf", fetch })).toEqual({ ok: true });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9/cf/accounts/0123456789abcdef0123456789abcdef/email/sending/send");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer secret-token-value-123456");
    expect(JSON.parse(String(init.body))).toEqual({ to: "owner@example.com", from: { address: "signin@example.com", name: "Aftermath" }, subject: "s", text: "t", html: "<p>h</p>" });
  });

  it("maps errors to Cloudflare's code and message, never the token", async () => {
    const rejected = await sendEmail(sender, message, {
      fetch: async () => Response.json({ success: false, errors: [{ code: 1000, message: "Sender domain not verified secret-token-value-123456" }], result: null }, { status: 400 }),
    });
    expect(rejected).toEqual({ ok: false, reason: "rejected", detail: "1000: Sender domain not verified •••" });
    expect(await sendEmail(sender, message, { fetch: async () => new Response("", { status: 503 }) })).toMatchObject({ ok: false, reason: "unreachable" });
    expect(await sendEmail(sender, message, { fetch: async () => Promise.reject(new Error("offline")) })).toEqual({ ok: false, reason: "unreachable", detail: null });
    const bounced = await sendEmail(sender, message, {
      fetch: async () => Response.json({ success: true, result: { delivered: [], permanent_bounces: ["owner@example.com"], queued: [] } }),
    });
    expect(bounced).toMatchObject({ ok: false, reason: "rejected" });
  });
});

describe("the email limiter", () => {
  it("gives a refunded send back to the address and the Mac", () => {
    const limiter = makeEmailLimiter({ perAddress: 1, perMac: 1, windowMs: 600_000 });
    expect(limiter.take("owner@example.com", 1).ok).toBe(true);
    expect(limiter.take("owner@example.com", 2).ok).toBe(false);
    limiter.refund("Owner@example.com", 1);
    expect(limiter.take("other@example.com", 3).ok).toBe(true);
  });

  it("allows 3 per address and 10 per Mac in the window, case-insensitively", () => {
    const limiter = makeEmailLimiter({ perAddress: 3, perMac: 10, windowMs: 600_000 });
    const t = 1_000_000;
    for (let i = 0; i < 3; i++) expect(limiter.take("Owner@Example.com", t + i).ok).toBe(true);
    const refused = limiter.take("owner@example.com", t + 10);
    expect(refused).toEqual({ ok: false, retryInMs: 600_000 - 10 });
    expect(limiter.take("owner@example.com", t + 600_001).ok).toBe(true);
    // In the window from t + 600_001: the owner's one send, then 9 others make the Mac's 10.
    for (let i = 0; i < 9; i++) expect(limiter.take(`other${i}@example.com`, t + 600_002).ok).toBe(true);
    expect(limiter.take("one-more@example.com", t + 600_003).ok).toBe(false);
  });

  it("caps failed (refunded) sends per Mac too, more loosely", () => {
    const limiter = makeEmailLimiter({ perAddress: 3, perMac: 10, windowMs: 600_000, failedPerMac: 5 });
    for (let i = 0; i < 5; i++) {
      expect(limiter.take("owner@example.com", 1 + i).ok).toBe(true);
      limiter.refund("owner@example.com", 1 + i);
    }
    expect(limiter.take("owner@example.com", 10)).toEqual({ ok: false, retryInMs: 600_000 + 1 - 10 });
    expect(limiter.take("other@example.com", 10).ok).toBe(false);
    // The window moves past the failures: sends are allowed again.
    expect(limiter.take("owner@example.com", 600_002).ok).toBe(true);
  });
});

describe("the Apple relay", () => {
  const relay = "https://signin.example.com";
  const authorize = "https://appleid.apple.com/auth/authorize?client_id=x&state=abc&response_mode=form_post";

  it("start: remembers the port in a __Host- cookie and goes to Apple", async () => {
    const response = await handle(new Request(`${relay}${START_PATH}?port=51234&to=${encodeURIComponent(authorize)}`));
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(authorize);
    expect(response.headers.get("set-cookie")).toBe(`${PORT_COOKIE}=51234; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=None`);
  });

  it("start: refuses any target but Apple's authorize endpoint, and a bad port", async () => {
    for (const query of [
      `port=51234&to=${encodeURIComponent("https://evil.example/auth/authorize")}`,
      `port=51234&to=${encodeURIComponent("https://appleid.apple.com/auth/token")}`,
      `port=80&to=${encodeURIComponent(authorize)}`,
      `port=99999&to=${encodeURIComponent(authorize)}`,
    ]) {
      expect((await handle(new Request(`${relay}${START_PATH}?${query}`))).status).toBe(400);
    }
  });

  it("callback: Apple's form goes on to the Mac's loopback callback as a GET, and the cookie is cleared", async () => {
    const body = new URLSearchParams({ code: "c0de", state: "abc", user: '{"name":{"firstName":"D"}}', extra: "dropped" });
    const response = await handle(
      new Request(`${relay}${RELAY_CALLBACK}`, { method: "POST", body, headers: { cookie: `${PORT_COOKIE}=51234`, "content-type": "application/x-www-form-urlencoded" } }),
    );
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe("http://localhost:51234/api/auth/oauth2/callback/apple");
    expect(Object.fromEntries(location.searchParams)).toEqual({ code: "c0de", state: "abc", user: '{"name":{"firstName":"D"}}' });
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("callback: without the port cookie nothing goes anywhere", async () => {
    const response = await handle(new Request(`${relay}${RELAY_CALLBACK}`, { method: "POST", body: new URLSearchParams({ code: "c" }) }));
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });
});
