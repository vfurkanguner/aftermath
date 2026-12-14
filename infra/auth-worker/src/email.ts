import { normalizeEmail, resolveAccount } from "./accounts.js";
import type { AuthRequest, Ctx } from "./context.js";
import { offered } from "./env.js";
import { clientIp, escapeHtml, formOf, page } from "./http.js";
import { randomToken, sha256b64url } from "./jose.js";
import { finishSignIn, openRequest, parseRequestJson, sealRequest } from "./oidc.js";

/*
 * Email magic links (only when `EMAIL_ENABLED`): 10 minutes, one use, only the token's hash in D1,
 * sent through the Worker's `send_email` binding. Limited per address (D1: links started for it in
 * the last 10 minutes) and per client IP (the `EMAIL_IP_LIMITER` binding; IPs are never stored).
 *
 * Opening the link shows a button; only pressing it (a POST) uses the link, so a mail scanner that
 * fetches links does not burn it. The link may be opened in any browser: the code it ends in still
 * needs the app's PKCE verifier.
 */

export const LINK_TTL_S = 10 * 60;
export const LINKS_PER_ADDRESS = 3;
export const EMAIL_MAX = 254;
export const EMAIL_SHAPE = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;

const unavailable = (): Response => page(404, "Sign-in unavailable", "<p>Email links are not turned on for this server.</p>");
const expiredRequest = (): Response => page(400, "Sign-in expired", "<p>This sign-in took too long or did not start here. Start again from Aftermath.</p>");

const formPage = (sealed: string, message = "", email = ""): Response =>
  page(
    message === "" ? 200 : 400,
    "Email me a link",
    `${message === "" ? "" : `<p>${escapeHtml(message)}</p>`}
<form method="post" action="/email/start">
<input type="hidden" name="request" value="${escapeHtml(sealed)}">
<input type="email" name="email" required maxlength="${EMAIL_MAX}" autocomplete="email" placeholder="you@example.com" aria-label="Email address" value="${escapeHtml(email)}">
<button type="submit">Send the link</button>
</form>`,
  );

/**
 * A top-level browser navigation (the app opens the browser on its `/auth/begin`, which redirects
 * here). `Sec-Fetch-*` headers are set by the browser and cannot be forged by a page's script, so
 * an `<img>`, `<iframe>`, prefetch or `fetch` that a third-party page aims at `/authorize` is told
 * apart; a request without the headers (an old browser, a script) counts as not one. It does NOT
 * tell the app's navigation from a third-party page's own (`location = …`, `window.open`, a link
 * click): those send the link too, and only the per-address limit bounds them.
 */
const topLevelNavigation = (request: Request): boolean =>
  request.headers.get("sec-fetch-mode") === "navigate" && request.headers.get("sec-fetch-dest") === "document";

/**
 * `/authorize?provider=email`: the address form for a pending request, or, with a well-formed
 * `login_hint` (the address the app's sign-in screen took), the link sent at once. Sending at once
 * only on a top-level navigation keeps embedded, prefetched and scripted requests (an `<img>`, an
 * `<iframe>`, a `fetch`) from sending links; a third-party page's own top-level navigation still
 * can, and the per-address limit is what bounds it. Anything else gets the form with the address
 * filled in, which sends only on the person's own POST. Once per sign-in request: reloading the
 * "Check your inbox" tab or going back to it shows the page again without another email.
 */
export const emailForm = async (ctx: Ctx, request: AuthRequest): Promise<Response> => {
  if (!offered(ctx.env, "email")) return unavailable();
  const sealed = await sealRequest(ctx, request);
  const hint = normalizeEmail(ctx.url.searchParams.get("login_hint") ?? "");
  if (hint === "") return formPage(sealed);
  if (hint.length > EMAIL_MAX || !EMAIL_SHAPE.test(hint) || !topLevelNavigation(ctx.request)) return formPage(sealed, "", hint.slice(0, EMAIL_MAX));
  const already = await ctx.env.DB.prepare("SELECT 1 AS n FROM email_links WHERE email = ? AND request_json = ? AND created_at > ? LIMIT 1")
    .bind(hint, JSON.stringify(request), ctx.nowS - LINK_TTL_S)
    .first<{ n: number }>();
  if (already !== null) return checkInbox();
  return sendLink(ctx, request, hint);
};

const checkInbox = (): Response => page(200, "Check your inbox", "<p>We sent you a link. Open it on this device to finish signing in; it works once, for 10 minutes.</p>");

/** `GET /email?request=…` from the sign-in page. */
export const emailPage = async (ctx: Ctx): Promise<Response> => {
  if (!offered(ctx.env, "email")) return unavailable();
  const sealed = ctx.url.searchParams.get("request");
  if ((await openRequest(ctx, sealed)) === null) return expiredRequest();
  return formPage(sealed!);
};

