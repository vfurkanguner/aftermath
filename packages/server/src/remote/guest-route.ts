import { GUEST_CLAIM_PATH, GUEST_COOKIE, GUEST_COPY, GUEST_PATH_PREFIX, GUEST_RPC_PATH } from "@aftermath/contracts";
import { Clock, Effect, type Scope } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { Caller, guestCallerOf } from "./caller.js";
import { bindLink, claimDecision, guestAdmits, linkById, linkByToken, newSecret } from "./guest-links.js";

/*
 * Cloud 4c, the guest's routes. A guest has no account and no device key: the link's token (in the
 * page's path) is claimed once, and the claim binds the link to that browser with a secret cookie
 * (`aftermath_guest_<linkId>`, HttpOnly). Every guest RPC then carries the cookie; the route admits
 * it only while the link is alive and bound to that browser, and runs it as a `Guest` caller, whom
 * the access guard refuses every tag but the read + propose pair.
 *
 * - `GET /guest/<token>`: the guest's page (self-contained: no app bundle, nothing else of the host);
 * - `POST /guest-api/claim` `{ token }`: binds the first browser, answers `{ linkId }`;
 * - `POST /guest-api/rpc?link=<linkId>`: the RPC server over HTTP (JSON), guest caller.
 *
 * These paths skip the loopback token and the LAN signature: they authenticate themselves.
 */

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer" } as const;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,100}$/;
const LINK_PATTERN = /^[0-9a-f-]{36}$/;

/** Whether a path is one of the guest's (they authenticate themselves). */
export const isGuestPath = (path: string): boolean =>
  path.startsWith(`${GUEST_PATH_PREFIX}/`) || path === GUEST_CLAIM_PATH || path === GUEST_RPC_PATH;

export const guestCookieName = (linkId: string): string => `${GUEST_COOKIE}_${linkId.replace(/-/g, "")}`;

const json = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: { ...NO_STORE, ...headers } });

const pathOf = (url: string) => new URL(url, "http://guest").pathname;

