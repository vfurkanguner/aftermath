import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DB_FILE, type SERVER_TO_SHELL } from "@aftermath/contracts";
import { Effect, Exit, Layer, Scope } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { AUTH_AFTERMATH_DDL, AUTH_BETTER_AUTH_DDL } from "../db/auth-schema.js";
import { makeAccountTokenStore } from "./account-token.js";
import { AuthService, type AuthServiceShape, authServiceLayer } from "./auth-service.js";

/*
 * Spec 2026-12-11 ("Desktop"), end to end inside the server: the real `authServiceLayer` and
 * Better Auth with the one `aftermath` provider, driven through `/auth/begin`, the Worker's
 * authorize redirect, the loopback callback and `/auth/done` as a browser would, with the auth
 * Worker mocked (`fetch`): discovery, JWKS, the token endpoint (code + PKCE, refresh rotation),
 * revocation and the directory. Covers: no Worker → no account sign-in and no network; sign-in
 * keeps the refresh token only in the token store (the main's Keychain), never on disk; the
 * directory row is written with a rotated token and deleted at sign-out, the token revoked; a
 * second Worker account is refused while one is signed in, and owns the Mac once it signed out.
 */

const PORT = 47_123;
const ORIGIN = `http://localhost:${PORT}`;
const WORKER = "https://auth.example.test";
const DISCOVERY = `${WORKER}/.well-known/openid-configuration`;
const CALLBACK = `${ORIGIN}/api/auth/oauth2/callback/aftermath`;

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

