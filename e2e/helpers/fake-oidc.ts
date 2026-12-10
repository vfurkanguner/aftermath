import { generateKeyPairSync, verify } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import Provider from "oidc-provider";

/*
 * The fake Google (phase 14, Task 2): an `oidc-provider` issuer on loopback that every sign-in
 * test points the app at (`AFTERMATH_TEST_OIDC_DISCOVERY`). No real Google account is ever used.
 *
 * - One client, registered as a Desktop-app ("native") client the way Google's Desktop clients
 *   are: its redirect `http://localhost/api/auth/oauth2/callback/google` matches on any port
 *   (RFC 8252 loopback), so every instance's server port works.
 * - Three accounts with fixed `sub`, `name`, `email` and `email_verified`.
 * - The login step waits on its own page until the test calls `setNextLogin`; the page asks the
 *   issuer every `WAIT_POLL_MS` and reloads once a login is set, so a ceremony a test left open
 *   finishes then (or never, when the test closes the page). Each login is used once. Consent is
 *   granted without a page.
 * - Every ID token the token endpoint issues is kept (`lastIdTokens`), for the secret scans.
 */

export type FakeAccountName = "owner" | "ayse" | "stranger";
export type FakeAccount = { sub: string; name: string; email: string; email_verified: boolean };

export const FAKE_ACCOUNTS: Record<FakeAccountName, FakeAccount> = {
  owner: { sub: "e2e-sub-owner-0001", name: "Deniz Owner", email: "owner@e2e.aftermath.test", email_verified: true },
  ayse: { sub: "e2e-sub-ayse-0002", name: "Ayşe", email: "ayse@e2e.aftermath.test", email_verified: true },
  stranger: { sub: "e2e-sub-stranger-0003", name: "Sam Stranger", email: "stranger@e2e.aftermath.test", email_verified: true },
};

/** The client the tests save in Settings → Sign-in (made up; it exists only in this issuer). */
export const FAKE_CLIENT = {
  clientId: "e2e-fake-google-client.apps.googleusercontent.com",
  clientSecret: "GOCSPX-e2e-fake-issuer-client-secret-0000",
} as const;

/**
 * A second, unrelated client at the same issuer (remote-access Task 5, review I1): Google's `sub` is
 * the same for every client, so a token this client gets for the owner carries the owner's `sub`
 * with another `aud`. A host must never class it as its owner.
 */
export const FAKE_CLIENT_2 = {
  clientId: "e2e-fake-google-client-2.apps.googleusercontent.com",
  clientSecret: "GOCSPX-e2e-fake-issuer-client-secret-0002",
} as const;

/**
 * Sign in with Apple's stand-in (amendment 2026-12-10): a client at the same issuer whose
 * "secret" is the ES256 JWT the app mints from the `.p8` key. The issuer checks that JWT (signature
 * by this key, Apple's claims) and only then hands the request on with the static secret it was
 * registered with. The key is made per run; the test pastes it in Settings → Sign-in → Apple.
 */
const appleKeys = generateKeyPairSync("ec", { namedCurve: "P-256" });
export const FAKE_APPLE = {
  servicesId: "com.aftermath.e2e.signin",
  teamId: "E2ETEAM001",
  keyId: "E2EKEY0001",
  privateKey: appleKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  /** Never contacted in E2E: the app goes straight to the issuer (`appleDirect`). */
  returnUrl: "https://relay.e2e.aftermath.test/apple/callback",
} as const;
const APPLE_STATIC_SECRET = "e2e-apple-static-secret-after-jwt-check";
const APPLE_REDIRECT_URI = "http://localhost/api/auth/oauth2/callback/apple";

