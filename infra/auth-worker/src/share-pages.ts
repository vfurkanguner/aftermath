import { type Account, accountById } from "./accounts.js";
import { SHARE_CLIENT, shareRedirect } from "./clients.js";
import type { Ctx } from "./context.js";
import { cookieValue, escapeHtml, headers, notFound, page, redirect } from "./http.js";
import { randomToken, sameString, sha256b64url, signJwt, verifyJwt } from "./jose.js";
import { TYP } from "./oidc.js";
import { mayOpen } from "./share-access.js";
import { SHARE_ID, type ShareFile, shareRow, type ShareRow, type ShareScreen, sharing } from "./shares.js";

/*
 * What a share's link shows. It is served from an origin of its own (`SHARE_URL`), never the
 * sign-in's: what people share is not Aftermath's, and must not look like its sign-in page.
 *
 * - `GET /<id>`: the artifact, to whoever its owner let in (`share-access.ts`). A link for anyone
 *   needs no sign-in; the others sign in first (this Worker's own `/authorize`, as the client
 *   `aftermath-share`). `?switch`: signs in again, as somebody else.
 * - `GET /callback`: the way back; keeps a session of a week in a cookie of this origin.
 * - `GET /f/<cap>/<path>`: the files, for the page's sandboxed frames. A sandboxed document has no
 *   origin and sends no cookie, so the URL carries a signed hour-long capability instead. Every
 *   answer is sandboxed by its own CSP too, reaches no network, and is refused as a page of its own.
 */

const SESSION_COOKIE = "__Host-aftermath-share";
const LOGIN_COOKIE = "__Host-aftermath-share-login";
export const SHARE_SESSION_S = 7 * 24 * 60 * 60;
const LOGIN_S = 15 * 60;
const CAP_S = 60 * 60;
const FILES = "/f/";
const SANDBOX = "allow-scripts allow-forms";