export const sender = (from: string): { email: string; name: string } => {
  const match = /^\s*(.*?)\s*<\s*([^<>\s]+)\s*>\s*$/.exec(from);
  return match === null ? { email: from.trim(), name: "Aftermath" } : { email: match[2]!, name: match[1] === "" ? "Aftermath" : match[1]!.replace(/^"|"$/g, "") };
};

const linkHash = (token: string): Promise<string> => sha256b64url(`email:${token}`);

/** `POST /email/start`: `request` (sealed) and `email`. */
export const emailStart = async (ctx: Ctx): Promise<Response> => {
  if (!offered(ctx.env, "email")) return unavailable();
  const form = await formOf(ctx.request);
  const sealed = form?.get("request") ?? null;
  const request = await openRequest(ctx, sealed);
  if (form === null || request === null) return expiredRequest();
  const email = normalizeEmail(form.get("email") ?? "");
  if (email.length > EMAIL_MAX || !EMAIL_SHAPE.test(email)) return formPage(sealed!, "That does not look like an email address.");
  return sendLink(ctx, request, email);
};

/** Sends a sign-in link for `request` to `email` (rate limited per address and per client IP). */
const sendLink = async (ctx: Ctx, request: AuthRequest, email: string): Promise<Response> => {

  const tooMany = (): Response => page(429, "Too many links", "<p>Too many sign-in links were asked for. Wait a few minutes, then try again.</p>");
  if (ctx.env.EMAIL_IP_LIMITER !== undefined && !(await ctx.env.EMAIL_IP_LIMITER.limit({ key: `email:${clientIp(ctx.request)}` })).success) return tooMany();
  const recent = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM email_links WHERE email = ? AND created_at > ?")
    .bind(email, ctx.nowS - LINK_TTL_S)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= LINKS_PER_ADDRESS) return tooMany();

  const token = randomToken(32);
  const hash = await linkHash(token);
  await ctx.env.DB.prepare("INSERT INTO email_links (token_hash, email, request_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
    .bind(hash, email, JSON.stringify(request), ctx.nowS, ctx.nowS + LINK_TTL_S)
    .run();
  const link = `${ctx.issuer}/email/verify?token=${token}`;
  try {
    await ctx.env.EMAIL!.send({
      to: email,
      from: sender(ctx.env.EMAIL_FROM!),
      subject: "Sign in to Aftermath",
      text: `Open this link to sign in to Aftermath:\n\n${link}\n\nIt works once, for 10 minutes. If you did not ask for it, ignore this email.\n`,
      html: `<p>Open this link to sign in to Aftermath:</p><p><a href="${escapeHtml(link)}">Sign in to Aftermath</a></p><p>It works once, for 10 minutes. If you did not ask for it, ignore this email.</p>`,
    });
  } catch {
    // The row stays and still counts toward the address's limit, but no longer stands for this
    // request (a reload tries again instead of "Check your inbox") and its link never works.
    // Nothing about the failure is logged.
    await ctx.env.DB.prepare("UPDATE email_links SET request_json = 'null', used_at = ? WHERE token_hash = ?")
      .bind(ctx.nowS, hash)
      .run()
      .catch(() => undefined);
    return page(502, "Email not sent", "<p>The email could not be sent. Try again in a moment.</p>");
  }
  return checkInbox();
};

const usedOrExpired = (): Response => page(400, "Link expired", "<p>This link has expired or was already used. Start again from Aftermath.</p>");
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** `GET /email/verify?token=…`: a button, so only a person (not a link scanner) uses the link. */
export const emailConfirm = (ctx: Ctx): Response => {
  if (!offered(ctx.env, "email")) return unavailable();
  const token = ctx.url.searchParams.get("token") ?? "";
  if (!TOKEN_SHAPE.test(token)) return usedOrExpired();
  return page(
    200,
    "Sign in to Aftermath",
    `<form method="post" action="/email/verify"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit">Continue to Aftermath</button></form>`,
  );
};

/** `POST /email/verify`: uses the link (once, within 10 minutes) and returns to the app. */
export const emailVerify = async (ctx: Ctx): Promise<Response> => {
  if (!offered(ctx.env, "email")) return unavailable();
  const form = await formOf(ctx.request);
  const token = form?.get("token") ?? "";
  if (!TOKEN_SHAPE.test(token)) return usedOrExpired();
  const row = await ctx.env.DB.prepare(
    "UPDATE email_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING email, request_json",
  )
    .bind(ctx.nowS, await linkHash(token), ctx.nowS)
    .first<{ email: string; request_json: string }>();
  const request = row === null ? null : parseRequestJson(row.request_json);
  if (row === null || request === null) return usedOrExpired();
  const account = await resolveAccount(ctx.env.DB, { provider: "email", subject: row.email, email: row.email, emailVerified: true }, ctx.nowS);
  return finishSignIn(ctx, request, account, "email");
};
