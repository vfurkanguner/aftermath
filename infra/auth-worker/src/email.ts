import { mayEnter, normalizeEmail, resolveAccount } from "./accounts.js";
import type { AuthRequest, Ctx } from "./context.js";
import { offered } from "./env.js";
import { emailHtml, emailParagraph } from "./brand.js";
import { ANOTHER_WAY, BACK_TO_APP, clientIp, cookieValue, escapeHtml, formOf, page } from "./http.js";
import { randomToken, sha256b64url } from "./jose.js";
import { finishSignIn, openRequest, parseRequestJson, sealRequest } from "./oidc.js";

/*
 * Email magic links (only when `EMAIL_ENABLED`): 10 minutes, one use, only the token's hash in D1,
 * sent through the Worker's `send_email` binding. Limited per address (D1: links started for it in
 * the last 10 minutes) and per client IP (the `EMAIL_IP_LIMITER` binding; IPs are never stored).
 *
 * Opened in the browser that asked for it (it holds the link's hash in a cookie), the link signs in
 * at once. Anywhere else it shows a button, and only pressing it (a POST) uses the link, so a mail
 * scanner that fetches links does not burn it. The link may be opened in any browser: the code it
 * ends in still needs the app's PKCE verifier.
 */

const LINK_COOKIE = "__Host-aftermath-email";
const linkCookie = (hash: string, maxAge: number): string => `${LINK_COOKIE}=${hash}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

export const LINK_TTL_S = 10 * 60;
export const LINKS_PER_ADDRESS = 3;
export const EMAIL_MAX = 254;
export const EMAIL_SHAPE = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;

const unavailable = (): Response =>
  page(404, { title: "Sign-in unavailable", icon: "alert", lead: "Email links are not turned on for this server.", next: ANOTHER_WAY });
const expiredRequest = (): Response =>
  page(400, { title: "Sign-in expired", icon: "clock", lead: "This sign-in took too long or did not start here.", next: BACK_TO_APP });

/** Back to the address form for the same sign-in request. */
const differentEmail = (sealed: string, label = "Use a different email"): string => `<a href="/email?request=${encodeURIComponent(sealed)}">${label}</a>`;

const formPage = (sealed: string, message = "", email = ""): Response =>
  page(message === "" ? 200 : 400, {
    title: "Email me a link",
    icon: "mail",
    lead: "Enter your email address and we will send you a link that signs you in.",
    ...(message === "" ? {} : { error: message }),
    body: `<form method="post" action="/email/start">
<input type="hidden" name="request" value="${escapeHtml(sealed)}">
<input type="email" name="email" required maxlength="${EMAIL_MAX}" autocomplete="email" placeholder="you@example.com" aria-label="Email address" value="${escapeHtml(email)}">
<button type="submit" class="btn-solid">Send the link</button>
</form>`,
    note: "The link works once, for 10 minutes.",
  });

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
  if (already !== null) return checkInbox(sealed, hint);
  return sendLink(ctx, request, sealed, hint);
};

const checkInbox = (sealed: string, email: string, cookies: string[] = []): Response =>
  page(200, {
    title: "Check your inbox",
    icon: "mail",
    leadHtml: `We sent a sign-in link to <strong>${escapeHtml(email)}</strong>.`,
    next: "Open the link on this device to finish signing in. It works once, for 10 minutes.",
    note: `No email? Look in your spam folder, or ${differentEmail(sealed, "use a different email")}.`,
  }, cookies);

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

/** The sign-in link email: a branded HTML part and the same words as plain text. */
export const signInEmail = (link: string, email: string): { text: string; html: string } => {
  const footer = `This email was sent to ${email} because someone asked to sign in to Aftermath with it. If it was not you, ignore it: nothing happens without the link.`;
  return {
    text:
      `Sign in to Aftermath\n\nOpen this link to sign in to Aftermath:\n\n${link}\n\n` +
      `It works once, for 10 minutes, on the device where you open it.\n\n${footer}\n`,
    html: emailHtml({
      preheader: "Your sign-in link works once, for 10 minutes.",
      heading: "Sign in to Aftermath",
      body: emailParagraph("Open this link to sign in to Aftermath:"),
      button: { href: link, label: "Sign in to Aftermath" },
      after: emailParagraph(
        `It works once, for 10 minutes, on the device where you open it. If the button does not work, paste this address into your browser:<br><a href="${escapeHtml(link)}" style="color:inherit;word-break:break-all">${escapeHtml(link)}</a>`,
        true,
      ),
      footer: escapeHtml(footer),
    }),
  };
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
  return sendLink(ctx, request, sealed!, email);
};

/** Sends a sign-in link for `request` to `email` (rate limited per address and per client IP). */
const sendLink = async (ctx: Ctx, request: AuthRequest, sealed: string, email: string): Promise<Response> => {
  if (!mayEnter(ctx.env, email)) return formPage(sealed, "This is a test server. Only its testers can sign in.");
  const tooMany = (): Response =>
    page(429, {
      title: "Too many links",
      icon: "clock",
      lead: "Too many sign-in links were asked for.",
      next: "Wait a few minutes, then go back to Aftermath and ask for a new link.",
      note: differentEmail(sealed),
    });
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
      ...signInEmail(link, email),
    });
  } catch {
    // The row stays and still counts toward the address's limit, but no longer stands for this
    // request (a reload tries again instead of "Check your inbox") and its link never works.
    // Nothing about the failure is logged.
    await ctx.env.DB.prepare("UPDATE email_links SET request_json = 'null', used_at = ? WHERE token_hash = ?")
      .bind(ctx.nowS, hash)
      .run()
      .catch(() => undefined);
    return page(502, {
      title: "Email not sent",
      icon: "alert",
      lead: "The email could not be sent.",
      body: `<form method="post" action="/email/start">