const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
const KID = "worker-kid";
const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
const jwt = (claims: Record<string, unknown>): string => {
  const head = `${b64({ alg: "ES256", kid: KID, typ: "JWT" })}.${b64(claims)}`;
  return `${head}.${sign("sha256", Buffer.from(head), { key: keys.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
};

interface Code {
  readonly sub: string;
  readonly email: string;
  readonly nonce: string | undefined;
  readonly challenge: string;
  readonly redirectUri: string;
}

/** The mocked Worker: what it was asked, and its live refresh tokens. */
interface World {
  readonly calls: string[];
  readonly codes: Map<string, Code>;
  /** Live refresh tokens → account `sub`. */
  readonly refresh: Map<string, string>;
  readonly revoked: string[];
  /** The directory: host id → row, as last written. */
  readonly macs: Map<string, { name: string; noisePub: string; routes: unknown; sub: string }>;
  readonly forms: URLSearchParams[];
  /** Who the next authorize signs in as. */
  next: { sub: string; email: string };
  /** The discovery's `aftermath_providers` (absent unless a test sets it). */
  providers?: unknown;
}

interface Rig {
  readonly dataDir: string;
  readonly auth: AuthServiceShape;
  readonly world: World;
  /** What the server told the main (`account-token`). */
  readonly posted: SERVER_TO_SHELL[];
  readonly tokens: ReturnType<typeof makeAccountTokenStore>;
  readonly close: () => Promise<void>;
}

const makeWorld = (): World => ({
  calls: [],
  codes: new Map(),
  refresh: new Map(),
  revoked: [],
  macs: new Map(),
  forms: [],
  next: { sub: "acct-owner", email: "owner@example.com" },
});

const nowS = () => Math.floor(Date.now() / 1000);

const issue = (world: World, sub: string, email: string, nonce: string | undefined) => {
  const refreshToken = `rt-${randomBytes(12).toString("hex")}`;
  world.refresh.set(refreshToken, sub);
  return {
    id_token: jwt({ iss: WORKER, aud: "aftermath-desktop", sub, email, email_verified: true, iat: nowS(), exp: nowS() + 600, ...(nonce === undefined ? {} : { nonce }) }),
    access_token: jwt({ iss: WORKER, aud: WORKER, sub, scope: "directory", iat: nowS(), exp: nowS() + 3600 }),
    refresh_token: refreshToken,
    token_type: "Bearer",
    expires_in: 3600,
    scope: "openid email directory",
  };
};

const subOfBearer = (init: RequestInit | undefined): string | undefined => {
  const auth = new Headers(init?.headers).get("authorization") ?? "";
  const token = auth.replace(/^Bearer /, "");
  try {
    return (JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { sub?: string }).sub;
  } catch {
    return undefined;
  }
};

const worker = (world: World) =>
  vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    world.calls.push(url.split("?")[0]!);
    if (url === DISCOVERY) {
      return Response.json({
        issuer: WORKER,
        authorization_endpoint: `${WORKER}/authorize`,
        token_endpoint: `${WORKER}/token`,
        revocation_endpoint: `${WORKER}/revoke`,
        jwks_uri: `${WORKER}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["ES256"],
        code_challenge_methods_supported: ["S256"],
        aftermath_providers: world.providers,
      });
    }
    if (url === `${WORKER}/jwks`) return Response.json({ keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid: KID, alg: "ES256", use: "sig" }] });
    if (url === `${WORKER}/token`) {
      const form = new URLSearchParams(String(init?.body ?? ""));
      world.forms.push(form);
      // A public client: its id, never a secret.
      if (form.get("client_id") !== "aftermath-desktop" || form.has("client_secret")) return Response.json({ error: "invalid_client" }, { status: 401 });
      if (form.get("grant_type") === "authorization_code") {
        const code = world.codes.get(form.get("code") ?? "");
        world.codes.delete(form.get("code") ?? "");
        const verifier = form.get("code_verifier") ?? "";
        if (code === undefined || createHash("sha256").update(verifier).digest("base64url") !== code.challenge || form.get("redirect_uri") !== code.redirectUri) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json(issue(world, code.sub, code.email, code.nonce));
      }
      if (form.get("grant_type") === "refresh_token") {
        const old = form.get("refresh_token") ?? "";
        const sub = world.refresh.get(old);
        if (sub === undefined) return Response.json({ error: "invalid_grant" }, { status: 400 });
        world.refresh.delete(old);
        return Response.json(issue(world, sub, "", undefined));
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }
    if (url === `${WORKER}/revoke`) {
      const token = new URLSearchParams(String(init?.body ?? "")).get("token") ?? "";
      world.revoked.push(token);
      world.refresh.delete(token);
      return new Response(null, { status: 200 });
    }
    const mac = /^https:\/\/auth\.example\.test\/directory\/macs\/([^/]+)$/.exec(url);
    if (mac !== null) {
      const sub = subOfBearer(init);
      if (sub === undefined) return Response.json({ error: "invalid_token" }, { status: 401 });
      const hostId = decodeURIComponent(mac[1]!);
      if (init?.method === "PUT") {
        world.macs.set(hostId, { ...(JSON.parse(String(init.body)) as { name: string; noisePub: string; routes: unknown }), sub });
        return Response.json({ ok: true });
      }
      if (init?.method === "DELETE") return world.macs.delete(hostId) ? new Response(null, { status: 204 }) : Response.json({ error: "not_found" }, { status: 404 });
    }
    return new Response(null, { status: 599 });
  });