const cookie = (name: string, value: string, maxAge: number): string => `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

const gone = (): Response =>
  page(404, { title: "This link does not work", icon: "alert", lead: "The artifact is no longer shared, or the link is not complete.", next: "Ask the person who sent it for a new link." });

/** Sends the browser to sign in, to come back to share `id`. */
const signIn = async (ctx: Ctx, origin: string, id: string): Promise<Response> => {
  const verifier = randomToken(32);
  const state = `${id}.${randomToken(16)}`;
  const login = await signJwt(ctx.keys, TYP.shareLogin, { iss: origin, verifier, state, exp: ctx.nowS + LOGIN_S });
  const query = new URLSearchParams({
    client_id: SHARE_CLIENT,
    redirect_uri: shareRedirect(origin),
    response_type: "code",
    scope: "openid",
    state,
    code_challenge: await sha256b64url(verifier),
    code_challenge_method: "S256",
  });
  return redirect(`${ctx.env.AUTH_URL?.trim() ?? ""}/authorize?${query.toString()}`, 303, [cookie(LOGIN_COOKIE, login, LOGIN_S)]);
};

const callback = async (ctx: Ctx, origin: string): Promise<Response> => {
  const params = ctx.url.searchParams;
  const state = params.get("state") ?? "";
  const id = state.split(".")[0] ?? "";
  // An email link opened in another browser, a cancelled or an old sign-in: start over from here.
  const again = (): Response =>
    page(400, {
      title: "This sign-in didn't finish",
      icon: "alert",
      lead: "Sign in from this browser to see the artifact.",
      ...(SHARE_ID.test(id) ? { body: `<div class="actions"><a class="btn btn-solid" href="/${id}">Sign in</a></div>` } : { next: "Open the link you were sent again." }),
    });
  const login = await verifyJwt(ctx.keys, cookieValue(ctx.request, LOGIN_COOKIE) ?? "", TYP.shareLogin, ctx.nowS);
  if (login === null || login.iss !== origin || typeof login.state !== "string" || typeof login.verifier !== "string" || !sameString(login.state, state)) return again();
  // This Worker made the code, so it is read here: no token is ever given to a browser.
  const code = await verifyJwt(ctx.keys, params.get("code") ?? "", TYP.code, ctx.nowS);
  if (code === null || code.iss !== ctx.env.AUTH_URL?.trim() || code.client_id !== SHARE_CLIENT || code.redirect_uri !== shareRedirect(origin)) return again();
  if (typeof code.sub !== "string" || typeof code.code_challenge !== "string" || !sameString(await sha256b64url(login.verifier), code.code_challenge)) return again();
  const session = await signJwt(ctx.keys, TYP.shareSession, { iss: origin, sub: code.sub, exp: ctx.nowS + SHARE_SESSION_S });
  return redirect(`/${id}`, 303, [cookie(SESSION_COOKIE, session, SHARE_SESSION_S), cookie(LOGIN_COOKIE, "", 0)]);
};

/** Signed in, but not somebody the owner let in. The artifact is not named. */
const noAccess = (id: string, account: Account): Response =>
  page(403, {
    title: "You don’t have access",
    icon: "alert",
    leadHtml: account.email === null ? "This link is for other people." : `You are signed in as <strong>${escapeHtml(account.email)}</strong>, and this link is for other people.`,
    body: `<div class="actions"><a class="btn btn-solid" href="/${id}?switch=1">Use another account</a></div>`,
    next: "Or ask the person who sent it to add your email address.",
  });

const signedIn = async (ctx: Ctx, origin: string): Promise<Account | null> => {
  const session = await verifyJwt(ctx.keys, cookieValue(ctx.request, SESSION_COOKIE) ?? "", TYP.shareSession, ctx.nowS);
  return session !== null && session.iss === origin && typeof session.sub === "string" ? accountById(ctx.env.DB, session.sub) : null;
};

const STYLE = `
:root{color-scheme:light dark;--bg:#fff;--text:#1d1d1f;--muted:#67676c;--line:#dedee2;--canvas:#f5f5f7}
@media (prefers-color-scheme:dark){:root{--bg:#121212;--text:#f2f2f2;--muted:#9a9a9a;--line:#262626;--canvas:#0b0b0b}}
*{box-sizing:border-box}
body{margin:0;height:100dvh;display:flex;flex-direction:column;background:var(--bg);color:var(--text);font:14px/20px -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
header{display:flex;gap:16px;align-items:center;padding:12px 16px;border-bottom:1px solid var(--line)}
h1{margin:0;flex:1;min-width:0;font-size:14px;line-height:20px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
header a{color:var(--muted);text-decoration:none;white-space:nowrap}
header a:hover{color:var(--text)}
iframe{display:block;border:0;background:#fff}
.page{flex:1;width:100%;min-height:0}
.canvas{flex:1;min-height:0;overflow:auto;background:var(--canvas)}
.board{position:relative;margin:0 auto}
.screen{position:absolute}
.screen span{position:absolute;bottom:100%;left:0;max-width:100%;padding-bottom:8px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.screen iframe{width:100%;height:100%;border-radius:12px;box-shadow:0 0 0 1px var(--line)}
`;
const MARGIN = 48;

const encodePath = (path: string): string => path.split("/").map(encodeURIComponent).join("/");

/** `viewer`: the account it is shown to; null for anyone, without a sign-in. */
const view = async (ctx: Ctx, origin: string, row: ShareRow, viewer: string | null): Promise<Response> => {
  const cap = await signJwt(ctx.keys, TYP.shareFiles, { iss: origin, sub: row.id, key: row.object_key, rev: row.access_rev, ...(viewer === null ? {} : { viewer }), exp: ctx.nowS + CAP_S });
  const frame = (path: string, name: string, cls = ""): string =>
    `<iframe${cls} sandbox="${SANDBOX}" referrerpolicy="no-referrer" title="${escapeHtml(name)}" src="${FILES}${cap}/${escapeHtml(encodePath(path))}"></iframe>`;
  let body: string;
  if (row.kind === "page") body = frame("index.html", row.title, ' class="page"');
  else {
    const screens = JSON.parse(row.screens_json) as ShareScreen[];
    const left = Math.min(...screens.map((s) => s.x));
    const top = Math.min(...screens.map((s) => s.y));
    const width = Math.max(...screens.map((s) => s.x + s.width)) - left + 2 * MARGIN;
    const height = Math.max(...screens.map((s) => s.y + s.height)) - top + 2 * MARGIN;
    body = `<div class="canvas"><div class="board" style="width:${width}px;height:${height}px">${screens
      .map((s) => `<div class="screen" style="left:${s.x - left + MARGIN}px;top:${s.y - top + MARGIN}px;width:${s.width}px;height:${s.height}px"><span>${escapeHtml(s.name)}</span>${frame(s.file, s.name)}</div>`)
      .join("")}</div></div>`;
  }
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${escapeHtml(row.title)} · Aftermath</title><style>${STYLE}</style></head>
<body><header><h1>${escapeHtml(row.title)}</h1><a href="https://getaftermath.co">Shared with Aftermath</a></header>${body}</body></html>`,
    {
      status: 200,
      headers: headers({
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; frame-src ${origin}${FILES}; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
      }),
    },
  );
};

/** Content types by extension; anything else is served as bytes (`nosniff` keeps it inert). */
const TYPES: Readonly<Record<string, string>> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json",
  txt: "text/plain; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
};

/** As the app's own artifact frames (`artifactCsp`, packages/server): its own files and inline code, no network. */
const fileCsp = (self: string, origin: string): string =>
  [
    `sandbox ${SANDBOX}`,
    "default-src 'none'",
    `script-src 'unsafe-inline' 'unsafe-eval' ${self}`,
    `style-src 'unsafe-inline' ${self}`,
    `img-src ${self} data: blob:`,
    `font-src ${self} data:`,
    `media-src ${self} data: blob:`,
    `connect-src ${self}`,
    "frame-src 'none'",
    "worker-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    `frame-ancestors ${origin}`,
  ].join("; ");

const file = async (ctx: Ctx, origin: string): Promise<Response> => {
  // Never a page of its own: its address would then vouch for what a stranger wrote.
  if (ctx.request.headers.get("sec-fetch-dest") === "document") return notFound();
  const [cap = "", ...rest] = ctx.url.pathname.slice(FILES.length).split("/");
  const claims = await verifyJwt(ctx.keys, cap, TYP.shareFiles, ctx.nowS);
  if (claims === null || claims.iss !== origin || typeof claims.sub !== "string") return notFound();
  const row = await shareRow(ctx, claims.sub);
  // Unshared, replaced or for fewer people since: the capability ends with what it was for.
  if (row === null || row.object_key !== claims.key || row.access_rev !== claims.rev) return notFound();
  // Asked again for each file: leaving an organization changes nothing of the share itself.
  if (row.access !== "anyone" && (typeof claims.viewer !== "string" || !(await mayOpen(ctx, row, claims.viewer)))) return notFound();
  let path: string;
  try {
    path = decodeURIComponent(rest.join("/"));
  } catch {
    return notFound();
  }
  const found = (JSON.parse(row.files_json) as ShareFile[]).find((f) => f.path === path);
  if (found === undefined) return notFound();
  const object = found.size === 0 ? null : await sharing(ctx)!.bucket.get(row.object_key, { range: { offset: found.at, length: found.size } });
  if (found.size > 0 && object === null) return notFound();
  const h = headers({
    "content-type": TYPES[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? "application/octet-stream",
    "content-security-policy": fileCsp(`${origin}${FILES}${cap}/`, origin),
    // The page's own requests come from no origin (the sandbox): its files answer them all the same.
    "access-control-allow-origin": "*",
    "cross-origin-resource-policy": "cross-origin",
    "x-dns-prefetch-control": "off",
  });
  // `frame-ancestors` says who may frame it.
  h.delete("x-frame-options");
  return new Response(object?.body ?? null, { status: 200, headers: h });
};

/** Every request to `SHARE_URL`: nothing else of this Worker answers there. */
export const sharePages = async (ctx: Ctx): Promise<Response> => {
  const store = sharing(ctx);
  if (store === null || (ctx.request.method !== "GET" && ctx.request.method !== "HEAD")) return notFound();
  const { pathname } = ctx.url;
  if (pathname === "/callback") return callback(ctx, store.origin);
  if (pathname.startsWith(FILES)) return file(ctx, store.origin);
  const id = pathname.slice(1);
  if (!SHARE_ID.test(id)) return gone();
  const row = await shareRow(ctx, id);
  if (row?.access === "anyone") return view(ctx, store.origin, row, null);
  const account = ctx.url.searchParams.has("switch") ? null : await signedIn(ctx, store.origin);
  if (account === null) return signIn(ctx, store.origin, id);
  if (row === null) return gone();
  return (await mayOpen(ctx, row, account.id)) ? view(ctx, store.origin, row, account.id) : noAccess(id, account);
};
