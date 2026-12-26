import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccessGuard, type Actor, GUEST_CLAIM_PATH, GUEST_RPC_PATH, GuestRpcs } from "@aftermath/contracts";
import { Effect, Layer, Option } from "effect";
import { HttpRouter } from "effect/http";
import { RpcSerialization, RpcServer, RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { ChatService, type ChatServiceShape } from "../chat/chat-service.js";
import { dbLayer } from "../db/client.js";
import { guardGuest } from "./access-guard.js";
import { Caller, LOCAL_CALLER } from "./caller.js";
import { guestHandlersLayer } from "./guest-handlers.js";
import { AuthService, type AuthServiceShape } from "../auth/auth-service.js";
import { createLink, type GuestReach, guestLinkUrls, guestReach } from "./guest-links.js";
import { RemoteService, type RemoteServiceShape } from "./remote-service.js";
import { guestCookieName, guestRoutes, isGuestPath } from "./guest-route.js";

/*
 * Cloud 4c, the guest's HTTP routes end to end in process: the page's claim binds one browser
 * (its cookie), the guest RPC over HTTP JSON reads the chat (text only) and proposes, a second
 * browser and an owner tag are refused, and the owner's Send makes the held message a turn
 * attributed "guest via <owner>".
 */

const dirs: string[] = [];
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Sent {
  readonly threadId: string;
  readonly text: string;
  readonly actor: Actor | undefined;
  readonly isOwner: boolean | undefined;
}

const stubChat = (sent: Sent[]) =>
  Layer.succeed(ChatService, {
    sendMessage: (threadId: string, text: string, _a: ReadonlyArray<string>, actor?: Actor, isOwner?: boolean) =>
      Effect.sync(() => {
        sent.push({ threadId, text, actor, isOwner });
        return { turnId: "turn-1" };
      }),
    queueMessage: () => Effect.die("unused"),
  } as unknown as ChatServiceShape);

/** The guard's guest branch as `accessGuardLayer` runs it; any other caller passes (the owner). */
const testGuard = Layer.succeed(
  AccessGuard,
  AccessGuard.of((effect, { rpc }) =>
    Effect.flatMap(Effect.serviceOption(Caller), (caller) =>
      Option.isSome(caller) && caller.value._tag === "Guest" ? guardGuest(caller.value.guest, rpc._tag, effect) : effect,
    ),
  ),
);

const setUp = async () => {
  const dir = mkdtempSync(join(tmpdir(), "guest-route-"));
  dirs.push(dir);
  const sent: Sent[] = [];
  const dbL = dbLayer(dir);
  const seeded = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe(`INSERT INTO projects (id, name, path, created_at) VALUES ('p1', 'p1', '/tmp/p1', '2026-01-01T00:00:00Z')`);
      yield* sql.unsafe(
        `INSERT INTO threads (id, project_id, title, agent, model, permission_mode, created_at, updated_at) VALUES ('t1', 'p1', 'Fix the login', 'claude', 'm', 'default', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
      );
      const rows: Array<[number, string, string]> = [
        [1, "user-message", JSON.stringify({ type: "user-message", text: "fix login" })],
        [2, "tool-call", JSON.stringify({ type: "tool-call", name: "Read", input: { path: "/secret" } })],
        [3, "text-delta", JSON.stringify({ type: "text-delta", partId: "a", text: "Done." })],
      ];
      for (const [seq, type, body] of rows) {
        yield* sql.unsafe(`INSERT INTO messages (thread_id, seq, turn_id, type, body, at) VALUES ('t1', ?, 'turn-0', ?, ?, '2026-01-01T00:00:00Z')`, [seq, type, body]);
      }
      return yield* createLink("t1", undefined, Date.now());
    }).pipe(Effect.provide(dbL), Effect.scoped, Effect.orDie),
  );

  const protocol = await Effect.runPromise(RpcServer.makeProtocolWithHttpEffect().pipe(Effect.provide(RpcSerialization.layerJson)));
  const Served = GuestRpcs.middleware(AccessGuard);
  const handlers = guestHandlersLayer.pipe(Layer.provide(stubChat(sent)));
  const server = RpcServer.layer(Served).pipe(
    Layer.provide(handlers),
    Layer.provide(testGuard),
    Layer.provide(Layer.succeed(RpcServer.Protocol, protocol.protocol)),
  );
  // The web build: the guest's folder inside the app's, whose own files are never served here.
  const dist = join(dir, "dist");
  for (const sub of ["guest/assets", "fonts/inter", "assets"]) mkdirSync(join(dist, sub), { recursive: true });
  writeFileSync(join(dist, "guest/guest.html"), "<!doctype html><title>Guest</title>");
  writeFileSync(join(dist, "guest/assets/guest-1.js"), "guest()");
  writeFileSync(join(dist, "guest/assets/notes.txt"), "not served");
  writeFileSync(join(dist, "fonts/inter/Inter.woff2"), "font");
  writeFileSync(join(dist, "assets/app.js"), "app()");
  const app = Layer.mergeAll(server, guestRoutes(protocol.httpEffect, join(dist, "guest"))).pipe(Layer.provide(dbL));
  const { handler, dispose } = HttpRouter.toWebHandler(app, { disableLogger: true });
  disposers.push(dispose);
  return { handler: handler as (r: Request) => Promise<Response>, token: seeded.token, linkId: seeded.link.id, sent, dbL, handlers };
};

const claim = (handler: (r: Request) => Promise<Response>, token: string, cookie?: string) =>
  handler(
    new Request(`http://host${GUEST_CLAIM_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie === undefined ? {} : { cookie }) },
      body: JSON.stringify({ token }),
    }),
  );

