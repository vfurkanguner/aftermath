import { describe, expect, it } from "vite-plus/test";
import { isLoopbackRedirect, redirectAllowed } from "../src/clients.js";
import { b64urlDecode } from "../src/jose.js";
import { claims, DESKTOP_REDIRECT, header, ISSUER, pkce, setup } from "./harness.js";

const verifyWithJwks = async (jwt: string, keys: JsonWebKey[]): Promise<boolean> => {
  const [h, p, s] = jwt.split(".") as [string, string, string];
  const kid = header(jwt).kid;
  const jwk = keys.find((k) => (k as { kid?: string }).kid === kid);
  if (jwk === undefined) return false;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, b64urlDecode(s), new TextEncoder().encode(`${h}.${p}`));
};

describe("redirect rules", () => {
  it("desktop: loopback http on 127.0.0.1 or localhost, any port, any path", () => {
    for (const ok of ["http://127.0.0.1:51234/cb", "http://localhost:1/api/auth/oauth2/callback/aftermath", "http://127.0.0.1:65535/a?b=c"]) {
      expect(isLoopbackRedirect(ok)).toBe(true);
      expect(redirectAllowed("aftermath-desktop", ok)).toBe(true);
    }
  });

  it("desktop: refuses https, other hosts, no port, credentials, fragments and non-normal forms", () => {
    for (const bad of [
      "https://127.0.0.1:5000/cb",
      "http://127.0.0.2:5000/cb",
      "http://[::1]:5000/cb",
      "http://192.168.1.2:5000/cb",
      "http://127.0.0.1.evil.example:5000/cb",
      "http://evil.example/http://127.0.0.1:5000/",
      "http://127.0.0.1/cb",
      "http://127.0.0.1:80/cb",
      "http://127.0.0.1:5000",
      "http://user:pw@127.0.0.1:5000/cb",
      "http://127.0.0.1:5000/cb#frag",
      "http://127.0.0.1:5000/a/../cb",
      "HTTP://127.0.0.1:5000/cb",
      "http://LOCALHOST:5000/cb",
      "aftermath://auth/callback",
      "",
    ]) {
      expect(redirectAllowed("aftermath-desktop", bad), bad).toBe(false);
    }
  });

  it("iOS: exactly aftermath://auth/callback", () => {
    expect(redirectAllowed("aftermath-ios", "aftermath://auth/callback")).toBe(true);
    for (const bad of ["aftermath://auth/callback/", "aftermath://auth/callback?x=1", "aftermath://evil/callback", "http://127.0.0.1:5000/cb"]) {
      expect(redirectAllowed("aftermath-ios", bad)).toBe(false);
    }
    expect(redirectAllowed("someone-else", "aftermath://auth/callback")).toBe(false);
  });
});

describe("/authorize", () => {
  const base = async () => {
    const { challenge } = await pkce();
    return { client_id: "aftermath-desktop", redirect_uri: DESKTOP_REDIRECT, response_type: "code", scope: "openid email", state: "s1", code_challenge: challenge, code_challenge_method: "S256" };
  };

  it("refuses an unknown client or a redirect outside the rules on a page, never redirecting", async () => {
    const w = await setup();
    for (const change of [{ client_id: "evil" }, { redirect_uri: "https://evil.example/cb" }, { client_id: "aftermath-ios" }, { redirect_uri: undefined }]) {
      const response = await w.call(w.authorizeQuery({ ...(await base()), ...change }));
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
    }
  });

  it("requires PKCE S256, state, response_type=code and the openid scope, answering the app with an error", async () => {
    const w = await setup();
    const cases: [Record<string, string | undefined>, string][] = [
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge_method: undefined }, "invalid_request"],
      [{ code_challenge: undefined }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ state: undefined }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ scope: "email" }, "invalid_scope"],
    ];
    for (const [change, error] of cases) {
      const response = await w.call(w.authorizeQuery({ ...(await base()), ...change }));
      expect(response.status).toBe(303);
      const to = new URL(response.headers.get("location")!);
      expect(`${to.origin}${to.pathname}`).toBe(DESKTOP_REDIRECT);
      expect(to.searchParams.get("error")).toBe(error);
      expect(to.searchParams.get("iss")).toBe(ISSUER);
    }
  });

  it("shows only the providers this deployment has vars for", async () => {
    const all = await setup();
    const html = await (await all.call(all.authorizeQuery(await base()))).text();
    expect(html).toContain("Continue with Apple");
    expect(html).toContain("Continue with Google");
    expect(html).toContain("Email me a link");

    const some = await setup({ GOOGLE_CLIENT_SECRET: undefined, EMAIL_ENABLED: "0", APPLE_PRIVATE_KEY: "" });
    const page = await some.call(some.authorizeQuery(await base()));
    expect(page.status).toBe(503);
    const text = await page.text();
    expect(text).not.toContain("Continue with");
    expect(text).not.toContain("Email me a link");
  });

  it("a provider hint skips the page; an unavailable hint falls back to it", async () => {
    const w = await setup({ EMAIL_ENABLED: "0" });
    const toGoogle = await w.call(w.authorizeQuery({ ...(await base()), provider: "google" }));
    expect(toGoogle.status).toBe(302);
    expect(toGoogle.headers.get("location")).toMatch(/^https:\/\/accounts\.google\.com\//);
    const email = await w.call(w.authorizeQuery({ ...(await base()), provider: "email" }));
    expect(email.status).toBe(200);
    expect(await email.text()).toContain("Continue with Google");
  });
});

