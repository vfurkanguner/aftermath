import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type AppleClient, DB_FILE, type EmailSender } from "@aftermath/contracts";
import { Effect, Exit, Layer, Scope } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { AUTH_AFTERMATH_DDL, AUTH_BETTER_AUTH_DDL } from "../db/auth-schema.js";
import { AuthService, type AuthServiceShape, authServiceLayer } from "./auth-service.js";
import { makeAppleClientHolder, makeEmailSenderHolder, makeGoogleClientHolder } from "./google-client.js";

/*
 * Amendment 2026-12-10, end to end inside the server: the real `authServiceLayer` and Better Auth,
 * driven through `/auth/begin`, the callbacks and `/auth/done` as a browser would, with Apple's
 * OIDC endpoints and Cloudflare's API mocked (`fetch`). Covers sign-up off/on, Apple sign-in and a
 * foreign Apple ID, magic-link sign-up and sign-in, a used and an expired link, the per-address
 * limit, a test mail, and no network call at all while every method is off.
 */

const PORT = 47_123;
const ORIGIN = `http://localhost:${PORT}`;
const APPLE_ISSUER = "https://appleid.apple.com";
const APPLE_DISCOVERY = `${APPLE_ISSUER}/.well-known/openid-configuration`;
const CF_BASE = "http://127.0.0.1:9/cf";

const sender: EmailSender = { accountId: "0123456789abcdef0123456789abcdef", apiToken: "cf-token-0123456789abcdef", from: "signin@example.com" };

/** A tiny cookie jar: what a browser would send to `path`. */
class Jar {
  private readonly cookies = new Map<string, { value: string; path: string }>();
  take(response: Response): void {
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(";");
      const eq = pair!.indexOf("=");
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      const path = attrs.map((a) => a.trim()).find((a) => a.toLowerCase().startsWith("path="))?.slice(5) ?? "/";
      if (/max-age=0/i.test(line) || value === "") this.cookies.delete(name);
      else this.cookies.set(name, { value, path });
    }
  }
  header(path: string): string {
    return [...this.cookies.entries()]
      .filter(([, c]) => path.startsWith(c.path))
      .map(([n, c]) => `${n}=${c.value}`)
      .join("; ");
  }
}

interface Rig {
  readonly dataDir: string;
  readonly auth: AuthServiceShape;
  readonly apple: ReturnType<typeof makeAppleClientHolder>;
  readonly email: ReturnType<typeof makeEmailSenderHolder>;
  readonly mails: { to: string; text: string }[];
  readonly calls: string[];
  /** The Apple account the mocked token endpoint answers for next. */
  nextApple: { sub: string; email: string };
  /** While true, the mocked Cloudflare refuses every send (a bad token, say). */
  emailRefuses: boolean;
  readonly close: () => Promise<void>;
}

const appleKeys = generateKeyPairSync("ec", { namedCurve: "P-256" });
const idTokenKeys = generateKeyPairSync("ec", { namedCurve: "P-256" });
const ID_TOKEN_KID = "test-kid";

