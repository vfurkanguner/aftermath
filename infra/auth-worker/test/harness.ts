import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handle } from "../src/app.js";
import type { CloudProvider } from "../src/cloud/provider.js";
import type { D1Database, D1PreparedStatement, D1Result, Env } from "../src/env.js";
import { b64url, randomToken, sha256b64url, unverifiedPayload } from "../src/jose.js";
import { APPLE_KEYS, APPLE_TOKEN, FLOW_COOKIE, GOOGLE_TOKEN } from "../src/providers.js";

/*
 * The Worker under test: the real routes over an in-memory SQLite database with the real migration
 * (behind D1's API), fake Google/Apple endpoints, a fake `send_email` binding and rate limiters,
 * and a clock the test moves.
 */

class Statement implements D1PreparedStatement {
  constructor(
    private readonly db: DatabaseSync,
    private readonly sql: string,
    private readonly values: unknown[] = [],
  ) {}
  bind(...values: unknown[]): D1PreparedStatement {
    return new Statement(this.db, this.sql, values);
  }
  async first<T>(): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...(this.values as never[]));
    return row === undefined ? null : ({ ...row } as T);
  }
  async all<T>(): Promise<D1Result<T>> {
    return { results: this.db.prepare(this.sql).all(...(this.values as never[])).map((row) => ({ ...row }) as T), meta: { changes: 0 } };
  }
  async run(): Promise<D1Result> {
    return { results: [], meta: { changes: Number(this.runSync()) } };
  }
  runSync(): number | bigint {
    return this.db.prepare(this.sql).run(...(this.values as never[])).changes;
  }
}

