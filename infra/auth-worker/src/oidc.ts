import { accountById, mayStay, type Account, type Provider } from "./accounts.js";
import { DESKTOP_CLIENT, isClient, redirectAllowed, IOS_CLIENT, SHARE_CLIENT } from "./clients.js";
import { forgetSignedOut } from "./cloud/cover.js";
import type { AuthRequest, Ctx } from "./context.js";
import { offered, providers, type WebProvider } from "./env.js";
import { appleButton, googleButton } from "./brand.js";
import { BACK_TO_APP, formOf, headers, json, oauthError, page, redirect } from "./http.js";
import { randomToken, sameString, sha256b64url, signJwt, verifyJwt, type JwtPayload } from "./jose.js";

/*
 * The OpenID Connect provider for Aftermath's two public clients: `/authorize`, `/token`
 * (authorization code + PKCE S256, refresh with rotation, native Sign in with Apple), `/revoke`,
 * `/userinfo`, discovery and `/jwks`. Each kind of token has its own JWT `typ`.
 */

export const TYP = {
  id: "JWT",
  access: "at+jwt",
  code: "aftermath-code+jwt",
  request: "aftermath-request+jwt",
  state: "aftermath-state+jwt",
  host: "aftermath-host+jwt",
  shareLogin: "aftermath-share-login+jwt",
  shareSession: "aftermath-share-session+jwt",
  shareFiles: "aftermath-share-files+jwt",
  slack: "aftermath-slack+jwt",
} as const;

/**
 * Cloud 2: a host admission token, for one host and one client key. A Mac (or phone) asks for it
 * with its access token just before it connects to a cloud host or own server: `aud` names that
 * host alone (`aftermath-host:<hostId>`) and `nonce` is the caller's hash of its own Noise static,
 * so a host that receives it can neither present it to another host nor use it with another key.
 */
export const HOST_TOKEN_TTL_S = 2 * 60;
export const HOST_AUDIENCE_PREFIX = "aftermath-host:";
const HOST_ID = /^[a-z2-7]{1,64}$/;
const B64URL_32 = /^[A-Za-z0-9_-]{43}$/;

export const ID_TOKEN_TTL_S = 10 * 60;
export const ACCESS_TOKEN_TTL_S = 60 * 60;
export const REFRESH_TOKEN_TTL_S = 90 * 24 * 60 * 60;
export const CODE_TTL_S = 2 * 60;
/** How long a sign-in may sit on the provider page before it has to start again. */
export const REQUEST_TTL_S = 15 * 60;
export const DIRECTORY_SCOPE = "directory";
export const APPLE_ID_TOKEN_GRANT = "urn:aftermath:params:oauth:grant-type:apple-id-token";
const AUTH_CODE_GRANT = "authorization_code";
const REFRESH_GRANT = "refresh_token";

const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const STATE_MAX = 512;
const NONCE_MAX = 256;

// ---- authorization requests ---------------------------------------------------------------

type Parsed =
  | { kind: "ok"; request: AuthRequest; provider: WebProvider | undefined }
  /** Client or redirect not trusted: say so on a page, never redirect. */
  | { kind: "refused"; message: string }
  /** Trusted redirect, bad request: send the error back to the client. */
  | { kind: "error"; redirectUri: string; state: string | undefined; error: string; description: string };