const appleClient: AppleClient = {
  servicesId: "com.example.aftermath.signin",
  teamId: "ABCDE12345",
  keyId: "KEY1234567",
  privateKey: appleKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  returnUrl: "https://signin.example.com/apple/callback",
};

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
const idToken = (claims: Record<string, unknown>): string => {
  const head = `${b64({ alg: "ES256", kid: ID_TOKEN_KID, typ: "JWT" })}.${b64(claims)}`;
  return `${head}.${sign("sha256", Buffer.from(head), { key: idTokenKeys.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
};

/** The nonce each authorize URL asked for, by state (the token endpoint puts it back in the ID token). */
const nonces = new Map<string, string>();

const makeRig = async (options: { attemptTtlMs?: number; apple?: boolean; email?: boolean } = {}): Promise<Rig> => {
  const dataDir = mkdtempSync(join(tmpdir(), "aftermath-auth-flows-"));
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  for (const statement of [...AUTH_BETTER_AUTH_DDL, ...AUTH_AFTERMATH_DDL]) db.exec(statement);
  db.exec(`DROP TABLE auth_binding; CREATE TABLE auth_binding (session_id TEXT PRIMARY KEY REFERENCES auth_session(id) ON DELETE CASCADE,
    method TEXT NOT NULL CHECK (method IN ('google', 'passkey', 'apple', 'magic-link')), bound_at TEXT NOT NULL)`);
  db.close();
  const mails: { to: string; text: string }[] = [];
  const calls: string[] = [];
  const rig = { mails, calls, nextApple: { sub: "apple-sub-owner", email: "owner@privaterelay.appleid.com" } } as unknown as Rig & { nextApple: { sub: string; email: string } };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (url === APPLE_DISCOVERY) {
        return Response.json({
          issuer: APPLE_ISSUER,
          authorization_endpoint: `${APPLE_ISSUER}/auth/authorize`,
          token_endpoint: `${APPLE_ISSUER}/auth/token`,
          jwks_uri: `${APPLE_ISSUER}/auth/keys`,
          response_types_supported: ["code"],
          subject_types_supported: ["pairwise"],
          id_token_signing_alg_values_supported: ["ES256"],
        });
      }
      if (url === `${APPLE_ISSUER}/auth/keys`) {
        return Response.json({ keys: [{ ...idTokenKeys.publicKey.export({ format: "jwk" }), kid: ID_TOKEN_KID, alg: "ES256", use: "sig" }] });
      }
      if (url === `${APPLE_ISSUER}/auth/token`) {
        const form = new URLSearchParams(String(init?.body ?? ""));
        // The client secret is the minted ES256 JWT, never a static value.
        if ((form.get("client_secret") ?? "").split(".").length !== 3) return Response.json({ error: "invalid_client" }, { status: 400 });
        const now = Math.floor(Date.now() / 1000);
        return Response.json({
          access_token: "at",
          token_type: "Bearer",
          id_token: idToken({
            iss: APPLE_ISSUER,
            aud: appleClient.servicesId,
            sub: rig.nextApple.sub,
            email: rig.nextApple.email,
            email_verified: "true",
            iat: now,
            exp: now + 600,
            nonce: nonces.get(form.get("code") ?? ""),
          }),
        });
      }
      if (url.startsWith(`${CF_BASE}/accounts/`)) {
        if (rig.emailRefuses) return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }], result: null }, { status: 403 });
        const body = JSON.parse(String(init?.body)) as { to: string; text: string };
        mails.push({ to: body.to, text: body.text });
        return Response.json({ success: true, errors: [], result: { delivered: [body.to], permanent_bounces: [], queued: [] } });
      }
      return new Response(null, { status: 599 });
    }),
  );
  const apple = makeAppleClientHolder(options.apple === true ? appleClient : null);
  const email = makeEmailSenderHolder(options.email === true ? sender : null);
  const scope = Effect.runSync(Scope.make());
  const context = await Effect.runPromise(
    Layer.buildWithScope(
      authServiceLayer({
        dataDir,
        secrets: { sealer: undefined, googleClient: makeGoogleClientHolder(null), appleClient: apple, emailSender: email },
        discoveryUrl: "http://127.0.0.1:9/google",
        appleDiscoveryUrl: APPLE_DISCOVERY,
        emailApiBase: CF_BASE,
        attemptTtlMs: options.attemptTtlMs,
      }),
      scope,
    ),
  );
  const auth = (context as unknown as { mapUnsafe: Map<string, AuthServiceShape> }).mapUnsafe.get(AuthService.key)!;
  auth.setPort(PORT, false);
  return Object.assign(rig, {
    dataDir,
    auth,
    apple,
    email,
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      rmSync(dataDir, { recursive: true, force: true });
    },
  });
};

const get = (rig: Rig, jar: Jar, target: string): Promise<Response> => {
  const url = new URL(target, ORIGIN);
  const request = new Request(url, { headers: { cookie: jar.header(url.pathname) } });
  return url.pathname.startsWith("/api/auth/") ? rig.auth.handleApi(request) : rig.auth.handleCeremony(request);
};

/** Follows `/auth/begin` → … → `/auth/done` the way a browser would; returns the last page's text. */
const follow = async (rig: Rig, jar: Jar, start: string): Promise<{ status: number; html: string; trail: string[] }> => {
  const trail: string[] = [];
  let next: string | null = start;
  for (let hop = 0; hop < 10 && next !== null; hop++) {
    trail.push(next);
    const response = await get(rig, jar, next);
    jar.take(response);
    if (response.status !== 302) return { status: response.status, html: await response.text(), trail };
    next = response.headers.get("location");
  }
  throw new Error(`no page after ${trail.join(" → ")}`);
};

const startUrl = (rig: Rig, method: "apple" | "magic-link" | "passkey" | "google", purpose: "sign-in" | "link-apple" | "verify-email" = "sign-in", email?: string) =>
  Effect.runPromise(rig.auth.start(method, purpose, email)).then((r) => r.url);
const startFails = (rig: Rig, method: "apple" | "magic-link" | "passkey" | "google", purpose: "sign-in" | "link-apple" | "verify-email" = "sign-in", email?: string) =>
  Effect.runPromise(Effect.flip(rig.auth.start(method, purpose, email))).then((e) => e.reason);
const options = (rig: Rig) => Effect.runPromise(rig.auth.options);
const signedIn = (rig: Rig) => Effect.runPromise(rig.auth.signedIn);
const linkOf = (text: string): string => /http:\/\/localhost:\d+\S+/.exec(text)![0];

/** Apple's side of a sign-in: the relay URL `/auth/begin` sent the browser to, answered with `code`. */
const appleRound = async (rig: Rig, jar: Jar, url: string): Promise<string> => {
  const begin = await get(rig, jar, url);
  jar.take(begin);
  expect(begin.status).toBe(302);
  const relay = new URL(begin.headers.get("location")!);
  expect(`${relay.origin}${relay.pathname}`).toBe("https://signin.example.com/apple/start");
  expect(relay.searchParams.get("port")).toBe(String(PORT));
  const authorize = new URL(relay.searchParams.get("to")!);
  expect(`${authorize.origin}${authorize.pathname}`).toBe(`${APPLE_ISSUER}/auth/authorize`);
  expect(authorize.searchParams.get("redirect_uri")).toBe(appleClient.returnUrl);
  expect(authorize.searchParams.get("response_mode")).toBe("form_post");
  const code = randomBytes(8).toString("hex");
  nonces.set(code, authorize.searchParams.get("nonce") ?? "");
  // The relay turns Apple's form_post into this GET on the loopback listener.
  return `/api/auth/oauth2/callback/apple?code=${code}&state=${authorize.searchParams.get("state")}`;
};

let rig: Rig | undefined;
beforeEach(() => {
  rig = undefined;
});
afterEach(async () => {
  await rig?.close();
  vi.unstubAllGlobals();
});

describe("every method off", () => {
  it("changes nothing and makes no network call", async () => {
    rig = await makeRig();
    expect(await options(rig)).toEqual({
      google: false,
      ownerExists: false,
      accountHasGoogle: false,
      apple: false,
      magicLink: false,
      allowSignUp: false,
      accountHasApple: false,
      ownerEmailVerified: false,
    });
    expect(await startFails(rig, "apple")).toBe("apple-not-set-up");
    expect(await startFails(rig, "magic-link", "sign-in", "a@example.com")).toBe("email-not-set-up");
    const jar = new Jar();
    // A passkey sign-up still opens (the zero-setup default).
    expect((await follow(rig, jar, await startUrl(rig, "passkey"))).status).toBe(200);
    for (const path of ["/api/auth/magic-link/verify?token=x", "/api/auth/oauth2/callback/apple?code=x&state=y", "/api/auth/sign-in/magic-link"]) {
      expect((await get(rig, jar, path)).status).toBe(404);
    }
    expect(rig.calls).toEqual([]);
  });
});

describe("Sign in with Apple", () => {
  it("makes the first owner only with Allow sign-up on, then signs in only that Apple ID", async () => {
    rig = await makeRig({ apple: true });
    expect(await startFails(rig, "apple")).toBe("sign-up-off");
    await Effect.runPromise(rig.auth.setAllowSignUp(true));

    const jar = new Jar();
    const callback = await appleRound(rig, jar, await startUrl(rig, "apple"));
    const done = await follow(rig, jar, callback);
    expect(done.html).toContain("re signed in to Aftermath");
    expect(await signedIn(rig)).toBe(true);
    expect(await options(rig)).toMatchObject({ ownerExists: true, accountHasApple: true, ownerEmailVerified: true });

    // The owner again: signs in.
    await Effect.runPromise(rig.auth.signOut);
    const again = await follow(rig, jar, await appleRound(rig, jar, await startUrl(rig, "apple")));
    expect(again.html).toContain("re signed in to Aftermath");

    // Another Apple ID: refused, even with sign-up on.
    await Effect.runPromise(rig.auth.signOut);
    rig.nextApple = { sub: "apple-sub-stranger", email: "stranger@example.com" };
    const refused = await follow(rig, jar, await appleRound(rig, jar, await startUrl(rig, "apple")));
    expect(refused.html).toContain("This Mac belongs to another account");
    expect(refused.html).toContain("link Apple");
    expect(await signedIn(rig)).toBe(false);
  });

  it("with sign-up off, the callback is refused too (a sign-up started before the switch went off)", async () => {
    rig = await makeRig({ apple: true });
    await Effect.runPromise(rig.auth.setAllowSignUp(true));
    const jar = new Jar();
    const callback = await appleRound(rig, jar, await startUrl(rig, "apple"));
    await Effect.runPromise(rig.auth.setAllowSignUp(false));
    const done = await follow(rig, jar, callback);
    expect(done.html).toContain("Sign-up is off on this Mac");
    expect(await options(rig)).toMatchObject({ ownerExists: false });
  });
});

describe("email magic links", () => {
  it("signs up with sign-up on, then signs the owner in; a used link does nothing", async () => {
    rig = await makeRig({ email: true });
    expect(await startFails(rig, "magic-link", "sign-in", "owner@example.com")).toBe("sign-up-off");
    await Effect.runPromise(rig.auth.setAllowSignUp(true));
    expect(await startFails(rig, "magic-link", "sign-in", "not an address")).toBe("email-invalid");

    const jar = new Jar();
    const sent = await follow(rig, jar, await startUrl(rig, "magic-link", "sign-in", "owner@example.com"));
    expect(sent.html).toContain("Check your inbox");
    expect(sent.html).toContain("o•••@example.com");
    expect(sent.html).not.toContain("owner@example.com");
    expect(rig.mails).toHaveLength(1);
    expect(rig.mails[0]!.to).toBe("owner@example.com");
    const link = linkOf(rig.mails[0]!.text);
    expect(link.startsWith(`${ORIGIN}/api/auth/magic-link/verify?token=`)).toBe(true);

    const done = await follow(rig, jar, link);
    expect(done.html).toContain("re signed in to Aftermath");
    expect(await options(rig)).toMatchObject({ ownerExists: true, ownerEmailVerified: true });
    // The new account is named after the address's local part, never "".
    expect((await Effect.runPromise(rig.auth.account))?.name).toBe("owner");

    // Used: never again.
    await Effect.runPromise(rig.auth.signOut);
    const reused = await follow(rig, jar, link);
    expect(reused.html).toContain("This link was used or has expired");
    expect(await signedIn(rig)).toBe(false);

    // The owner signs in again; a typed address is ignored (the owner's is used).
    const second = await follow(rig, jar, await startUrl(rig, "magic-link", "sign-in", "someone-else@example.com"));
    expect(second.html).toContain("Check your inbox");
    expect(rig.mails[1]!.to).toBe("owner@example.com");
    expect((await follow(rig, jar, linkOf(rig.mails[1]!.text))).html).toContain("re signed in to Aftermath");
  });

  it("refuses a link opened without its attempt's cookie (another browser)", async () => {
    rig = await makeRig({ email: true });
    await Effect.runPromise(rig.auth.setAllowSignUp(true));
    await follow(rig, new Jar(), await startUrl(rig, "magic-link", "sign-in", "owner@example.com"));
    const elsewhere = await follow(rig, new Jar(), linkOf(rig.mails[0]!.text));
    expect(elsewhere.html).toContain("This link was used or has expired");
    expect(await signedIn(rig)).toBe(false);
  });

  it("an expired link does nothing", async () => {
    rig = await makeRig({ email: true, attemptTtlMs: 50 });
    await Effect.runPromise(rig.auth.setAllowSignUp(true));
    const jar = new Jar();
    await follow(rig, jar, await startUrl(rig, "magic-link", "sign-in", "owner@example.com"));
    await new Promise((resolve) => setTimeout(resolve, 120));
    const expired = await follow(rig, jar, linkOf(rig.mails[0]!.text));
    expect(expired.html).toContain("This link was used or has expired");
    expect(await options(rig)).toMatchObject({ ownerExists: false });
  });

  it("sends at most 3 links (and test mails) per address per window", async () => {
    rig = await makeRig({ email: true });
    await Effect.runPromise(rig.auth.setAllowSignUp(true));
    await Effect.runPromise(rig.auth.sendTestEmail("owner@example.com"));
    for (let i = 0; i < 2; i++) {
      expect((await follow(rig, new Jar(), await startUrl(rig, "magic-link", "sign-in", "Owner@Example.com"))).html).toContain("Check your inbox");
    }
    const fourth = await follow(rig, new Jar(), await startUrl(rig, "magic-link", "sign-in", "owner@example.com"));
    expect(fourth.html).toContain("Too many links to this address");
    expect(rig.mails).toHaveLength(3);
    const test = await Effect.runPromise(Effect.flip(rig.auth.sendTestEmail("owner@example.com")));
    expect(test.reason).toBe("rate-limited");
  });

  it("a send Cloudflare refuses does not count against the limit", async () => {
    rig = await makeRig({ email: true });
    await Effect.runPromise(rig.auth.setAllowSignUp(true));
    rig.emailRefuses = true;
    for (let i = 0; i < 4; i++) {
      expect((await Effect.runPromise(Effect.flip(rig.auth.sendTestEmail("owner@example.com")))).reason).toBe("rejected");
      expect((await follow(rig, new Jar(), await startUrl(rig, "magic-link", "sign-in", "owner@example.com"))).html).toContain("The sign-in link could");
    }
    // The setup fixed: the address still has its 3 sends.
    rig.emailRefuses = false;
    for (let i = 0; i < 3; i++) await Effect.runPromise(rig.auth.sendTestEmail("owner@example.com"));
    expect(rig.mails).toHaveLength(3);
  });

  it("says the minutes the link really has left, and that it opens only in this browser", async () => {
    rig = await makeRig({ email: true, attemptTtlMs: 5 * 60_000 });
    await Effect.runPromise(rig.auth.setAllowSignUp(true));
    const jar = new Jar();
    const sent = await follow(rig, jar, await startUrl(rig, "magic-link", "sign-in", "owner@example.com"));
    // The attempt started before the send: at most 5 whole minutes are left (4 once a millisecond passed).
    expect(sent.html).toMatch(/expires in [45] minutes/);
    expect(rig.mails[0]!.text).toMatch(/expires in [45] minutes/);
    expect(sent.html).not.toContain("Hide My Email");
    const elsewhere = await follow(rig, new Jar(), linkOf(rig.mails[0]!.text));
    expect(elsewhere.html).toContain("only in the browser where you started");
  });

  it("warns that Apple's Hide My Email relay needs the sender registered", async () => {
    rig = await makeRig({ email: true });
    await Effect.runPromise(rig.auth.setAllowSignUp(true));
    const sent = await follow(rig, new Jar(), await startUrl(rig, "magic-link", "sign-in", "abc123@privaterelay.appleid.com"));
    expect(sent.html).toContain("Check your inbox");
    expect(sent.html).toContain("Hide My Email");
  });

  it("a magic-link owner may delete their only passkey while email links are set up", async () => {
    rig = await makeRig({ email: true });
    await Effect.runPromise(rig.auth.setAllowSignUp(true));
    const jar = new Jar();
    await follow(rig, jar, await startUrl(rig, "magic-link", "sign-in", "owner@example.com"));
    expect((await follow(rig, jar, linkOf(rig.mails[0]!.text))).html).toContain("re signed in to Aftermath");
    const me = (await Effect.runPromise(rig.auth.account))!;
    const addPasskey = (id: string) => {
      const db = new DatabaseSync(join(rig!.dataDir, DB_FILE));
      db.prepare(
        `INSERT INTO auth_passkey (id, publicKey, userId, credentialID, counter, deviceType, backedUp) VALUES (?, 'pk', ?, ?, 0, 'singleDevice', 0)`,
      ).run(id, me.userId, `cred-${id}`);
      db.close();
    };
    addPasskey("p1");
    await Effect.runPromise(rig.auth.deletePasskey("p1"));
    expect(await Effect.runPromise(rig.auth.listPasskeys)).toEqual([]);

    // With the sender cleared, the email link is no way in: the last passkey stays.
    addPasskey("p2");
    rig.email.set(null);
    expect((await Effect.runPromise(Effect.flip(rig.auth.deletePasskey("p2")))).reason).toBe("last-credential");
  });

  it("refused sends are capped per Mac too, so a revoked token cannot make unbounded calls", async () => {
    rig = await makeRig({ email: true });
    rig.emailRefuses = true;
    for (let i = 0; i < 20; i++) {
      expect((await Effect.runPromise(Effect.flip(rig.auth.sendTestEmail(`owner${i}@example.com`)))).reason).toBe("rejected");
    }
    const calls = rig.calls.length;
    expect((await Effect.runPromise(Effect.flip(rig.auth.sendTestEmail("owner@example.com")))).reason).toBe("rate-limited");
    expect(rig.calls.length).toBe(calls);
  });

  it("a passkey-first owner verifies their email before magic-link sign-in", async () => {
    rig = await makeRig({ email: true });
    // A passkey-first owner, signed in: a self-asserted email, not verified.
    const db = new DatabaseSync(join(rig.dataDir, DB_FILE));
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO auth_user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u1', 'Deniz', 'owner@example.com', 0, ?, ?)`).run(now, now);
    db.prepare(
      `INSERT INTO auth_passkey (id, publicKey, userId, credentialID, counter, deviceType, backedUp) VALUES ('p1', 'pk', 'u1', 'cred', 0, 'singleDevice', 0)`,
    ).run();
    db.prepare(`INSERT INTO auth_session (id, expiresAt, token, createdAt, updatedAt, userId) VALUES ('s1', ?, 'sha256.x', ?, ?, 'u1')`).run(now, now, now);
    db.prepare(`INSERT INTO auth_binding (session_id, method, bound_at) VALUES ('s1', 'passkey', ?)`).run(now);
    db.close();

    expect(await startFails(rig, "magic-link")).toBe("email-not-verified");
    const jar = new Jar();
    const sent = await follow(rig, jar, await startUrl(rig, "magic-link", "verify-email"));
    expect(sent.html).toContain("Check your inbox");
    const link = linkOf(rig.mails[0]!.text);
    expect(link.startsWith(`${ORIGIN}/auth/verify-email?token=`)).toBe(true);
    expect((await follow(rig, jar, link)).html).toContain("Email verified");
    expect(await options(rig)).toMatchObject({ ownerEmailVerified: true });
    // Single use.
    expect((await follow(rig, jar, link)).html).toContain("This link was used or has expired");

    // Now a magic link signs the owner in, and the passkey is still there.
    await Effect.runPromise(rig.auth.signOut);
    await follow(rig, jar, await startUrl(rig, "magic-link"));
    expect((await follow(rig, jar, linkOf(rig.mails[1]!.text))).html).toContain("re signed in to Aftermath");
    expect(await options(rig)).toMatchObject({ ownerExists: true });
  });
});