const makeRig = async (options: { worker?: boolean; token?: string; seed?: (db: DatabaseSync) => void } = {}): Promise<Rig> => {
  const dataDir = mkdtempSync(join(tmpdir(), "aftermath-auth-flows-"));
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  for (const statement of [...AUTH_BETTER_AUTH_DDL, ...AUTH_AFTERMATH_DDL]) db.exec(statement);
  db.exec(`DROP TABLE auth_binding; CREATE TABLE auth_binding (session_id TEXT PRIMARY KEY REFERENCES auth_session(id) ON DELETE CASCADE,
    method TEXT NOT NULL CHECK (method IN ('account', 'passkey', 'google', 'apple', 'magic-link')), bound_at TEXT NOT NULL)`);
  options.seed?.(db);
  db.close();
  const world = makeWorld();
  vi.stubGlobal("fetch", worker(world));
  const posted: SERVER_TO_SHELL[] = [];
  const tokens = makeAccountTokenStore(options.token ?? null, (m) => posted.push(m));
  const scope = Effect.runSync(Scope.make());
  const context = await Effect.runPromise(
    Layer.buildWithScope(
      authServiceLayer({
        dataDir,
        secrets: { sealer: undefined, accountToken: tokens },
        authUrl: options.worker === false ? undefined : WORKER,
        attemptTtlMs: undefined,
      }),
      scope,
    ),
  );
  const auth = (context as unknown as { mapUnsafe: Map<string, AuthServiceShape> }).mapUnsafe.get(AuthService.key)!;
  auth.setPort(PORT, false);
  return {
    dataDir,
    auth,
    world,
    posted,
    tokens,
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
};

const get = (rig: Rig, jar: Jar, target: string): Promise<Response> => {
  const url = new URL(target, ORIGIN);
  const request = new Request(url, { headers: { cookie: jar.header(url.pathname) } });
  return url.pathname.startsWith("/api/auth/") ? rig.auth.handleApi(request) : rig.auth.handleCeremony(request);
};

/** Follows a loopback URL → … → a page the way a browser would; the Worker's authorize answers at once. */
const follow = async (
  rig: Rig,
  jar: Jar,
  start: string,
  options: { deny?: boolean } = {},
): Promise<{ status: number; html: string; authorize: URL | undefined; landed: URL | undefined }> => {
  let next: string | null = start;
  let authorize: URL | undefined;
  for (let hop = 0; hop < 10 && next !== null; hop++) {
    // The Worker's own page, where a sign-in through it ends: the browser leaves this Mac here.
    if (next.startsWith(`${WORKER}/done`)) return { status: 200, html: "", authorize, landed: new URL(next) };
    if (next.startsWith(`${WORKER}/authorize`) && options.deny === true) {
      // The person cancelled at the Worker: OAuth's access_denied goes back with the state.
      authorize = new URL(next);
      next = `${authorize.searchParams.get("redirect_uri")}?error=access_denied&state=${authorize.searchParams.get("state")}&iss=${encodeURIComponent(WORKER)}`;
      continue;
    }
    if (next.startsWith(`${WORKER}/authorize`)) {
      // The Worker: the account signs in, the code goes back to the loopback redirect with the state.
      authorize = new URL(next);
      const code = randomBytes(8).toString("hex");
      rig.world.codes.set(code, {
        ...rig.world.next,
        nonce: authorize.searchParams.get("nonce") ?? undefined,
        challenge: authorize.searchParams.get("code_challenge") ?? "",
        redirectUri: authorize.searchParams.get("redirect_uri") ?? "",
      });
      next = `${authorize.searchParams.get("redirect_uri")}?code=${code}&state=${authorize.searchParams.get("state")}&iss=${encodeURIComponent(WORKER)}`;
      continue;
    }
    const response = await get(rig, jar, next);
    jar.take(response);
    if (response.status !== 302) return { status: response.status, html: await response.text(), authorize, landed: undefined };
    next = response.headers.get("location");
  }
  throw new Error("no page");
};

const startUrl = (
  rig: Rig,
  method: "account" | "passkey",
  purpose: "sign-in" | "link-account" = "sign-in",
  hint?: { provider?: "apple" | "google" | "email"; email?: string },
) => Effect.runPromise(rig.auth.start(method, purpose, hint)).then((r) => r.url);
const startFails = (rig: Rig, method: "account" | "passkey", purpose: "sign-in" | "link-account" = "sign-in") =>
  Effect.runPromise(Effect.flip(rig.auth.start(method, purpose))).then((e) => e.reason);
const options = (rig: Rig) => Effect.runPromise(rig.auth.options);
const signedIn = (rig: Rig) => Effect.runPromise(rig.auth.signedIn);
/** Every file of the data dir, as bytes (the database, its WAL). */
const onDisk = (rig: Rig): Buffer => Buffer.concat(readdirSync(rig.dataDir).map((f) => readFileSync(join(rig.dataDir, f))));
const settle = () => new Promise((r) => setTimeout(r, 20));

let rig: Rig | undefined;
beforeEach(() => {
  rig = undefined;
});
afterEach(async () => {
  await rig?.close();
  vi.unstubAllGlobals();
});

describe("no auth Worker in this build", () => {
  it("offers no account sign-in and makes no network call; passkeys still work", async () => {
    rig = await makeRig({ worker: false });
    expect(await options(rig)).toEqual({ account: false, ownerExists: false, accountLinked: false, accountConnected: false });
    expect(await startFails(rig, "account")).toBe("account-not-set-up");
    const jar = new Jar();
    expect((await follow(rig, jar, await startUrl(rig, "passkey"))).status).toBe(200);
    for (const path of ["/api/auth/oauth2/callback/aftermath?code=x&state=y", "/api/auth/callback/aftermath?code=x&state=y", "/api/auth/sign-in/social"]) {
      expect((await get(rig, jar, path)).status).not.toBe(302);
    }
    expect(rig.world.calls).toEqual([]);
  });
});

describe("sign-in through the auth Worker", () => {
  it("signs in with PKCE as a public client; the refresh token goes to the Keychain only", async () => {
    rig = await makeRig();
    expect(await options(rig)).toMatchObject({ account: true, ownerExists: false });
    // Passkey-first sign-up is for builds without account sign-in.
    expect(await startFails(rig, "passkey")).toBe("method-unavailable");

    const jar = new Jar();
    const done = await follow(rig, jar, await startUrl(rig, "account"));
    expect(done.landed?.toString()).toBe(`${WORKER}/done?result=signed-in`);
    const authorize = done.authorize!;
    expect(authorize.searchParams.get("client_id")).toBe("aftermath-desktop");
    expect(authorize.searchParams.get("redirect_uri")).toBe(CALLBACK);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("scope")?.split(" ")).toEqual(expect.arrayContaining(["openid", "email", "directory"]));

    expect(await signedIn(rig)).toBe(true);
    expect(await options(rig)).toEqual({ account: true, ownerExists: true, accountLinked: true, accountConnected: true });
    expect((await Effect.runPromise(rig.auth.connectedAccount))?.sub).toBe("acct-owner");
    const kept = rig.tokens.get();
    expect(kept).toMatch(/^rt-/);
    expect(rig.posted).toEqual([{ type: "account-token", refreshToken: kept }]);
    // Never on disk: not the refresh token, not the ID token's email claim as a token, nothing.
    expect(onDisk(rig).includes(Buffer.from(kept!))).toBe(false);
  });

  it("hands the sign-in screen's way in to the Worker: provider, and an email link's address", async () => {
    rig = await makeRig();
    const google = await follow(rig, new Jar(), await startUrl(rig, "account", "sign-in", { provider: "google", email: "ignored@example.com" }));
    expect(google.authorize!.searchParams.get("provider")).toBe("google");
    expect(google.authorize!.searchParams.has("login_hint")).toBe(false);
    await Effect.runPromise(rig.auth.signOut);

    const email = await follow(rig, new Jar(), await startUrl(rig, "account", "sign-in", { provider: "email", email: " ada@example.com " }));
    expect(email.authorize!.searchParams.get("provider")).toBe("email");
    expect(email.authorize!.searchParams.get("login_hint")).toBe("ada@example.com");
    await Effect.runPromise(rig.auth.signOut);

    // No way picked (Settings' plain Sign in): the Worker's own page, as before.
    const plain = await follow(rig, new Jar(), await startUrl(rig, "account"));
    expect(plain.authorize!.searchParams.has("provider")).toBe(false);
  });

  it("lists the ways in the Worker's discovery offers, read once", async () => {
    rig = await makeRig();
    rig.world.providers = ["google", "email", "magic"];
    expect((await options(rig)).providers).toBeUndefined();
    await expect.poll(async () => (await options(rig!)).providers).toEqual(["google", "email"]);
    const reads = rig.world.calls.filter((c) => c === DISCOVERY).length;
    await options(rig);
    await settle();
    expect(rig.world.calls.filter((c) => c === DISCOVERY).length).toBe(reads);
  });

  it("writes this Mac's directory row with a rotated token, and sign-out deletes it and revokes the token", async () => {
    rig = await makeRig();
    const jar = new Jar();
    await follow(rig, jar, await startUrl(rig, "account"));
    const first = rig.tokens.get()!;
    rig.auth.setDirectoryRow(() => ({ hostId: "host-0123456789", name: "Studio", noisePub: Buffer.alloc(32, 7).toString("base64url"), routes: ["10.0.0.2:52345"] }));
    await vi.waitFor(() => expect(rig!.world.macs.get("host-0123456789")).toMatchObject({ name: "Studio", sub: "acct-owner", routes: ["10.0.0.2:52345"] }));
    // The refresh rotated: the old token is dead at the Worker, the new one is the main's.
    const second = rig.tokens.get()!;
    expect(second).not.toBe(first);
    expect(rig.world.refresh.has(first)).toBe(false);
    expect(rig.posted.at(-1)).toEqual({ type: "account-token", refreshToken: second });

    // An unchanged row is not written again; a changed one is.
    const puts = () => rig!.world.calls.filter((c) => c.includes("/directory/macs/")).length;
    const before = puts();
    rig.auth.directoryChanged();
    await settle();
    expect(puts()).toBe(before);

    // Remote access goes off: the row goes, so phones stop dialing routes nothing answers on.
    let remoteOn = false;
    rig.auth.setDirectoryRow(() => (remoteOn ? { hostId: "host-0123456789", name: "Studio", noisePub: Buffer.alloc(32, 7).toString("base64url"), routes: ["10.0.0.2:52345"] } : undefined));
    await vi.waitFor(() => expect(rig!.world.macs.has("host-0123456789")).toBe(false));
    remoteOn = true;
    rig.auth.directoryChanged();
    await vi.waitFor(() => expect(rig!.world.macs.has("host-0123456789")).toBe(true));

    await Effect.runPromise(rig.auth.signOut);
    expect(rig.world.macs.has("host-0123456789")).toBe(false);
    expect(rig.world.revoked).toContain(second);
    expect(rig.tokens.get()).toBeNull();
    expect(rig.posted.at(-1)).toEqual({ type: "account-token", refreshToken: null });
    expect(await signedIn(rig)).toBe(false);
    expect(await options(rig)).toMatchObject({ accountConnected: false });
  });

  it("after a sign-out another account signs in and the Mac is its own; the first can come back", async () => {
    rig = await makeRig();
    const jar = new Jar();
    const ownerNow = async () => (await Effect.runPromise(rig!.auth.owner)).pipe((o) => (o._tag === "Some" ? o.value.accountSub : undefined));
    const signIn = async (sub: string) => {
      rig!.world.next = { sub, email: `${sub}@example.com` };
      return (await follow(rig!, jar, await startUrl(rig!, "account"))).landed?.searchParams.get("result");
    };
    rig.auth.setDirectoryRow(() => ({ hostId: "host-0123456789", name: "Studio", noisePub: Buffer.alloc(32, 7).toString("base64url"), routes: [] }));
    expect(await signIn("acct-a")).toBe("signed-in");
    await vi.waitFor(() => expect(rig!.world.macs.get("host-0123456789")?.sub).toBe("acct-a"));
    const first = rig.tokens.get()!;
    await Effect.runPromise(rig.auth.signOut);
    // The Mac stays the account's that used it last until another signs in.
    expect(await ownerNow()).toBe("acct-a");

    expect(await signIn("acct-b")).toBe("signed-in");
    expect(await ownerNow()).toBe("acct-b");
    expect((await Effect.runPromise(rig.auth.connectedAccount))?.sub).toBe("acct-b");
    expect(rig.world.revoked).toContain(first);
    await vi.waitFor(() => expect(rig!.world.macs.get("host-0123456789")?.sub).toBe("acct-b"));

    await Effect.runPromise(rig.auth.signOut);
    expect(await signIn("acct-a")).toBe("signed-in");
    expect(await ownerNow()).toBe("acct-a");
  });

  it("while one account is signed in another is refused, and keeps none of its tokens", async () => {
    rig = await makeRig();
    const jar = new Jar();
    await follow(rig, jar, await startUrl(rig, "account"));
    const kept = rig.tokens.get();
    rig.world.next = { sub: "acct-stranger", email: "stranger@example.com" };
    expect((await follow(rig, jar, await startUrl(rig, "account"))).landed?.searchParams.get("result")).toBe("refused");
    expect((await Effect.runPromise(rig.auth.connectedAccount))?.sub).toBe("acct-owner");
    expect(rig.tokens.get()).toBe(kept);
    // The same account may sign in again.
    rig.world.next = { sub: "acct-owner", email: "owner@example.com" };
    expect((await follow(rig, jar, await startUrl(rig, "account"))).landed?.searchParams.get("result")).toBe("signed-in");
  });

  it("a token held while nobody is signed in here writes nothing", async () => {
    rig = await makeRig({ token: "rt-revoked-elsewhere" });
    rig.auth.setDirectoryRow(() => ({ hostId: "host-0123456789", name: "Studio", noisePub: Buffer.alloc(32, 7).toString("base64url"), routes: [] }));
    // Not signed in here: nothing is written, the token is not even used.
    await settle();
    expect(rig.world.forms).toEqual([]);
  });
});