describe("/token: authorization code", () => {
  it("returns ES256 ID and access tokens verifiable with /jwks, and a refresh token", async () => {
    const w = await setup();
    const flow = await w.webSignIn("google");
    expect(flow.landed?.searchParams.get("state")).toBe("app-state");
    expect(flow.landed?.searchParams.get("iss")).toBe(ISSUER);
    const response = await w.exchange(flow.code!, flow.verifier);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { id_token: string; access_token: string; refresh_token: string; token_type: string; expires_in: number };
    expect(body.token_type).toBe("Bearer");
    expect(body.expires_in).toBe(3600);

    const { keys } = (await (await w.call("/jwks")).json()) as { keys: JsonWebKey[] };
    expect(keys.every((k) => !("d" in k))).toBe(true);
    expect(await verifyWithJwks(body.id_token, keys)).toBe(true);
    expect(await verifyWithJwks(body.access_token, keys)).toBe(true);

    const id = claims(body.id_token);
    expect(header(body.id_token)).toMatchObject({ alg: "ES256", typ: "JWT" });
    expect(id).toMatchObject({ iss: ISSUER, aud: "aftermath-desktop", email: "ada@example.com", email_verified: true, nonce: "app-nonce" });
    expect(id.exp).toBe(w.nowS() + 600);
    expect(typeof id.sub).toBe("string");
    expect(id.sub).not.toBe("g-1");

    expect(header(body.access_token).typ).toBe("at+jwt");
    expect(claims(body.access_token)).toMatchObject({ iss: ISSUER, sub: id.sub, scope: "directory", client_id: "aftermath-desktop", exp: w.nowS() + 3600 });

    const row = w.sqlite.prepare("SELECT token_hash FROM refresh_tokens").all();
    expect(row).toHaveLength(1);
    expect(row[0]!.token_hash).not.toBe(body.refresh_token);
  });

  it("refuses a wrong verifier, another redirect, another client, and an expired code", async () => {
    const w = await setup();
    const flow = await w.webSignIn("google");
    const other = await pkce();
    const wrongVerifier = await w.exchange(flow.code!, other.verifier);
    expect(wrongVerifier.status).toBe(400);
    expect(await wrongVerifier.json()).toMatchObject({ error: "invalid_grant" });
    expect((await w.exchange(flow.code!, flow.verifier, { redirectUri: "http://127.0.0.1:51235/api/auth/oauth2/callback/aftermath" })).status).toBe(400);
    expect((await w.exchange(flow.code!, flow.verifier, { clientId: "aftermath-ios", redirectUri: "aftermath://auth/callback" })).status).toBe(400);
    w.advance(121);
    expect((await w.exchange(flow.code!, flow.verifier)).status).toBe(400);
  });

  it("a code works once: a second use is refused and revokes what the first gave", async () => {
    const w = await setup();
    const flow = await w.webSignIn("google");
    const first = (await (await w.exchange(flow.code!, flow.verifier)).json()) as { refresh_token: string };
    const second = await w.exchange(flow.code!, flow.verifier);
    expect(second.status).toBe(400);
    expect(await second.json()).toMatchObject({ error: "invalid_grant" });
    expect((await w.refresh(first.refresh_token)).status).toBe(400);
  });

  it("refuses an unknown client, a client secret, and a code from the code-signing key used as another token", async () => {
    const w = await setup();
    const flow = await w.webSignIn("google");
    expect((await w.form("/token", { grant_type: "authorization_code", code: flow.code!, code_verifier: flow.verifier, client_id: "evil", redirect_uri: DESKTOP_REDIRECT })).status).toBe(401);
    const basic = { authorization: `Basic ${btoa("aftermath-desktop:secret")}` };
    expect((await w.form("/token", { grant_type: "authorization_code", code: flow.code!, code_verifier: flow.verifier, redirect_uri: DESKTOP_REDIRECT }, basic)).status).toBe(401);
    // An ID token is signed by the same key, but is no code.
    const tokens = (await (await w.exchange(flow.code!, flow.verifier)).json()) as { id_token: string };
    expect((await w.exchange(tokens.id_token, flow.verifier)).status).toBe(400);
  });

  it("is rate limited per client IP", async () => {
    const w = await setup();
    w.limits.token = false;
    const response = await w.refresh("anything");
    expect(response.status).toBe(429);
    expect(w.limiterKeys).toContain("token:203.0.113.7");
  });
});

