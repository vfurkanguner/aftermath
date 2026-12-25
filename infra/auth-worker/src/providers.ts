import { resolveAccount, type Account } from "./accounts.js";
import type { AuthRequest, Ctx } from "./context.js";
import { offered } from "./env.js";
import { ANOTHER_WAY, BACK_TO_APP, cookieValue, formOf, page } from "./http.js";
import { APPLE_ISSUER, appleClientSecret, randomToken, sameString, sha256b64url, sha256Hex, signJwt, unverifiedPayload, verifyJwt, verifyRs256, type JwtPayload, type RsaJwk } from "./jose.js";
import { finishSignIn, openRequest, parseRequestJson, REQUEST_TTL_S, toClient, TYP } from "./oidc.js";

/*
 * The real providers behind the Worker: Google and Sign in with Apple (web, `form_post`), and a
 * native Sign in with Apple ID token from the iOS app.
 *
 * A web sign-in binds to the browser it started in: `/start/<provider>` sets a `__Host-` cookie
 * holding the signed pending request and a fresh secret; the provider's `state` and `nonce` (and
 * Google's PKCE verifier) are derived from that secret, so a callback only completes in the same
 * browser, for the same request.
 */

export const FLOW_COOKIE = "__Host-aftermath_flow";
export const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
export const APPLE_AUTHORIZE = "https://appleid.apple.com/auth/authorize";
export const APPLE_TOKEN = "https://appleid.apple.com/auth/token";
export const APPLE_KEYS = "https://appleid.apple.com/auth/keys";
const CLOCK_SKEW_S = 60;

type WebProvider = "apple" | "google";

const flowCookie = (value: string, maxAge: number): string => `${FLOW_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=None`;
const clearFlow = flowCookie("", 0);
const derived = (secret: string, purpose: "state" | "nonce"): Promise<string> => sha256b64url(`${purpose}:${secret}`);

export const callbackUrl = (ctx: Ctx, provider: WebProvider): string => `${ctx.issuer}/callback/${provider}`;

/** Off to the provider, with the request sealed in this browser's flow cookie. */
export const startWeb = async (ctx: Ctx, provider: WebProvider, request: AuthRequest): Promise<Response> => {
  if (!offered(ctx.env, provider)) return page(404, { title: "Sign-in unavailable", icon: "alert", lead: "This way to sign in is not set up on this server.", next: ANOTHER_WAY });
  const secret = randomToken(32);
  const flow = await signJwt(ctx.keys, TYP.state, { iss: ctx.issuer, req: request, provider, secret, exp: ctx.nowS + REQUEST_TTL_S });
  const state = await derived(secret, "state");
  const nonce = await derived(secret, "nonce");
  const target = new URL(provider === "google" ? GOOGLE_AUTHORIZE : APPLE_AUTHORIZE);
  const params =
    provider === "google"
      ? {
          client_id: ctx.env.GOOGLE_CLIENT_ID!,
          redirect_uri: callbackUrl(ctx, "google"),
          response_type: "code",
          scope: "openid email",
          state,
          nonce,
          code_challenge: await sha256b64url(secret),
          code_challenge_method: "S256",
          prompt: "select_account",
        }
      : {
          client_id: ctx.env.APPLE_SERVICES_ID!,
          redirect_uri: callbackUrl(ctx, "apple"),
          response_type: "code",
          response_mode: "form_post",
          scope: "email",
          state,
          nonce,
        };
  for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
  return new Response(null, {
    status: 302,
    headers: new Headers([
      ["location", target.href],
      ["cache-control", "no-store"],
      ["referrer-policy", "no-referrer"],
      ["set-cookie", flowCookie(flow, REQUEST_TTL_S)],
    ]),
  });
};

/** `GET /start/<provider>?request=…` from the sign-in page. */
export const start = async (ctx: Ctx, provider: WebProvider): Promise<Response> => {
  const request = await openRequest(ctx, ctx.url.searchParams.get("request"));
  if (request === null) return page(400, { title: "Sign-in expired", icon: "clock", lead: "This sign-in took too long or did not start here.", next: BACK_TO_APP });
  return startWeb(ctx, provider, request);
};

interface Flow {
  request: AuthRequest;
  secret: string;
}