const rpc = async (handler: (r: Request) => Promise<Response>, linkId: string, cookie: string, tag: string, payload: unknown) => {
  const r = await handler(
    new Request(`http://host${GUEST_RPC_PATH}?link=${linkId}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] }),
    }),
  );
  if (!r.ok) return { status: r.status, exit: undefined };
  const messages = (await r.json()) as Array<{ _tag: string; exit?: { _tag: string; value?: unknown; cause?: unknown } }>;
  return { status: r.status, exit: messages.find((m) => m._tag === "Exit")?.exit };
};

describe("guest routes", () => {
  test("one browser claims, reads text only, proposes; a second browser and an owner tag are refused", async () => {
    const { handler, token, linkId } = await setUp();

    const page = await handler(new Request(`http://host/guest/${token}`));
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("cache-control")).toBe("no-store");
    const csp = page.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("script-src 'self';");
    expect(csp).toContain("img-src data:;");

    const first = await claim(handler, token);
    expect(first.status).toBe(200);
    expect(((await first.json()) as { linkId: string }).linkId).toBe(linkId);
    const setCookie = first.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    const cookie = setCookie.split(";")[0]!;
    expect(cookie.startsWith(`${guestCookieName(linkId)}=`)).toBe(true);

    // The same browser again: admitted; another browser: refused.
    expect((await claim(handler, token, cookie)).status).toBe(200);
    expect((await claim(handler, token)).status).toBe(409);
    expect((await claim(handler, token, `${guestCookieName(linkId)}=forged`)).status).toBe(409);

    const read = await rpc(handler, linkId, cookie, "GuestReadChat", {});
    expect(read.exit?._tag).toBe("Success");
    const chat = read.exit?.value as { title: string; lines: unknown[] };
    expect(chat.title).toBe("Fix the login");
    expect(chat.lines).toEqual([
      { role: "user", text: "fix login" },
      { role: "assistant", text: "Done." },
    ]);
    expect(JSON.stringify(chat)).not.toContain("/secret");

    const proposed = await rpc(handler, linkId, cookie, "GuestProposeMessage", { text: "add a test" });
    expect(proposed.exit?._tag).toBe("Success");
    const again = await rpc(handler, linkId, cookie, "GuestReadChat", {});
    expect((again.exit?.value as { waiting: Array<{ text: string }> }).waiting.map((w) => w.text)).toEqual(["add a test"]);

    // An owner tag (and so anything but the pair) is refused to a guest.
    const owner = await rpc(handler, linkId, cookie, "CreateGuestLink", { threadId: "t1" });
    expect(owner.exit?._tag).toBe("Failure");
    expect(JSON.stringify(owner.exit)).toContain("NotFound");

    // Without the bound browser's cookie: nothing.
    expect((await rpc(handler, linkId, `${guestCookieName(linkId)}=forged`, "GuestReadChat", {})).status).toBe(404);
  });

  test("the page's own files are served to anyone, and nothing else is", async () => {
    const { handler } = await setUp();
    const get = (path: string) => handler(new Request(`http://host${path}`));
    const script = await get("/guest-assets/assets/guest-1.js");
    expect([script.status, script.headers.get("content-type"), await script.text()]).toEqual([200, "text/javascript; charset=utf-8", "guest()"]);
    expect((await get("/guest-assets/fonts/inter/Inter.woff2")).headers.get("content-type")).toBe("font/woff2");
    for (const path of [
      "assets/notes.txt",
      "assets/app.js",
      "guest.html",
      "..%2fassets/app.js",
      "%2e%2e/assets/app.js",
      "assets/..%5c..%5cassets/app.js",
      "fonts/..%2fassets/app.js",
      "fonts//inter/Inter.woff2",
      "assets/missing.js",
      "",
    ])
      expect((await get(`/guest-assets/${path}`)).status, path).toBe(404);
    expect(isGuestPath("/guest-assets/assets/guest-1.js")).toBe(true);
    expect(isGuestPath("/guest-assetsx")).toBe(false);
  });

  test("a revoked link ends the bound browser's access", async () => {
    const { handler, token, linkId, dbL, handlers } = await setUp();
    const cookie = ((await claim(handler, token)).headers.get("set-cookie") ?? "").split(";")[0]!;
    expect((await rpc(handler, linkId, cookie, "GuestReadChat", {})).exit?._tag).toBe("Success");
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(GuestRpcs);
        yield* client.RevokeGuestLink({ linkId });
      }).pipe(Effect.provide(handlers), Effect.provideService(Caller, LOCAL_CALLER), Effect.provide(dbL), Effect.scoped, Effect.orDie),
    );
    expect((await rpc(handler, linkId, cookie, "GuestReadChat", {})).status).toBe(404);
    expect((await claim(handler, token, cookie)).status).toBe(404);
  });

  test("only the owner's Send makes a held message a turn, attributed guest via <owner>; Dismiss drops it", async () => {
    const { handler, token, linkId, sent, dbL, handlers } = await setUp();
    const cookie = ((await claim(handler, token)).headers.get("set-cookie") ?? "").split(";")[0]!;
    await rpc(handler, linkId, cookie, "GuestProposeMessage", { text: "first" });
    await rpc(handler, linkId, cookie, "GuestProposeMessage", { text: "second" });
    expect(sent).toEqual([]);
    await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(GuestRpcs);
        const held = yield* client.ListHeldGuestMessages({ threadId: "t1" });
        expect(held.map((m) => m.text)).toEqual(["first", "second"]);
        yield* client.SendGuestMessage({ id: held[0]!.id });
        yield* client.DismissGuestMessage({ id: held[1]!.id });
        expect(yield* client.ListHeldGuestMessages({ threadId: "t1" })).toEqual([]);
        // Decided once: a second Send is NotFound.
        const twice = yield* Effect.flip(client.SendGuestMessage({ id: held[0]!.id }));
        expect(twice._tag).toBe("NotFound");
      }).pipe(Effect.provide(handlers), Effect.provideService(Caller, LOCAL_CALLER), Effect.provide(dbL), Effect.scoped, Effect.orDie),
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toBe("first");
    expect(sent[0]!.threadId).toBe("t1");
    expect(sent[0]!.isOwner).toBe(true);
    expect(sent[0]!.actor?.name.startsWith("guest via ")).toBe(true);
  });
});