/** The next refresh-token insert fails as a storage error (a D1 timeout, say), not as a duplicate. */
const failNextRefreshInsert = (w: Awaited<ReturnType<typeof setup>>): void => {
  const db = w.env.DB;
  const prepare = db.prepare.bind(db);
  let armed = true;
  db.prepare = (sql: string) => {
    const statement = prepare(sql);
    if (!armed || !sql.startsWith("INSERT INTO refresh_tokens")) return statement;
    armed = false;
    return {
      ...statement,
      bind: () => ({ ...statement, run: () => Promise.reject(new Error("D1_ERROR: storage operation exceeded timeout")) }),
    } as unknown as ReturnType<typeof prepare>;
  };
};

describe("/token: a storage failure is not reuse", () => {
  it("code: server_error, nothing revoked, and the same code still works", async () => {
    const w = await setup();
    const flow = await w.webSignIn("google");
    failNextRefreshInsert(w);
    const failed = await w.exchange(flow.code!, flow.verifier);
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ error: "server_error" });
    expect((await w.exchange(flow.code!, flow.verifier)).status).toBe(200);
  });

  it("refresh: server_error, and the token is given back for a retry", async () => {
    const w = await setup();
    const t = await w.tokensFor();
    failNextRefreshInsert(w);
    const failed = await w.refresh(t.refresh_token);
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ error: "server_error" });
    const retried = await w.refresh(t.refresh_token);
    expect(retried.status).toBe(200);
    const next = (await retried.json()) as { refresh_token: string };
    expect((await w.refresh(next.refresh_token)).status).toBe(200);
  });
});

describe("/token: refresh rotation and /revoke", () => {
  it("rotates on use: the new token works, the old one is refused and ends the whole line", async () => {
    const w = await setup();
    const first = await w.tokensFor();
    const rotated = await w.refresh(first.refresh_token);
    expect(rotated.status).toBe(200);
    const second = (await rotated.json()) as { refresh_token: string; id_token: string };
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect(claims(second.id_token).sub).toBe(claims(first.id_token).sub);

    const third = (await (await w.refresh(second.refresh_token)).json()) as { refresh_token: string };
    // Replaying a used token revokes the family, including the newest one.
    expect((await w.refresh(first.refresh_token)).status).toBe(400);
    expect((await w.refresh(third.refresh_token)).status).toBe(400);
  });

  it("is bound to its client and lasts 90 days", async () => {
    const w = await setup();
    const t = await w.tokensFor();
    expect((await w.refresh(t.refresh_token, "aftermath-ios")).status).toBe(400);
    w.advance(90 * 24 * 60 * 60 - 10);
    const later = (await (await w.refresh(t.refresh_token)).json()) as { refresh_token: string };
    w.advance(90 * 24 * 60 * 60 + 1);
    expect((await w.refresh(later.refresh_token)).status).toBe(400);
  });

  it("revoke ends the token's family; unknown tokens still answer 200", async () => {
    const w = await setup();
    const t = await w.tokensFor();
    expect((await w.form("/revoke", { token: "nonsense", client_id: "aftermath-desktop" })).status).toBe(200);
    expect((await w.form("/revoke", { token: t.refresh_token, client_id: "aftermath-ios" })).status).toBe(200);
    // Another client's revoke did nothing.
    expect((await w.refresh(t.refresh_token)).status).toBe(200);
    const w2 = await setup();
    const t2 = await w2.tokensFor();
    expect((await w2.form("/revoke", { token: t2.refresh_token, client_id: "aftermath-desktop" })).status).toBe(200);
    expect((await w2.refresh(t2.refresh_token)).status).toBe(400);
  });
});

describe("discovery, jwks, userinfo", () => {
  it("publishes the endpoints, PKCE S256, ES256 and public clients", async () => {
    const w = await setup();
    const config = (await (await w.call("/.well-known/openid-configuration")).json()) as Record<string, unknown>;
    expect(config).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      jwks_uri: `${ISSUER}/jwks`,
      code_challenge_methods_supported: ["S256"],
      id_token_signing_alg_values_supported: ["ES256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  });

  it("keeps the previous key's public half in /jwks during a rotation, and tokens it signed still verify", async () => {
    const old = await setup();
    const t = await old.tokensFor();
    const previous = { kty: "EC", crv: "P-256", x: old.signingJwk.x, y: old.signingJwk.y, kid: old.signingJwk.kid };
    const next = await setup({ SIGNING_KEY_PREVIOUS: JSON.stringify(previous) });
    const { keys } = (await (await next.call("/jwks")).json()) as { keys: { kid: string }[] };
    expect(keys.map((k) => k.kid)).toEqual([next.signingJwk.kid, old.signingJwk.kid]);
    expect(await verifyWithJwks(t.id_token, keys as JsonWebKey[])).toBe(true);
  });

  it("userinfo answers to the access token only", async () => {
    const w = await setup();
    const t = await w.tokensFor();
    const info = await w.call("/userinfo", { headers: { authorization: `Bearer ${t.access_token}` } });
    expect(await info.json()).toMatchObject({ sub: claims(t.id_token).sub, email: "ada@example.com", email_verified: true });
    expect((await w.call("/userinfo", { headers: { authorization: `Bearer ${t.id_token}` } })).status).toBe(401);
  });

  it("without a signing key, nothing is served", async () => {
    const w = await setup({ SIGNING_KEY: undefined });
    expect((await w.call("/jwks")).status).toBe(503);
  });
});