const readFlow = async (ctx: Ctx, provider: WebProvider, state: string | null): Promise<Flow | null> => {
  const cookie = cookieValue(ctx.request, FLOW_COOKIE);
  if (cookie === undefined || cookie === "" || state === null) return null;
  const payload = await verifyJwt(ctx.keys, cookie, TYP.state, ctx.nowS);
  if (payload === null || payload.iss !== ctx.issuer || payload.provider !== provider || typeof payload.secret !== "string") return null;
  const request = parseRequestJson(ctx, JSON.stringify(payload.req));
  if (request === null || !sameString(state, await derived(payload.secret, "state"))) return null;
  return { request, secret: payload.secret };
};

const isTrue = (value: unknown): boolean => value === true || value === "true";

/** Claims every provider ID token must carry; the issuer and audience are the caller's. */
const freshClaims = (claims: JwtPayload, nowS: number): claims is JwtPayload & { sub: string } =>
  typeof claims.sub === "string" &&
  claims.sub !== "" &&
  typeof claims.exp === "number" &&
  claims.exp > nowS &&
  (claims.iat === undefined || (typeof claims.iat === "number" && claims.iat <= nowS + CLOCK_SKEW_S));

const postForm = async (ctx: Ctx, url: string, body: Record<string, string>): Promise<JwtPayload | null> => {
  try {
    const response = await ctx.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(body).toString(),
    });
    if (!response.ok) return null;
    const answer = (await response.json()) as { id_token?: unknown };
    return typeof answer.id_token === "string" ? unverifiedPayload(answer.id_token) : null;
  } catch {
    return null;
  }
};

const failed = (cookies: string[]): Response =>
  page(502, { title: "Sign-in failed", icon: "alert", lead: "The sign-in could not be finished.", next: BACK_TO_APP }, cookies);

const lost = (): Response => page(400, { title: "Sign-in expired", icon: "clock", lead: "This sign-in took too long or did not start in this browser.", next: BACK_TO_APP }, [clearFlow]);

/** `GET /callback/google`. */
export const googleCallback = async (ctx: Ctx): Promise<Response> => {
  if (!offered(ctx.env, "google")) return page(404, { title: "Sign-in unavailable", icon: "alert", lead: "Google sign-in is not set up on this server.", next: ANOTHER_WAY });
  const params = ctx.url.searchParams;
  const flow = await readFlow(ctx, "google", params.get("state"));
  if (flow === null) return lost();
  if (params.get("error") !== null || params.get("code") === null) return toClient(ctx, flow.request, { error: "access_denied" }, [clearFlow]);
  const claims = await postForm(ctx, GOOGLE_TOKEN, {
    grant_type: "authorization_code",
    code: params.get("code")!,
    client_id: ctx.env.GOOGLE_CLIENT_ID!,
    client_secret: ctx.env.GOOGLE_CLIENT_SECRET!,
    redirect_uri: callbackUrl(ctx, "google"),
    code_verifier: flow.secret,
  });
  if (
    claims === null ||
    !freshClaims(claims, ctx.nowS) ||
    !GOOGLE_ISSUERS.has(String(claims.iss)) ||
    claims.aud !== ctx.env.GOOGLE_CLIENT_ID ||
    claims.nonce !== (await derived(flow.secret, "nonce"))
  ) {
    return failed([clearFlow]);
  }
  const account = await resolveAccount(
    ctx.env.DB,
    { provider: "google", subject: claims.sub, email: typeof claims.email === "string" ? claims.email : undefined, emailVerified: claims.email_verified === true },
    ctx.nowS,
  );
  return finishSignIn(ctx, flow.request, account, "google", [clearFlow]);
};

/** Apple's audience check: `aud` is a string or a list. */
const audienceIs = (aud: unknown, expected: string | undefined): boolean =>
  expected !== undefined && (aud === expected || (Array.isArray(aud) && aud.length === 1 && aud[0] === expected));

const appleIdentity = (claims: JwtPayload & { sub: string }) => ({
  provider: "apple" as const,
  subject: claims.sub,
  email: typeof claims.email === "string" ? claims.email : undefined,
  emailVerified: isTrue(claims.email_verified),
});

