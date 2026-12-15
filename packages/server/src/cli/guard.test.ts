import { Effect, Layer } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { afterAll, describe, expect, it } from "vite-plus/test";
import { tokenGuard } from "../http.js";
import type { ServerClaimControl } from "../machines/server-claim.js";
import { CLI_PAIR_PATH, CLI_STATUS_PATH } from "./protocol.js";
import { cliRoute } from "./route.js";

/*
 * The real token guard (`http.ts`) in front of the CLI routes, over HTTP: the Bearer header is the
 * full token's on `/cli/*` only; elsewhere, and for any other token, the answer is 401.
 */

const TOKEN = "t".repeat(64);
const WINDOW_TOKEN = "w".repeat(64);

const claim: ServerClaimControl = {
  owner: Effect.succeed(undefined),
  redeem: () => Effect.succeed(false),
  release: () => Effect.void,
  currentCode: Effect.succeed("ABCDEFGH"),
  offer: () => Effect.succeed({ code: "ABCDEFGH", until: Date.UTC(2026, 11, 15) }),
};

const app = Layer.mergeAll(
  cliRoute({
    version: "1.2.3",
    port: () => 4780,
    ready: () => true,
    direct: { host: "0.0.0.0", port: 8443, publicAddress: "box.example.com", publicPort: 443, machineKind: "server", tls: undefined, trustProxy: false },
    claim,
    directHost: () => ({ hostId: "hostab", noisePub: "B".repeat(43) }),
  }),
  HttpRouter.use((router) => router.add("GET", "/rpc", Effect.succeed(HttpServerResponse.text("rpc")))),
).pipe(
  // A gate that would admit a window token on a remote path: it must never matter on /cli/*.
  Layer.provide(tokenGuard(TOKEN, (request) => request.headers.authorization === `Bearer ${WINDOW_TOKEN}`)),
  Layer.provide(HttpServer.layerServices),
);
const web = HttpRouter.toWebHandler(app, { disableLogger: true });
afterAll(() => web.dispose());

const call = (path: string, init: { method?: string; bearer?: string; query?: string } = {}) =>
  web.handler(
    new Request(`http://127.0.0.1:4780${path}${init.query === undefined ? "" : `?token=${init.query}`}`, {
      method: init.method ?? "GET",
      headers: init.bearer === undefined ? {} : { authorization: `Bearer ${init.bearer}` },
    }),
  );

describe("the token guard on the CLI routes", () => {
  it("answers /cli/status and /cli/pair with the full token as a Bearer header", async () => {
    const status = await call(CLI_STATUS_PATH, { bearer: TOKEN });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ version: "1.2.3" });
    const pair = await call(CLI_PAIR_PATH, { method: "POST", bearer: TOKEN });
    expect(pair.status).toBe(200);
    expect(await pair.json()).toMatchObject({ state: "offer", code: "ABCD-EFGH" });
  });

  it("refuses /cli/* without a token, with a wrong one, or with a window token", async () => {
    expect((await call(CLI_STATUS_PATH)).status).toBe(401);
    expect((await call(CLI_STATUS_PATH, { bearer: "x".repeat(64) })).status).toBe(401);
    expect((await call(CLI_STATUS_PATH, { bearer: TOKEN.slice(1) })).status).toBe(401);
    expect((await call(CLI_PAIR_PATH, { bearer: WINDOW_TOKEN })).status).toBe(401);
    expect((await call(CLI_PAIR_PATH, { method: "POST", bearer: WINDOW_TOKEN })).status).toBe(401);
  });

  it("takes the Bearer header on /cli/* only: elsewhere only the query token works, as before", async () => {
    expect((await call("/rpc", { bearer: TOKEN })).status).toBe(401);
    expect((await call("/rpc", { query: TOKEN })).status).toBe(200);
    // A path that only starts like /cli (no slash) is not a CLI path.
    expect((await call("/cli-status", { bearer: TOKEN })).status).toBe(401);
  });
});