/** Whether `jwt` is the client secret Apple would accept from this Services ID. */
const appleSecretOk = (jwt: string): boolean => {
  const [header, payload, signature] = jwt.split(".");
  if (header === undefined || payload === undefined || signature === undefined) return false;
  try {
    const h = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as { alg?: string; kid?: string };
    const c = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { iss?: string; sub?: string; aud?: string; exp?: number };
    const signed = verify("sha256", Buffer.from(`${header}.${payload}`), { key: appleKeys.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"));
    return (
      signed &&
      h.alg === "ES256" &&
      h.kid === FAKE_APPLE.keyId &&
      c.iss === FAKE_APPLE.teamId &&
      c.sub === FAKE_APPLE.servicesId &&
      c.aud === "https://appleid.apple.com" &&
      typeof c.exp === "number" &&
      c.exp * 1000 > Date.now()
    );
  } catch {
    return false;
  }
};

const REDIRECT_URI = "http://localhost/api/auth/oauth2/callback/google";
const DISCOVERY_PATH = "/.well-known/openid-configuration";
const INTERACTION_PREFIX = "/interaction/";
/** How often the waiting login page asks whether a login is set. */
const WAIT_POLL_MS = 250;
/** `<interaction>/ready`: "1" once a login is set. */
const READY_SUFFIX = "/ready";
const SCOPES = "openid email profile";
const HTTP_OK = 200;
const HTTP_SERVER_ERROR = 500;
const LOOPBACK = "127.0.0.1";
/** Interactions, grants and issuer sessions outlive any one test. */
const ARTIFACT_TTL_S = 600;

export type FakeIssuer = {
  /** `http://127.0.0.1:<port>/.well-known/openid-configuration`. */
  discoveryUrl: string;
  /** The account the next login step signs in as (used once). */
  setNextLogin(account: FakeAccountName): void;
  /** Every ID token issued so far, oldest first. */
  lastIdTokens(): string[];
  /** Token requests from the Apple client whose minted secret checked out, and those refused. */
  appleSecrets(): { ok: number; refused: number };
  /** Every request this issuer got (path only), for the "no network when off" check. */
  requests(): string[];
  close(): Promise<void>;
};

const waitingPage = (): string =>
  `<!doctype html><meta charset="utf-8"><title>Fake Google</title>` +
  `<p data-testid="fake-google-waiting">Choose an account</p>` +
  `<script>setInterval(async () => { const r = await fetch(location.pathname + "${READY_SUFFIX}").catch(() => null);` +
  ` if (r !== null && (await r.text()) === "1") location.reload(); }, ${WAIT_POLL_MS});</script>`;

export async function startFakeIssuer(): Promise<FakeIssuer> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  const { port } = server.address() as AddressInfo;
  const issuer = `http://${LOOPBACK}:${port}`;
  let nextLogin: FakeAccountName | null = null;
  const idTokens: string[] = [];
  const apple = { ok: 0, refused: 0 };
  const seen: string[] = [];
  const bySub = new Map(Object.values(FAKE_ACCOUNTS).map((a) => [a.sub, a]));

  const provider = new Provider(issuer, {
    clients: [
      {
        client_id: FAKE_CLIENT.clientId,
        client_secret: FAKE_CLIENT.clientSecret,
        application_type: "native",
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "client_secret_post",
      },
      {
        client_id: FAKE_APPLE.servicesId,
        client_secret: APPLE_STATIC_SECRET,
        application_type: "native",
        redirect_uris: [APPLE_REDIRECT_URI],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "client_secret_post",
      },
      {
        client_id: FAKE_CLIENT_2.clientId,
        client_secret: FAKE_CLIENT_2.clientSecret,
        application_type: "native",
        redirect_uris: [REDIRECT_URI],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "client_secret_post",
      },
    ],
    // `name` is Apple's scope for the name (its ID token carries it here as `name`).
    claims: { openid: ["sub"], email: ["email", "email_verified"], profile: ["name"], name: ["name"] },
    // The ID token carries the profile claims too (as Google's does).
    conformIdTokenClaims: false,
    features: { devInteractions: { enabled: false } },
    ttl: { Interaction: ARTIFACT_TTL_S, Grant: ARTIFACT_TTL_S, Session: ARTIFACT_TTL_S },
    interactions: { url: (_ctx, interaction) => `${INTERACTION_PREFIX}${interaction.uid}` },
    findAccount: (_ctx, sub) => {
      const account = bySub.get(sub);
      if (account === undefined) return undefined;
      return { accountId: sub, claims: () => ({ ...account }) };
    },
    // Consent is implied: the grant is made on the spot.
    loadExistingGrant: async (ctx) => {
      const accountId = ctx.oidc.session?.accountId;
      const clientId = ctx.oidc.client?.clientId;
      if (accountId === undefined || clientId === undefined) return undefined;
      const grant = new ctx.oidc.provider.Grant({ accountId, clientId });
      grant.addOIDCScope(SCOPES);
      const asked = (ctx.oidc.params as { scope?: unknown } | undefined)?.scope;
      if (typeof asked === "string") grant.addOIDCScope(asked);
      await grant.save();
      return grant;
    },
  });
  provider.on("grant.success", (ctx: { body?: { id_token?: unknown } }) => {
    const token = ctx.body?.id_token;
    if (typeof token === "string") idTokens.push(token);
  });
  const callback = provider.callback();

  const interaction = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const details = await provider.interactionDetails(req, res);
    if (details.prompt.name === "login" && nextLogin !== null) {
      const accountId = FAKE_ACCOUNTS[nextLogin].sub;
      nextLogin = null;
      await provider.interactionFinished(req, res, { login: { accountId } }, { mergeWithLastSubmission: false });
      return;
    }
    if (details.prompt.name === "consent" && details.session?.accountId !== undefined) {
      const grant = new provider.Grant({ accountId: details.session.accountId, clientId: String(details.params.client_id) });
      grant.addOIDCScope(SCOPES);
      if (typeof details.params.scope === "string") grant.addOIDCScope(details.params.scope);
      const grantId = await grant.save();
      await provider.interactionFinished(req, res, { consent: { grantId } }, { mergeWithLastSubmission: true });
      return;
    }
    res.writeHead(HTTP_OK, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(waitingPage());
  };

  /** A token request: an Apple client's minted secret is checked, then swapped for the registered one. */
  const tokenRequest = (req: IncomingMessage, res: ServerResponse): void => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
      if (form.get("client_id") === FAKE_APPLE.servicesId) {
        if (!appleSecretOk(form.get("client_secret") ?? "")) {
          apple.refused++;
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_client" }));
          return;
        }
        apple.ok++;
        form.set("client_secret", APPLE_STATIC_SECRET);
      }
      // oidc-provider reads an already-consumed request's `body` (its documented fallback).
      (req as IncomingMessage & { body?: string }).body = form.toString();
      callback(req, res);
    });
  };

  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    seen.push((req.url ?? "").split("?")[0] ?? "");
    if (req.method === "POST" && (req.url ?? "").split("?")[0] === "/token") {
      tokenRequest(req, res);
      return;
    }
    if ((req.url ?? "").startsWith(INTERACTION_PREFIX) && (req.url ?? "").endsWith(READY_SUFFIX)) {
      res.writeHead(HTTP_OK, { "content-type": "text/plain", "cache-control": "no-store" });
      res.end(nextLogin === null ? "0" : "1");
      return;
    }
    if ((req.url ?? "").startsWith(INTERACTION_PREFIX)) {
      interaction(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(HTTP_SERVER_ERROR);
        res.end();
      });
      return;
    }
    callback(req, res);
  });

  return {
    discoveryUrl: `${issuer}${DISCOVERY_PATH}`,
    setNextLogin: (account) => {
      nextLogin = account;
    },
    lastIdTokens: () => [...idTokens],
    appleSecrets: () => ({ ...apple }),
    requests: () => [...seen],
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