describe("the link a guest on another device opens", () => {
  test("built from the host's reachable routes, never a loopback address", () => {
    const token = "t".repeat(43);
    expect(guestLinkUrls(["127.0.0.1:5123", "0.0.0.0:5123", "localhost:5123", "::1:5123", "192.168.1.20:5123", "100.64.0.2:5123", "mac.tail1.ts.net:5123"], token)).toEqual([
      `http://192.168.1.20:5123/guest/${token}`,
      `http://100.64.0.2:5123/guest/${token}`,
      `http://mac.tail1.ts.net:5123/guest/${token}`,
    ]);
    expect(guestLinkUrls(["fd7a:115c::5:5123"], token)).toEqual([`http://[fd7a:115c::5]:5123/guest/${token}`]);
    expect(guestLinkUrls([], token)).toEqual([]);
    expect(guestLinkUrls(["no-port", "host:abc"], token)).toEqual([]);
  });

  test("guestReach: tailnet routes are left out while the same-user check is on (it refuses a guest at accept)", () => {
    const lan = ["192.168.1.20:5123"];
    const tailnet = ["100.64.0.2:5123", "mac.tail1.ts.net:5123"];
    expect(guestReach({ direct: false, sameUserCheck: true, lan, tailnet })).toEqual({ routes: lan, unreachable: null });
    expect(guestReach({ direct: false, sameUserCheck: false, lan, tailnet })).toEqual({ routes: [...lan, ...tailnet], unreachable: null });
    // Tailscale only, check on: nothing a guest opens, and the owner is told why.
    expect(guestReach({ direct: false, sameUserCheck: true, lan: [], tailnet })).toEqual({ routes: [], unreachable: "same-user-only" });
    expect(guestReach({ direct: false, sameUserCheck: true, lan: [], tailnet: [] })).toEqual({ routes: [], unreachable: "remote-off" });
  });

  test("guestReach: a direct (cloud/server) host has no guest route, and says it is the host", () => {
    expect(guestReach({ direct: true, sameUserCheck: false, lan: ["127.0.0.1:5123"], tailnet: [] })).toEqual({ routes: [], unreachable: "host" });
  });

  const created = async (routes: ReadonlyArray<string> | GuestReach | undefined, ownerName?: string) => {
    const { dbL } = await setUp();
    const sent: Sent[] = [];
    let handlers = guestHandlersLayer.pipe(Layer.provide(stubChat(sent)));
    if (routes !== undefined) {
      const reach: GuestReach = "routes" in routes ? routes : { routes, unreachable: routes.length === 0 ? "remote-off" : null };
      handlers = handlers.pipe(Layer.provide(Layer.succeed(RemoteService, { guestReach: Effect.succeed(reach) } as unknown as RemoteServiceShape)));
    }
    if (ownerName !== undefined) {
      const owner = Option.some({ userId: "u1", name: ownerName, email: "owner@example.test", accountSub: null });
      handlers = handlers.pipe(Layer.provide(Layer.succeed(AuthService, { owner: Effect.succeed(owner) } as unknown as AuthServiceShape)));
    }
    return Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(GuestRpcs);
        const link = yield* client.CreateGuestLink({ threadId: "t1" });
        // A held message sent by the local owner names the signed-in owner.
        yield* SqlClient.SqlClient.pipe(Effect.flatMap((sql) => sql.unsafe(`INSERT INTO guest_messages (id, link_id, thread_id, text, created_at, state) VALUES ('m1', ?, 't1', 'hi', 1, 'held')`, [link.link.id])));
        yield* client.SendGuestMessage({ id: "m1" });
        return { link, sent };
      }).pipe(Effect.provide(handlers), Effect.provideService(Caller, LOCAL_CALLER), Effect.provide(dbL), Effect.scoped, Effect.orDie),
    );
  };

  test("CreateGuestLink answers the host's LAN and tailnet URLs, not the window's loopback", async () => {
    const { link } = await created(["127.0.0.1:5123", "192.168.1.20:5123", "mac.tail1.ts.net:5123"]);
    expect(link.urls).toEqual([`http://192.168.1.20:5123/guest/${link.token}`, `http://mac.tail1.ts.net:5123/guest/${link.token}`]);
    for (const url of link.urls) expect(new URL(url).hostname).not.toMatch(/^(127\.|localhost$|\[::1\]$)/);
  });

  test("no reachable route (remote access off): no URL, and why", async () => {
    expect((await created([])).link).toMatchObject({ urls: [], unreachable: "remote-off" });
    expect((await created(undefined)).link).toMatchObject({ urls: [], unreachable: "remote-off" });
    expect((await created(["127.0.0.1:5123"])).link).toMatchObject({ urls: [], unreachable: "remote-off" });
    expect((await created(["192.168.1.20:5123"])).link.unreachable).toBeNull();
  });

  test("a direct host's link says guest links are not on this host, not to turn on Remote access", async () => {
    expect((await created({ routes: [], unreachable: "host" })).link).toMatchObject({ urls: [], unreachable: "host" });
    expect((await created({ routes: [], unreachable: "same-user-only" })).link).toMatchObject({ urls: [], unreachable: "same-user-only" });
  });

  test("Send by this Mac's owner is attributed guest via the signed-in owner's name", async () => {
    const { sent } = await created([], "Ada Lovelace");
    expect(sent[0]?.actor?.name).toBe("guest via Ada Lovelace");
  });
});
