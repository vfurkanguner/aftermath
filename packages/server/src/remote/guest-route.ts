import { readFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GUEST_ASSETS_PATH, GUEST_CLAIM_PATH, GUEST_COOKIE, GUEST_PATH_PREFIX, GUEST_RPC_PATH } from "@aftermath/contracts";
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
 * - `GET /guest/<token>`: the guest's page, a build of its own (`apps/web/src/guest`): none of the app's
 *   data layer, nothing else of the host;
 * - `GET /guest-assets/<file>`: that build's files and the fonts, the same for every link;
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
  path.startsWith(`${GUEST_PATH_PREFIX}/`) || path.startsWith(`${GUEST_ASSETS_PATH}/`) || path === GUEST_CLAIM_PATH || path === GUEST_RPC_PATH;

export const guestCookieName = (linkId: string): string => `${GUEST_COOKIE}_${linkId.replace(/-/g, "")}`;

const json = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: { ...NO_STORE, ...headers } });

const pathOf = (url: string) => new URL(url, "http://guest").pathname;

/** Where the guest's page is built (`apps/web/vite.guest.config.ts`): beside this server's bundle, in the repo and in the packaged app. */
export const GUEST_WEB_DIR = fileURLToPath(new URL("../../../apps/web/dist/guest", import.meta.url));
const GUEST_PAGE = "guest.html";
const FONTS = "fonts/";
/** A file of the page: plain names only, so no path leaves the folder. */
const ASSET_PATTERN = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const ASSET_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};
/** The page's own files only: its scripts, no inline ones; no picture, frame or address but this host's. */
const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const readFileOf = (path: string) => Effect.tryPromise(() => readFile(path)).pipe(Effect.orElseSucceed(() => undefined));

/**
 * The guest routes, for the loopback app and the LAN app. `rpc` is the guest RPC server's HTTP
 * effect (the served group, the same handlers and guard as `/rpc`).
 */
export const guestRoutes = (rpc: Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest | Scope.Scope>, webDir: string = GUEST_WEB_DIR) =>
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
          const page = yield* readFileOf(join(webDir, GUEST_PAGE));
          // A host that ships no page (a server install): no guest can reach one there either.
          if (page === undefined) return HttpServerResponse.empty({ status: HTTP_NOT_FOUND });
          return HttpServerResponse.text(page.toString("utf8"), {
            status: HTTP_OK,
            contentType: "text/html; charset=utf-8",
            headers: {
              ...NO_STORE,
              "content-security-policy": PAGE_CSP,
              "x-frame-options": "DENY",
              "x-content-type-options": "nosniff",
            },
          });
        }),
      );

      yield* router.add(
        "GET",
        `${GUEST_ASSETS_PATH}/*`,
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const path = pathOf(request.url).slice(GUEST_ASSETS_PATH.length + 1);
          const type = ASSET_TYPES[extname(path)];
          // The fonts are the app's own copies, beside the page's folder.
          const file = !ASSET_PATTERN.test(path) || type === undefined ? undefined : yield* readFileOf(join(path.startsWith(FONTS) ? dirname(webDir) : webDir, path));
          if (file === undefined || type === undefined) return HttpServerResponse.empty({ status: HTTP_NOT_FOUND });
          return HttpServerResponse.uint8Array(file, {
            status: HTTP_OK,
            contentType: type,
            // A built file's name carries its hash; a font's does not.
            headers: { "cache-control": path.startsWith(FONTS) ? "public, max-age=86400" : "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" },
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