<input type="hidden" name="request" value="${escapeHtml(sealed)}">
<input type="hidden" name="email" value="${escapeHtml(email)}">
<button type="submit" class="btn-solid">Try again</button>
</form>`,
      next: "Try again in a moment. If it keeps failing, go back to Aftermath, choose Sign in and pick another way.",
      note: differentEmail(sealed),
    });
  }
  return checkInbox(sealed, email, [linkCookie(hash, LINK_TTL_S)]);
};

const usedOrExpired = (): Response =>
  page(400, { title: "Link expired", icon: "clock", lead: "This link has expired or was already used.", next: "Go back to Aftermath and ask for a new link." });
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

/** Loaded ahead of a click the person may never make (a prefetch, a prerender). */
const loadedAhead = (request: Request): boolean => /prefetch|prerender/i.test(`${request.headers.get("sec-purpose") ?? ""} ${request.headers.get("purpose") ?? ""}`);

/** `GET /email/verify?token=…`: signs in where the link was asked for; elsewhere a button, so only a person (not a link scanner) uses it. */
export const emailConfirm = async (ctx: Ctx): Promise<Response> => {
  if (!offered(ctx.env, "email")) return unavailable();
  const token = ctx.url.searchParams.get("token") ?? "";
  if (!TOKEN_SHAPE.test(token)) return usedOrExpired();
  if (ctx.request.method === "GET" && topLevelNavigation(ctx.request) && !loadedAhead(ctx.request) && cookieValue(ctx.request, LINK_COOKIE) === (await linkHash(token))) return signInWith(ctx, token);
  return page(200, {
    title: "Sign in to Aftermath",
    lead: "You opened your sign-in link. Continue to finish signing in.",
    body: `<form method="post" action="/email/verify"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit" class="btn-solid">Continue to Aftermath</button></form>`,
    next: "Aftermath opens and you are signed in. The link then stops working.",
  }, [], ctx.env.SHARE_URL?.trim());
};

/** `POST /email/verify`: uses the link (once, within 10 minutes) and returns to the app. */
export const emailVerify = async (ctx: Ctx): Promise<Response> => {
  if (!offered(ctx.env, "email")) return unavailable();
  const form = await formOf(ctx.request);
  const token = form?.get("token") ?? "";
  return TOKEN_SHAPE.test(token) ? signInWith(ctx, token) : usedOrExpired();
};

const signInWith = async (ctx: Ctx, token: string): Promise<Response> => {
  const row = await ctx.env.DB.prepare(
    "UPDATE email_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING email, request_json",
  )
    .bind(ctx.nowS, await linkHash(token), ctx.nowS)
    .first<{ email: string; request_json: string }>();
  const request = row === null ? null : parseRequestJson(ctx, row.request_json);
  if (row === null || request === null) return usedOrExpired();
  const account = await resolveAccount(ctx.env, { provider: "email", subject: row.email, email: row.email, emailVerified: true }, ctx.nowS);
  return finishSignIn(ctx, request, account, "email", [linkCookie("", 0)]);
};