export const d1 = (db: DatabaseSync): D1Database => ({
  prepare: (sql) => new Statement(db, sql),
  batch: async (statements) => {
    db.exec("BEGIN");
    try {
      const changes = statements.map((s) => (s as Statement).runSync());
      db.exec("COMMIT");
      return changes.map((n) => ({ results: [], meta: { changes: Number(n) } }));
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
});

export const ISSUER = "https://auth.example.test";
export const MIGRATIONS = ["0001_init.sql", "0002_cloud.sql", "0003_cloud_requests.sql", "0004_team_permissions.sql", "0005_team_policy.sql", "0006_shared_boards.sql", "0007_shared_board_access.sql", "0008_push_devices.sql", "0009_relay_access.sql", "0010_team_logo_invite_links.sql", "0011_server_started.sql", "0011_shares.sql", "0012_cloud_hours.sql", "0013_cloud_packages.sql", "0014_cloud_backups.sql", "0015_cloud_unpaid.sql", "0016_cloud_identity.sql", "0017_share_access.sql", "0018_hooks.sql"];
export const DESKTOP_REDIRECT = "http://127.0.0.1:51234/api/auth/oauth2/callback/aftermath";
export const START_MS = Date.UTC(2026, 11, 11, 12, 0, 0);

const EC = { name: "ECDSA", namedCurve: "P-256" } as const;
const RSA = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" } as const;
const enc = new TextEncoder();

const jwtOf = async (alg: "ES256" | "RS256", key: CryptoKey, header: Record<string, unknown>, payload: Record<string, unknown>): Promise<string> => {
  const input = `${b64url(enc.encode(JSON.stringify({ alg, ...header })))}.${b64url(enc.encode(JSON.stringify(payload)))}`;
  const params = alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" };
  return `${input}.${b64url(await crypto.subtle.sign(params, key, enc.encode(input)))}`;
};

/** Armors a PKCS#8 key the test just generated (as a `.p8` file holds it); no key is ever written in this file. */
const PKCS8_LABEL = ["PRIVATE", "KEY"].join(" ");
const armor = (edge: "BEGIN" | "END"): string => `${"-".repeat(5)}${edge} ${PKCS8_LABEL}${"-".repeat(5)}`;
const pem = (der: ArrayBuffer): string =>
  `${armor("BEGIN")}\n${btoa(String.fromCharCode(...new Uint8Array(der))).replace(/(.{64})/g, "$1\n")}\n${armor("END")}\n`;

export interface ProviderIdentity {
  sub: string;
  email?: string;
  email_verified?: boolean | string;
}

export const pkce = async (): Promise<{ verifier: string; challenge: string }> => {
  const verifier = randomToken(32);
  return { verifier, challenge: await sha256b64url(verifier) };
};

export const setup = async (overrides: Partial<Env> = {}) => {
  const sqlite = new DatabaseSync(":memory:");
  for (const migration of MIGRATIONS) sqlite.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), "utf8"));

  const signing = await crypto.subtle.generateKey(EC, true, ["sign", "verify"]);
  const signingJwk = { ...(await crypto.subtle.exportKey("jwk", signing.privateKey)), kid: `k-${randomToken(6)}` };
  const appleKey = await crypto.subtle.generateKey(EC, true, ["sign", "verify"]);
  const appleRsa = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"]);
  const appleRsaKid = `apple-${randomToken(6)}`;
  const appleJwks = { keys: [{ ...(await crypto.subtle.exportKey("jwk", appleRsa.publicKey)), kid: appleRsaKid, alg: "RS256", use: "sig" }] };

  let nowMs = START_MS;
  const nowS = (): number => Math.floor(nowMs / 1000);
  const mail: { to: string; from: { email: string; name?: string }; subject: string; text: string; html: string }[] = [];
  const limits = { email: true, token: true };
  const limiterKeys: string[] = [];

  /** What the fake providers sign in as next, and what they saw. */
  const google = { identity: { sub: "g-1", email: "ada@example.com", email_verified: true } as ProviderIdentity, nonce: "", challenge: "", seen: [] as URLSearchParams[] };
  const apple = { identity: { sub: "a-1", email: "ada@example.com", email_verified: "true" } as ProviderIdentity, nonce: "", seen: [] as URLSearchParams[], secretClaims: undefined as Record<string, unknown> | undefined };

  /** Other outbound endpoints a test fakes (APNs, Stripe). */
  const fakes = {
    apns: undefined as ((url: string, init: RequestInit) => Promise<Response>) | undefined,
    cloudflare: undefined as ((url: string, init: RequestInit) => Promise<Response>) | undefined,
    stripe: undefined as ((url: string, init: RequestInit) => Promise<Response>) | undefined,
    slack: undefined as ((url: string, init: RequestInit) => Promise<Response>) | undefined,
  };

  const providerFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    const body = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
    if (url === GOOGLE_TOKEN) {
      google.seen.push(body);
      if (body.get("code") !== "google-code" || body.get("client_secret") !== "google-secret") return Response.json({ error: "invalid_grant" }, { status: 400 });
      if ((await sha256b64url(body.get("code_verifier") ?? "")) !== google.challenge) return Response.json({ error: "invalid_grant" }, { status: 400 });
      const idToken = await jwtOf("ES256", appleKey.privateKey, { kid: "google" }, {
        iss: "https://accounts.google.com",
        aud: "google-client",
        nonce: google.nonce,
        iat: nowS(),
        exp: nowS() + 3600,
        ...google.identity,
      });
      return Response.json({ id_token: idToken, access_token: "unused" });
    }
    if (url === APPLE_TOKEN) {
      apple.seen.push(body);
      const secret = body.get("client_secret") ?? "";
      const [h, p, s] = secret.split(".");
      const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, appleKey.publicKey, Uint8Array.from(atob(s!.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)), enc.encode(`${h}.${p}`));
      apple.secretClaims = unverifiedPayload(secret) ?? undefined;
      if (!ok || body.get("code") !== "apple-code") return Response.json({ error: "invalid_client" }, { status: 400 });
      const idToken = await appleIdToken({ aud: "com.example.aftermath.signin", nonce: apple.nonce, ...apple.identity });
      return Response.json({ id_token: idToken });
    }
    if (url === APPLE_KEYS) return Response.json(appleJwks);
    if (fakes.apns !== undefined && url.startsWith("https://api.push.apple.com/")) return fakes.apns(url, init ?? {});
    if (fakes.cloudflare !== undefined && url.startsWith("https://api.cloudflare.com/")) return fakes.cloudflare(url, init ?? {});
    if (fakes.stripe !== undefined && url.startsWith("https://api.stripe.com/")) return fakes.stripe(url, init ?? {});
    if (fakes.slack !== undefined && url.startsWith("https://slack.com/api/")) return fakes.slack(url, init ?? {});
    return new Response("unexpected fetch", { status: 599 });
  };

  /** An ID token as Apple signs it (RS256), for `apple.identity` unless overridden. */
  const appleIdToken = (claims: Record<string, unknown> = {}, key: CryptoKey = appleRsa.privateKey, kid = appleRsaKid): Promise<string> =>
    jwtOf("RS256", key, { kid }, { iss: "https://appleid.apple.com", aud: "com.example.aftermath", iat: nowS(), exp: nowS() + 600, ...apple.identity, ...claims });

  const env: Env = {
    DB: d1(sqlite),
    EMAIL: {
      send: async (message) => {
        mail.push(message);
        return { messageId: "m" };
      },
    },
    EMAIL_IP_LIMITER: {
      limit: async ({ key }) => {
        limiterKeys.push(key);
        return { success: limits.email };
      },
    },
    TOKEN_LIMITER: {
      limit: async ({ key }) => {
        limiterKeys.push(key);
        return { success: limits.token };
      },
    },
    SIGNING_KEY: JSON.stringify(signingJwk),
    GOOGLE_CLIENT_ID: "google-client",
    GOOGLE_CLIENT_SECRET: "google-secret",
    APPLE_SERVICES_ID: "com.example.aftermath.signin",
    APPLE_TEAM_ID: "TEAM123456",
    APPLE_KEY_ID: "KEY1234567",
    APPLE_PRIVATE_KEY: pem(await crypto.subtle.exportKey("pkcs8", appleKey.privateKey)),
    APPLE_BUNDLE_ID: "com.example.aftermath",
    EMAIL_ENABLED: "1",
    EMAIL_FROM: "Aftermath <signin@example.com>",
    ...overrides,
  };

  /** The cloud provider the routes see (none until a test sets one). */
  const cloud = { provider: null as CloudProvider | null };

  /**
   * Work deferred past the answer (`waitUntil`). By default each call waits for it before it
   * returns (a run that finished); with `cutOff` it is dropped, as when the client disconnects and
   * the runtime cancels it.
   */
  const deferred = { cutOff: false, pending: [] as (() => Promise<unknown>)[] };

  const call = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const response = await handle(new Request(path.startsWith("https://") ? path : `${ISSUER}${path}`, { ...init, headers: { "cf-connecting-ip": "203.0.113.7", ...(init.headers as Record<string, string> | undefined) } }), env, {
      now: () => nowMs,
      fetch: providerFetch as typeof fetch,
      cloud: cloud.provider,
      deferWork: (work) => void deferred.pending.push(work),
    });
    const pending = deferred.pending.splice(0);
    // Cut off: the runtime cancelled the work before it ran (it never starts).
    if (!deferred.cutOff) for (const work of pending) await work().catch(() => undefined);
    return response;
  };

  const form = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> =>
    call(path, { method: "POST", body: new URLSearchParams(fields).toString(), headers: { "content-type": "application/x-www-form-urlencoded", ...headers } });

  const authorizeQuery = (fields: Record<string, string | undefined>): string =>
    `/authorize?${new URLSearchParams(Object.entries(fields).filter((e): e is [string, string] => e[1] !== undefined)).toString()}`;

  /** A full browser sign-in through Google or Apple; the app's redirect it ends at. */
  const webSignIn = async (
    provider: "google" | "apple",
    { clientId = "aftermath-desktop", redirectUri = DESKTOP_REDIRECT, nonce = "app-nonce" }: { clientId?: string; redirectUri?: string; nonce?: string } = {},
  ) => {
    const { verifier, challenge } = await pkce();
    const started = await call(
      authorizeQuery({ client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: "openid email", state: "app-state", nonce, code_challenge: challenge, code_challenge_method: "S256", provider }),
    );
    const to = new URL(started.headers.get("location")!);
    const cookie = /__Host-aftermath_flow=([^;]*)/.exec(started.headers.get("set-cookie") ?? "")![1]!;
    const cookieHeader = { cookie: `${FLOW_COOKIE}=${cookie}` };
    let back: Response;
    if (provider === "google") {
      google.nonce = to.searchParams.get("nonce")!;
      google.challenge = to.searchParams.get("code_challenge")!;
      back = await call(`/callback/google?code=google-code&state=${encodeURIComponent(to.searchParams.get("state")!)}`, { headers: cookieHeader });
    } else {
      apple.nonce = to.searchParams.get("nonce")!;
      back = await form("/callback/apple", { code: "apple-code", state: to.searchParams.get("state")! }, cookieHeader);
    }
    const location = back.headers.get("location");
    const landed = location === null ? null : new URL(location);
    return { started, to, back, landed, code: landed?.searchParams.get("code") ?? null, verifier, clientId, redirectUri, cookie };
  };

  const exchange = (code: string, verifier: string, { clientId = "aftermath-desktop", redirectUri = DESKTOP_REDIRECT } = {}): Promise<Response> =>
    form("/token", { grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: redirectUri });

  const refresh = (token: string, clientId = "aftermath-desktop"): Promise<Response> => form("/token", { grant_type: "refresh_token", refresh_token: token, client_id: clientId });

  /** Signed in through Google as `identity`: the token response. */
  const tokensFor = async (identity: ProviderIdentity = google.identity): Promise<{ id_token: string; access_token: string; refresh_token: string }> => {
    google.identity = identity;
    const flow = await webSignIn("google");
    return (await exchange(flow.code!, flow.verifier)).json() as Promise<{ id_token: string; access_token: string; refresh_token: string }>;
  };

  return {
    env,
    sqlite,
    call,
    form,
    authorizeQuery,
    webSignIn,
    exchange,
    refresh,
    tokensFor,
    appleIdToken,
    appleRsaKid,
    google,
    apple,
    mail,
    limits,
    limiterKeys,
    signingJwk,
    cloud,
    fakes,
    deferred,
    advance: (seconds: number) => {
      nowMs += seconds * 1000;
    },
    nowS,
  };
};

/** A fresh P-256 key as a `.p8` file holds it (PKCS#8 PEM), with its public half. */
export const p8Key = async (): Promise<{ pem: string; publicKey: CryptoKey }> => {
  const key = await crypto.subtle.generateKey(EC, true, ["sign", "verify"]);
  return { pem: pem(await crypto.subtle.exportKey("pkcs8", key.privateKey)), publicKey: key.publicKey };
};

export const claims = (jwt: string): Record<string, unknown> => unverifiedPayload(jwt)!;
export const header = (jwt: string): Record<string, unknown> => JSON.parse(atob(jwt.split(".")[0]!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