/** The guest's page: reads the chat every few seconds; proposes messages that wait for the owner. */
export const guestPage = (): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Aftermath guest</title>
<style>
:root{color-scheme:light dark;--bg:Canvas;--fg:CanvasText;--muted:GrayText;--gap:12px}
body{margin:0;font:14px/1.5 -apple-system,system-ui,sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:720px;margin:0 auto;padding:var(--gap);display:flex;flex-direction:column;gap:var(--gap);min-height:100vh;box-sizing:border-box}
h1{font-size:16px;margin:0}.muted{color:var(--muted);font-size:12px}
#lines{display:flex;flex-direction:column;gap:var(--gap);flex:1}
.line{white-space:pre-wrap;padding:var(--gap);border-radius:8px;border:1px solid color-mix(in srgb,var(--fg) 15%,transparent)}
.user{align-self:flex-end;max-width:85%}.waiting{opacity:.6;border-style:dashed}
[hidden]{display:none!important}form{display:flex;gap:var(--gap)}textarea{flex:1;font:inherit;padding:8px;border-radius:8px;min-height:44px}
button{font:inherit;padding:8px 16px;border-radius:8px}
</style></head>
<body><main>
<h1 id="title" data-testid="guest-title">…</h1>
<div id="status" class="muted" data-testid="guest-status"></div>
<div id="lines" data-testid="guest-lines"></div>
<form id="form"><textarea id="text" data-testid="guest-input" placeholder="Message"></textarea><button data-testid="guest-send">Propose</button></form>
</main>
<script>
(() => {
  const token = location.pathname.split("/").pop();
  const $ = (id) => document.getElementById(id);
  let linkId = null, seq = 0, stopped = false;
  const stop = (text) => { stopped = true; $("status").textContent = text; $("form").hidden = true; };
  const call = async (tag, payload) => {
    const id = String(++seq);
    const r = await fetch(${JSON.stringify(GUEST_RPC_PATH)} + "?link=" + encodeURIComponent(linkId), {
      method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin",
      body: JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }),
    });
    if (!r.ok) throw new Error("ended");
    const messages = await r.json();
    const exit = (Array.isArray(messages) ? messages : [messages]).find((m) => m && m._tag === "Exit");
    if (!exit || exit.exit._tag !== "Success") throw new Error(JSON.stringify(exit ? exit.exit : messages));
    return exit.exit.value;
  };
  const line = (cls, text) => { const d = document.createElement("div"); d.className = "line " + cls; d.textContent = text; return d; };
  const render = (chat) => {
    $("title").textContent = chat.title;
    $("status").textContent = "Guest view · expires " + new Date(chat.expiresAt).toLocaleString();
    const box = $("lines"); box.replaceChildren();
    for (const l of chat.lines) box.append(line(l.role, l.text));
    for (const w of chat.waiting) { const d = line("user waiting", w.text); d.dataset.testid = "guest-waiting"; d.title = ${JSON.stringify(GUEST_COPY.waiting)}; box.append(d); }
  };
  const refresh = async () => {
    if (stopped) return;
    try { render(await call("GuestReadChat", {})); }
    catch { stop(${JSON.stringify(GUEST_COPY.expired)}); }
  };
  $("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("text").value;
    if (text.trim() === "") return;
    try { await call("GuestProposeMessage", { text }); $("text").value = ""; $("status").textContent = ${JSON.stringify(GUEST_COPY.waiting)}; await refresh(); }
    catch (err) { $("status").textContent = String(err.message); }
  });
  (async () => {
    const r = await fetch(${JSON.stringify(GUEST_CLAIM_PATH)}, { method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ token }) });
    if (r.status === ${HTTP_CONFLICT}) return stop(${JSON.stringify(GUEST_COPY.otherBrowser)});
    if (!r.ok) return stop(${JSON.stringify(GUEST_COPY.expired)});
    linkId = (await r.json()).linkId;
    await refresh();
    setInterval(refresh, 3000);
  })();
})();
</script></body></html>`;

/**
 * The guest routes, for the loopback app and the LAN app. `rpc` is the guest RPC server's HTTP
 * effect (the served group, the same handlers and guard as `/rpc`).
 */
export const guestRoutes = (rpc: Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest | Scope.Scope>) =>
  HttpRouter.use((router) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(effect, SqlClient.SqlClient, sql);

      yield* router.add(
        "GET",
        `${GUEST_PATH_PREFIX}/*`,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const token = pathOf(request.url).slice(GUEST_PATH_PREFIX.length + 1);
          if (!TOKEN_PATTERN.test(token)) return HttpServerResponse.empty({ status: HTTP_NOT_FOUND });
          return HttpServerResponse.text(guestPage(), {
            status: HTTP_OK,
            contentType: "text/html; charset=utf-8",
            headers: {
              ...NO_STORE,
              "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
              "x-frame-options": "DENY",
            },
          });
        }),
      );

      yield* router.add(
        "POST",
        GUEST_CLAIM_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const body = yield* request.json.pipe(Effect.orElseSucceed(() => null));
          const token = body !== null && typeof body === "object" && !Array.isArray(body) ? (body as { token?: unknown }).token : undefined;
          if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return json({ error: "bad-request" }, HTTP_BAD_REQUEST);
          const now = yield* Clock.currentTimeMillis;
          let row = yield* withSql(linkByToken(token));
          const cookie = row === undefined ? undefined : request.cookies[guestCookieName(row.id)];
          let decision = claimDecision(row, now, cookie);
          let secret = cookie;
          if (decision === "bind" && row !== undefined) {
            secret = newSecret();
            if (!(yield* withSql(bindLink(row.id, secret)))) {
              // Another browser bound it first.
              row = yield* withSql(linkByToken(token));
              decision = claimDecision(row, now, cookie);
              secret = cookie;
            } else decision = "same-browser";
          }
          if (decision === "other-browser") return json({ error: "other-browser" }, HTTP_CONFLICT);
          if (decision !== "same-browser" || row === undefined || secret === undefined) return json({ error: "ended" }, HTTP_NOT_FOUND);
          const maxAge = Math.max(0, Math.floor((Number(row.expires_at) - now) / 1000));
          const setCookie = `${guestCookieName(row.id)}=${secret}; Path=/guest-api; Max-Age=${maxAge}; HttpOnly; SameSite=Strict`;
          return json({ linkId: row.id }, HTTP_OK, { "set-cookie": setCookie });
        }).pipe(Effect.catchCause(() => Effect.succeed(json({ error: "ended" }, HTTP_NOT_FOUND)))),
      );

      yield* router.add(
        "POST",
        GUEST_RPC_PATH,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const linkId = new URL(request.url, "http://guest").searchParams.get("link") ?? "";
          if (!LINK_PATTERN.test(linkId)) return HttpServerResponse.empty({ status: HTTP_NOT_FOUND });
          const secret = request.cookies[guestCookieName(linkId)];
          if (secret === undefined) return HttpServerResponse.empty({ status: HTTP_NOT_FOUND });
          const alive = Effect.gen(function* () {
            const row = yield* withSql(linkById(linkId));
            return guestAdmits(row, yield* Clock.currentTimeMillis, secret);
          }).pipe(Effect.catchCause(() => Effect.succeed(false)));
          const row = yield* withSql(linkById(linkId)).pipe(Effect.orElseSucceed(() => undefined));
          if (row === undefined || !(yield* alive)) return HttpServerResponse.empty({ status: HTTP_NOT_FOUND });
          // The guard reads this caller: the guest pair only, and only while `alive` holds.
          return yield* rpc.pipe(Effect.provideService(Caller, guestCallerOf({ linkId, threadId: row.thread_id, alive })));
        }),
      );
    }),
  );