/** `POST /callback/apple`: Apple posts its form (`form_post`) cross-site. */
export const appleCallback = async (ctx: Ctx): Promise<Response> => {
  if (!offered(ctx.env, "apple")) return page(404, { title: "Sign-in unavailable", icon: "alert", lead: "Sign in with Apple is not set up on this server.", next: ANOTHER_WAY });
  const form = await formOf(ctx.request);
  if (form === null) return lost();
  const flow = await readFlow(ctx, "apple", form.get("state"));
  if (flow === null) return lost();
  const code = form.get("code");
  if (form.get("error") !== null || code === null || code === "") return toClient(ctx, flow.request, { error: "access_denied" }, [clearFlow]);
  let secret: string;
  try {
    secret = await appleClientSecret(
      { teamId: ctx.env.APPLE_TEAM_ID!, servicesId: ctx.env.APPLE_SERVICES_ID!, keyId: ctx.env.APPLE_KEY_ID!, privateKey: ctx.env.APPLE_PRIVATE_KEY! },
      ctx.nowS,
    );
  } catch {
    return failed([clearFlow]);
  }
  const claims = await postForm(ctx, APPLE_TOKEN, {
    grant_type: "authorization_code",
    code,
    client_id: ctx.env.APPLE_SERVICES_ID!,
    client_secret: secret,
    redirect_uri: callbackUrl(ctx, "apple"),
  });
  if (
    claims === null ||
    !freshClaims(claims, ctx.nowS) ||
    claims.iss !== APPLE_ISSUER ||
    !audienceIs(claims.aud, ctx.env.APPLE_SERVICES_ID) ||
    claims.nonce !== (await derived(flow.secret, "nonce"))
  ) {
    return failed([clearFlow]);
  }
  const account = await resolveAccount(ctx.env.DB, appleIdentity(claims), ctx.nowS);
  return finishSignIn(ctx, flow.request, account, "apple", [clearFlow]);
};

// ---- native Sign in with Apple (iOS) -------------------------------------------------------

const APPLE_KEYS_TTL_S = 60 * 60;
const appleKeysCache = new WeakMap<typeof fetch, { keys: RsaJwk[]; fetchedAt: number }>();

const appleKeys = async (ctx: Ctx, kid: unknown): Promise<RsaJwk[]> => {
  const held = appleKeysCache.get(ctx.fetch);
  const fresh = held !== undefined && held.fetchedAt + APPLE_KEYS_TTL_S > ctx.nowS;
  if (fresh && held.keys.some((k) => k.kid === kid)) return held.keys;
  // An unknown kid refetches at most once a minute (Apple rotates keys rarely).
  if (fresh && held.fetchedAt + 60 > ctx.nowS) return held.keys;
  try {
    const response = await ctx.fetch(APPLE_KEYS, { headers: { accept: "application/json" } });
    if (!response.ok) return held?.keys ?? [];
    const body = (await response.json()) as { keys?: unknown };
    const keys = Array.isArray(body.keys) ? (body.keys as RsaJwk[]) : [];
    appleKeysCache.set(ctx.fetch, { keys, fetchedAt: ctx.nowS });
    return keys;
  } catch {
    return held?.keys ?? [];
  }
};

const kidOf = (token: string): unknown => {
  try {
    return (JSON.parse(atob(token.split(".")[0]!.replace(/-/g, "+").replace(/_/g, "/"))) as { kid?: unknown }).kid;
  } catch {
    return undefined;
  }
};

/**
 * The account of a native Sign in with Apple ID token: signed by Apple, for `APPLE_BUNDLE_ID`, in
 * date, and carrying `nonce` = hex SHA-256 of the raw nonce the app sends alongside (the app put
 * that hash in its `ASAuthorizationAppleIDRequest`), so a token lifted elsewhere is useless.
 */
export const nativeApple = async (ctx: Ctx, idToken: string, nonce: string): Promise<Account | null> => {
  const claims = await verifyRs256(await appleKeys(ctx, kidOf(idToken)), idToken);
  if (claims === null || !freshClaims(claims, ctx.nowS) || claims.iss !== APPLE_ISSUER || !audienceIs(claims.aud, ctx.env.APPLE_BUNDLE_ID)) return null;
  if (typeof claims.nonce !== "string" || !sameString(claims.nonce, await sha256Hex(nonce))) return null;
  return resolveAccount(ctx.env.DB, appleIdentity(claims), ctx.nowS);
};