/** An owner made before 2026-12-11: a verified user whose only way in was Google (`passkey`: also a passkey). */
const legacyOwner =
  (opts: { passkey?: boolean } = {}) =>
  (db: DatabaseSync): void => {
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO auth_user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('u-legacy', 'Owner', 'owner@example.com', 1, ?, ?)`).run(now, now);
    db.prepare(`INSERT INTO auth_account (id, accountId, providerId, userId, createdAt, updatedAt) VALUES ('a-google', 'google-sub-owner', 'google', 'u-legacy', ?, ?)`).run(now, now);
    if (opts.passkey === true) {
      db.prepare(`INSERT INTO auth_passkey (id, publicKey, userId, credentialID, counter, deviceType, backedUp, createdAt) VALUES ('pk1', 'x', 'u-legacy', 'cred1', 0, 'singleDevice', 0, ?)`).run(now);
    }
  };

describe("an owner made before the auth Worker", () => {
  it("whose only way in was Google is claimed by a Worker sign-in with the same verified email", async () => {
    rig = await makeRig({ seed: legacyOwner() });
    expect(await options(rig)).toMatchObject({ ownerExists: true, accountLinked: false });
    const done = await follow(rig, new Jar(), await startUrl(rig, "account"));
    expect(done.landed?.searchParams.get("result")).toBe("signed-in");
    expect(await signedIn(rig)).toBe(true);
    expect((await Effect.runPromise(rig.auth.owner)).pipe((o) => (o._tag === "Some" ? o.value : undefined))).toMatchObject({ userId: "u-legacy", accountSub: "acct-owner" });
    expect(rig.tokens.get()).toMatch(/^rt-/);
  });

  it("whose email differs is not claimed: that account signs in as itself and the Mac is its own", async () => {
    rig = await makeRig({ seed: legacyOwner() });
    rig.world.next = { sub: "acct-other", email: "other@example.com" };
    expect((await follow(rig, new Jar(), await startUrl(rig, "account"))).landed?.searchParams.get("result")).toBe("signed-in");
    const owner = (await Effect.runPromise(rig.auth.owner)).pipe((o) => (o._tag === "Some" ? o.value : undefined));
    expect(owner?.accountSub).toBe("acct-other");
    expect(owner?.userId).not.toBe("u-legacy");
  });

  it("with a passkey is not claimed by email: it signs in with its passkey and connects the account itself", async () => {
    rig = await makeRig({ seed: legacyOwner({ passkey: true }) });
    expect((await follow(rig, new Jar(), await startUrl(rig, "account"))).landed?.searchParams.get("result")).toBe("refused");
    expect(await signedIn(rig)).toBe(false);
    expect(await options(rig)).toMatchObject({ accountLinked: false });
  });
});

describe("the end of a sign-in through the Worker (its /done page)", () => {
  it("success: /auth/done only redirects to the Worker's page, clears every cookie, and the URL carries one word", async () => {
    rig = await makeRig();
    const jar = new Jar();
    const url = await startUrl(rig, "account");
    // Walk it by hand to see /auth/done's own answer.
    let next: string | null = url;
    let doneAnswer: Response | undefined;
    for (let hop = 0; hop < 10 && next !== null && !next.startsWith(`${WORKER}/done`); hop++) {
      if (next.startsWith(`${WORKER}/authorize`)) {
        const authorize: URL = new URL(next);
        const code = randomBytes(8).toString("hex");
        rig.world.codes.set(code, { ...rig.world.next, nonce: authorize.searchParams.get("nonce") ?? undefined, challenge: authorize.searchParams.get("code_challenge") ?? "", redirectUri: authorize.searchParams.get("redirect_uri") ?? "" });
        next = `${authorize.searchParams.get("redirect_uri")}?code=${code}&state=${authorize.searchParams.get("state")}&iss=${encodeURIComponent(WORKER)}`;
        continue;
      }
      const response = await get(rig, jar, next);
      jar.take(response);
      if (new URL(next, ORIGIN).pathname === "/auth/done") doneAnswer = response;
      next = response.headers.get("location");
    }
    expect(doneAnswer!.status).toBe(302);
    expect(await doneAnswer!.text()).toBe("");
    expect(doneAnswer!.headers.get("location")).toBe(`${WORKER}/done?result=signed-in`);
    expect(doneAnswer!.headers.get("referrer-policy")).toBe("no-referrer");
    expect(doneAnswer!.headers.getSetCookie().every((c) => /Max-Age=0/i.test(c))).toBe(true);
    expect(jar.header("/auth/done")).toBe("");
    // No token, code, email or name leaves this Mac in the URL.
    const landed = next!;
    for (const secret of [rig.tokens.get()!, rig.world.next.email, "owner", "code="]) expect(landed.includes(secret)).toBe(false);
    expect(await signedIn(rig)).toBe(true);
  });

  it("a login cancelled at the Worker lands on its cancelled page; nobody is signed in", async () => {
    rig = await makeRig();
    const cancelled = await follow(rig, new Jar(), await startUrl(rig, "account"), { deny: true });
    expect(cancelled.landed?.toString()).toBe(`${WORKER}/done?result=cancelled`);
    expect(await signedIn(rig)).toBe(false);
    expect(rig.tokens.get()).toBeNull();
  });

  it("a callback with the wrong state (or none) lands on the Worker's failed page", async () => {
    rig = await makeRig();
    const jar = new Jar();
    const begin = await get(rig, jar, await startUrl(rig, "account"));
    jar.take(begin);
    const authorize = new URL(begin.headers.get("location")!);
    const forged = await follow(rig, jar, `${authorize.searchParams.get("redirect_uri")}?code=nope&state=not-the-state`);
    expect(forged.landed?.toString()).toBe(`${WORKER}/done?result=failed`);
    expect(await signedIn(rig)).toBe(false);
    // A second visit, with no attempt left: still the Worker's page, never "signed in".
    expect((await follow(rig, new Jar(), "/auth/done")).landed?.toString()).toBe(`${WORKER}/done?result=failed`);
  });

  it("without a Worker, /auth/done stays this origin's own page", async () => {
    rig = await makeRig({ worker: false });
    const done = await follow(rig, new Jar(), "/auth/done");
    expect(done.landed).toBeUndefined();
    expect(done.html).toContain("This sign-in didn&#39;t finish");
  });
});