export const parseAuthorize = (params: URLSearchParams, shareUrl?: string): Parsed => {
  const clientId = params.get("client_id");
  const redirectUri = params.get("redirect_uri");
  if (clientId === null || (clientId !== SHARE_CLIENT && !isClient(clientId))) return { kind: "refused", message: "This app is not one of Aftermath's." };
  if (!redirectAllowed(clientId, redirectUri, shareUrl)) return { kind: "refused", message: "This sign-in would return somewhere Aftermath does not allow." };
  const rawState = params.get("state");
  const state = rawState !== null && rawState !== "" && rawState.length <= STATE_MAX ? rawState : undefined;
  const fail = (error: string, description: string): Parsed => ({ kind: "error", redirectUri, state, error, description });
  if (params.get("response_type") !== "code") return fail("unsupported_response_type", "response_type must be code");
  if (state === undefined) return fail("invalid_request", "state is required");
  if (params.get("code_challenge_method") !== "S256") return fail("invalid_request", "PKCE with code_challenge_method=S256 is required");
  const codeChallenge = params.get("code_challenge") ?? "";
  if (!CHALLENGE.test(codeChallenge)) return fail("invalid_request", "code_challenge must be a base64url SHA-256");
  if (!(params.get("scope") ?? "").split(" ").includes("openid")) return fail("invalid_scope", "scope must include openid");
  const nonce = params.get("nonce");
  if (nonce !== null && (nonce === "" || nonce.length > NONCE_MAX)) return fail("invalid_request", "nonce is malformed");
  const hint = params.get("provider");
  const provider = hint === "apple" || hint === "google" || hint === "email" ? hint : undefined;
  const request: AuthRequest = { clientId, redirectUri, state, codeChallenge, ...(nonce === null ? {} : { nonce }) };
  return { kind: "ok", request, provider };
};

const isAuthRequest = (value: unknown, shareUrl: string | undefined): value is AuthRequest => {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.clientId === "string" &&
    typeof r.redirectUri === "string" &&
    redirectAllowed(r.clientId, r.redirectUri, shareUrl) &&
    typeof r.state === "string" &&
    typeof r.codeChallenge === "string" &&
    (r.nonce === undefined || typeof r.nonce === "string")
  );
};

/** The pending request, signed, for the sign-in page's links and forms. */
export const sealRequest = (ctx: Ctx, request: AuthRequest): Promise<string> =>
  signJwt(ctx.keys, TYP.request, { iss: ctx.issuer, req: request, exp: ctx.nowS + REQUEST_TTL_S });

export const openRequest = async (ctx: Ctx, sealed: string | null | undefined): Promise<AuthRequest | null> => {
  if (typeof sealed !== "string" || sealed === "") return null;
  const payload = await verifyJwt(ctx.keys, sealed, TYP.request, ctx.nowS);
  return payload !== null && payload.iss === ctx.issuer && isAuthRequest(payload.req, ctx.env.SHARE_URL) ? payload.req : null;
};

export const parseRequestJson = (ctx: Ctx, text: string): AuthRequest | null => {
  try {
    const value = JSON.parse(text) as unknown;
    return isAuthRequest(value, ctx.env.SHARE_URL) ? value : null;
  } catch {
    return null;
  }
};

/** Back to the app (RFC 9207 `iss` included). Only ever called with a redirect that passed the client's rules. */
export const toClient = (ctx: Ctx, request: Pick<AuthRequest, "redirectUri" | "state" | "clientId">, params: Record<string, string>, cookies: string[] = []): Response => {
  if (!redirectAllowed(request.clientId, request.redirectUri, ctx.env.SHARE_URL)) return page(400, { title: "Sign-in refused", icon: "alert", lead: "This sign-in cannot return to the app.", next: BACK_TO_APP });
  const target = new URL(request.redirectUri);
  for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
  if (request.state !== "") target.searchParams.set("state", request.state);
  target.searchParams.set("iss", ctx.issuer);
  return redirect(target.href, 303, cookies);
};

/** A signed-in identity finishes the request: a one-use, two-minute authorization code back to the app. */
export const finishSignIn = async (ctx: Ctx, request: AuthRequest, account: Account, provider: Provider, cookies: string[] = []): Promise<Response> => {
  const code = await signJwt(ctx.keys, TYP.code, {
    iss: ctx.issuer,
    sub: account.id,
    client_id: request.clientId,
    redirect_uri: request.redirectUri,
    code_challenge: request.codeChallenge,
    ...(request.nonce === undefined ? {} : { nonce: request.nonce }),
    amr: [provider],
    auth_time: ctx.nowS,
    jti: randomToken(16),
    exp: ctx.nowS + CODE_TTL_S,
  });
  return toClient(ctx, request, { code }, cookies);
};

// ---- /authorize ---------------------------------------------------------------------------

const LABELS: Record<WebProvider, string> = { apple: "Continue with Apple", google: "Continue with Google", email: "Email me a link" };

export const authorize = async (ctx: Ctx, start: (ctx: Ctx, provider: "apple" | "google", request: AuthRequest) => Promise<Response>, emailForm: (ctx: Ctx, request: AuthRequest) => Promise<Response>): Promise<Response> => {
  const parsed = parseAuthorize(ctx.url.searchParams, ctx.env.SHARE_URL);
  if (parsed.kind === "refused") return page(400, { title: "Sign-in refused", icon: "alert", lead: parsed.message, next: BACK_TO_APP });
  if (parsed.kind === "error") {
    return toClient(ctx, { clientId: ctx.url.searchParams.get("client_id") ?? "", redirectUri: parsed.redirectUri, state: parsed.state ?? "" }, { error: parsed.error, error_description: parsed.description });
  }
  const { request, provider } = parsed;
  if (provider !== undefined && offered(ctx.env, provider)) {
    return provider === "email" ? emailForm(ctx, request) : start(ctx, provider, request);
  }
  const sealed = encodeURIComponent(await sealRequest(ctx, request));
  const available = (["apple", "google", "email"] as const).filter((p) => offered(ctx.env, p));
  if (available.length === 0) {
    return page(503, {
      title: "Sign in to Aftermath",
      icon: "alert",
      lead: "No way to sign in is set up on this server yet.",
      next: "Go back to Aftermath and keep working without an account; try signing in again later.",
    });
  }
  const buttons = available.map((p) =>
    p === "apple"
      ? appleButton(`/start/apple?request=${sealed}`, LABELS[p])
      : p === "google"
        ? googleButton(`/start/google?request=${sealed}`, LABELS[p])
        : `${available.length > 1 ? `<div class="or">or</div>\n` : ""}<a class="btn" href="/email?request=${sealed}">${LABELS[p]}</a>`,
  );
  return page(200, {
    title: "Sign in to Aftermath",
    lead: request.clientId === SHARE_CLIENT ? "Someone shared an artifact with you. Sign in to see it." : "Your phone, the cloud and shared boards need an account. Choose how to sign in.",
    body: `<div class="actions">\n${buttons.join("\n")}\n</div>`,
    note: `By continuing you agree to the <a href="https://getaftermath.co/terms">Terms</a> and the <a href="https://getaftermath.co/privacy">Privacy Policy</a>.`,
  });
};

// ---- tokens -------------------------------------------------------------------------------

const hashRefresh = (token: string): Promise<string> => sha256b64url(`refresh:${token}`);

interface Issued {
  id_token: string;
  access_token: string;
  refresh_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
}

/** ID + access token, and the next refresh token of `family` (generation `generation`). Throws when the generation already exists. */
const issue = async (ctx: Ctx, account: Account, clientId: string, family: string, generation: number, extra: JwtPayload = {}): Promise<Issued> => {
  const refresh = randomToken(32);
  const idToken = await signJwt(ctx.keys, TYP.id, {
    iss: ctx.issuer,
    aud: clientId,
    sub: account.id,
    ...(account.email === null ? {} : { email: account.email, email_verified: account.emailVerified }),
    iat: ctx.nowS,
    exp: ctx.nowS + ID_TOKEN_TTL_S,
    ...extra,
  });
  const accessToken = await signJwt(ctx.keys, TYP.access, {
    iss: ctx.issuer,
    aud: ctx.issuer,
    sub: account.id,
    client_id: clientId,
    scope: DIRECTORY_SCOPE,
    iat: ctx.nowS,
    exp: ctx.nowS + ACCESS_TOKEN_TTL_S,
    jti: randomToken(16),
  });
  // Stored last: a signing failure leaves no generation behind, so the app's retry is not read as reuse.
  await ctx.env.DB.prepare(
    "INSERT INTO refresh_tokens (token_hash, family_id, generation, account_id, client_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(await hashRefresh(refresh), family, generation, account.id, clientId, ctx.nowS, ctx.nowS + REFRESH_TOKEN_TTL_S)
    .run();
  return { id_token: idToken, access_token: accessToken, refresh_token: refresh, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_S, scope: `openid email ${DIRECTORY_SCOPE}` };
};

export const revokeFamily = (ctx: Ctx, family: string): Promise<unknown> =>
  ctx.env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL").bind(ctx.nowS, family).run();

/** The client id of a token request: the form's, or HTTP Basic with an empty secret (public clients have none). */
const clientOf = (request: Request, form: URLSearchParams): string | null | "conflict" => {
  const fromForm = form.get("client_id");
  const auth = request.headers.get("authorization");
  if (auth === null) return fromForm;
  const match = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(auth);
  if (match === null) return "conflict";
  let decoded: string;
  try {
    decoded = atob(match[1]!);
  } catch {
    return "conflict";
  }
  const colon = decoded.indexOf(":");
  let id: string;
  try {
    id = decodeURIComponent(colon < 0 ? decoded : decoded.slice(0, colon));
  } catch {
    return "conflict";
  }
  const secret = colon < 0 ? "" : decoded.slice(colon + 1);
  if (secret !== "" || (fromForm !== null && fromForm !== id)) return "conflict";
  return id;
};

const tokenResponse = (issued: Issued): Response => json(200, issued);

const authorizationCodeGrant = async (ctx: Ctx, form: URLSearchParams, clientId: string): Promise<Response> => {
  const code = form.get("code") ?? "";
  const verifier = form.get("code_verifier") ?? "";
  const payload = code === "" ? null : await verifyJwt(ctx.keys, code, TYP.code, ctx.nowS);
  if (payload === null || payload.iss !== ctx.issuer) return oauthError(400, "invalid_grant", "the code is not valid or has expired");
  if (payload.client_id !== clientId) return oauthError(400, "invalid_grant", "the code was issued to another client");
  if (payload.redirect_uri !== form.get("redirect_uri")) return oauthError(400, "invalid_grant", "redirect_uri does not match");
  if (!VERIFIER.test(verifier) || typeof payload.code_challenge !== "string" || !sameString(await sha256b64url(verifier), payload.code_challenge)) {
    return oauthError(400, "invalid_grant", "code_verifier does not match");
  }
  const account = typeof payload.sub === "string" ? await accountById(ctx.env.DB, payload.sub) : null;
  const family = payload.jti;
  if (account === null || typeof family !== "string") return oauthError(400, "invalid_grant", "the code is not valid");
  try {
    // The code's jti is the family id and generation 0 is unique: a code starts one family only.
    return tokenResponse(await issue(ctx, account, clientId, family, 0, typeof payload.nonce === "string" ? { nonce: payload.nonce, auth_time: payload.auth_time } : { auth_time: payload.auth_time }));
  } catch (error) {
    // Anything but the family's generation 0 already existing is a storage failure, not reuse.
    if (!isUniqueViolation(error)) return oauthError(500, "server_error", "the tokens could not be stored; try again");
    // Used before: what it gave out is revoked too (RFC 6749 §4.1.2).
    await revokeFamily(ctx, family);
    return oauthError(400, "invalid_grant", "the code was already used");
  }
};

/** A UNIQUE-constraint failure (D1 and SQLite say "UNIQUE constraint failed"): the one error that means a code or token was used twice. */
export const isUniqueViolation = (error: unknown): boolean =>
  /UNIQUE constraint failed/i.test(error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? "")}` : String(error));

interface RefreshRow {
  family_id: string;
  generation: number;
  account_id: string;
  client_id: string;
  expires_at: number;
  used_at: number | null;
  revoked_at: number | null;
}

const refreshGrant = async (ctx: Ctx, form: URLSearchParams, clientId: string): Promise<Response> => {
  const token = form.get("refresh_token") ?? "";
  if (token === "" || token.length > 256) return oauthError(400, "invalid_grant", "refresh_token is not valid");
  const hash = await hashRefresh(token);
  const row = await ctx.env.DB.prepare("SELECT family_id, generation, account_id, client_id, expires_at, used_at, revoked_at FROM refresh_tokens WHERE token_hash = ?")
    .bind(hash)
    .first<RefreshRow>();
  if (row === null || row.client_id !== clientId || row.revoked_at !== null || row.expires_at <= ctx.nowS) return oauthError(400, "invalid_grant", "refresh_token is not valid");
  if (row.used_at !== null) {
    // A rotated token came back: someone holds a copy. End the whole line.
    await revokeFamily(ctx, row.family_id);
    return oauthError(400, "invalid_grant", "refresh_token is not valid");
  }
  const claimed = await ctx.env.DB.prepare("UPDATE refresh_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL").bind(ctx.nowS, hash).run();
  const account = await accountById(ctx.env.DB, row.account_id);
  if (claimed.meta.changes !== 1 || account === null || !(await mayStay(ctx.env, account.id))) {
    await revokeFamily(ctx, row.family_id);
    return oauthError(400, "invalid_grant", "refresh_token is not valid");
  }
  try {
    return tokenResponse(await issue(ctx, account, clientId, row.family_id, row.generation + 1));
  } catch (error) {
    if (!isUniqueViolation(error)) {
      // A storage failure: give the token back so the app can simply retry it.
      await ctx.env.DB.prepare("UPDATE refresh_tokens SET used_at = NULL WHERE token_hash = ? AND used_at = ? AND revoked_at IS NULL")
        .bind(hash, ctx.nowS)
        .run()
        .catch(() => undefined);
      return oauthError(500, "server_error", "the tokens could not be stored; try again");
    }
    await revokeFamily(ctx, row.family_id);
    return oauthError(400, "invalid_grant", "refresh_token is not valid");
  }
};

export type NativeApple = (ctx: Ctx, idToken: string, nonce: string) => Promise<Account | null>;

const appleIdTokenGrant = async (ctx: Ctx, form: URLSearchParams, clientId: string, nativeApple: NativeApple): Promise<Response> => {
  if (!providers(ctx.env).appleNative) return oauthError(400, "unsupported_grant_type", "native Sign in with Apple is not set up");
  if (clientId !== IOS_CLIENT) return oauthError(400, "unauthorized_client", "only the iOS app signs in with an Apple ID token");
  const idToken = form.get("id_token") ?? "";
  const nonce = form.get("nonce") ?? "";
  if (idToken === "" || nonce === "" || nonce.length > NONCE_MAX) return oauthError(400, "invalid_request", "id_token and nonce are required");
  const account = await nativeApple(ctx, idToken, nonce);
  if (account === null) return oauthError(400, "invalid_grant", "the Apple ID token is not valid");
  return tokenResponse(await issue(ctx, account, clientId, randomToken(16), 0, { amr: ["apple"], auth_time: ctx.nowS }));
};

export const token = async (ctx: Ctx, nativeApple: NativeApple): Promise<Response> => {
  const form = await formOf(ctx.request);
  if (form === null) return oauthError(400, "invalid_request", "send a form");
  const clientId = clientOf(ctx.request, form);
  if (clientId === "conflict" || !isClient(clientId)) return oauthError(401, "invalid_client", "unknown client");
  const grant = form.get("grant_type");
  if (grant === AUTH_CODE_GRANT) return authorizationCodeGrant(ctx, form, clientId);
  if (grant === REFRESH_GRANT) return refreshGrant(ctx, form, clientId);
  if (grant === APPLE_ID_TOKEN_GRANT) return appleIdTokenGrant(ctx, form, clientId, nativeApple);
  return oauthError(400, "unsupported_grant_type");
};

/** RFC 7009: revoking a refresh token ends its whole family. Always 200, whatever the token was. */
export const revoke = async (ctx: Ctx): Promise<Response> => {
  const form = await formOf(ctx.request);
  if (form === null) return oauthError(400, "invalid_request", "send a form");
  const clientId = clientOf(ctx.request, form);
  if (clientId === "conflict" || !isClient(clientId)) return oauthError(401, "invalid_client", "unknown client");
  const value = form.get("token") ?? "";
  if (value !== "" && value.length <= 256) {
    const row = await ctx.env.DB.prepare("SELECT family_id, client_id, account_id FROM refresh_tokens WHERE token_hash = ?")
      .bind(await hashRefresh(value))
      .first<{ family_id: string; client_id: string; account_id: string }>();
    if (row !== null && row.client_id === clientId) {
      await revokeFamily(ctx, row.family_id);
      if (clientId === DESKTOP_CLIENT) await forgetSignedOut(ctx.env.DB, row.account_id, ctx.nowS);
    }
  }
  return new Response(null, { status: 200, headers: headers() });
};

// ---- bearer tokens, userinfo, discovery -----------------------------------------------------

/** The access token's claims when the request carries a valid one for `scope`; null otherwise. */
export const bearer = async (ctx: Ctx, scope = DIRECTORY_SCOPE): Promise<{ sub: string; clientId: string } | null> => {
  const match = /^Bearer ([A-Za-z0-9._-]+)$/.exec(ctx.request.headers.get("authorization") ?? "");
  if (match === null) return null;
  const payload = await verifyJwt(ctx.keys, match[1]!, TYP.access, ctx.nowS);
  if (payload === null || payload.iss !== ctx.issuer || payload.aud !== ctx.issuer) return null;
  if (typeof payload.sub !== "string" || typeof payload.client_id !== "string") return null;
  if (typeof payload.scope !== "string" || !payload.scope.split(" ").includes(scope)) return null;
  if (!(await mayStay(ctx.env, payload.sub))) return null;
  return { sub: payload.sub, clientId: payload.client_id };
};

export const unauthorized = (): Response => json(401, { error: "invalid_token" }, { "www-authenticate": 'Bearer error="invalid_token"' });

export const userinfo = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  const account = who === null ? null : await accountById(ctx.env.DB, who.sub);
  if (account === null) return unauthorized();
  return json(200, { sub: account.id, ...(account.email === null ? {} : { email: account.email, email_verified: account.emailVerified }) });
};

export const discovery = (ctx: Ctx): Response => {
  const p = providers(ctx.env);
  return json(
    200,
    {
      issuer: ctx.issuer,
      authorization_endpoint: `${ctx.issuer}/authorize`,
      token_endpoint: `${ctx.issuer}/token`,
      userinfo_endpoint: `${ctx.issuer}/userinfo`,
      revocation_endpoint: `${ctx.issuer}/revoke`,
      jwks_uri: `${ctx.issuer}/jwks`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: [AUTH_CODE_GRANT, REFRESH_GRANT, ...(p.appleNative ? [APPLE_ID_TOKEN_GRANT] : [])],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["ES256"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["openid", "email", DIRECTORY_SCOPE, "offline_access"],
      claims_supported: ["sub", "iss", "aud", "exp", "iat", "auth_time", "nonce", "email", "email_verified", "amr"],
      authorization_response_iss_parameter_supported: true,
      aftermath_providers: (["apple", "google", "email"] as const).filter((x) => p[x]),
    },
    { "cache-control": "public, max-age=300" },
  );
};

export const jwks = (ctx: Ctx): Response => json(200, { keys: ctx.keys.jwks }, { "cache-control": "public, max-age=300" });

/** `POST /host-token` `{ hostId, nonce }` with an access token: `{ token }`, a host admission token. */
export const hostToken = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const body = (await ctx.request.json().catch(() => null)) as { hostId?: unknown; nonce?: unknown } | null;
  const hostId = body?.hostId;
  const nonce = body?.nonce;
  if (typeof hostId !== "string" || !HOST_ID.test(hostId) || typeof nonce !== "string" || !B64URL_32.test(nonce))
    return json(400, { error: "invalid_request", error_description: "hostId and nonce are required" });
  const account = await accountById(ctx.env.DB, who.sub);
  if (account === null) return unauthorized();
  const token = await signJwt(ctx.keys, TYP.host, {
    iss: ctx.issuer,
    aud: `${HOST_AUDIENCE_PREFIX}${hostId}`,
    sub: account.id,
    ...(account.email === null ? {} : { email: account.email }),
    client_id: who.clientId,
    nonce,
    iat: ctx.nowS,
    exp: ctx.nowS + HOST_TOKEN_TTL_S,
  });
  return json(200, { token }, { "cache-control": "no-store" });
};
