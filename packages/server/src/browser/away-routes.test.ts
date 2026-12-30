import { createServer, request, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, expect, test } from "vite-plus/test";
import type { Tunnels } from "../ports/port-tunnel.js";
import { type AwayPlace, type AwayRoute, makeAwayRoutes } from "./away-routes.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

const serve = async (body: string): Promise<{ readonly port: number; hits: number }> => {
  const at = { port: 0, hits: 0 };
  const server: Server = createServer((req, res) => {
    at.hits++;
    res.end(`${body} ${req.url}`);
  });
  await new Promise<void>((go) => server.listen(0, "127.0.0.1", go));
  cleanups.push(() => (server.closeAllConnections(), server.close()));
  at.port = (server.address() as AddressInfo).port;
  return at;
};

const get = (r: AwayRoute, url: string, method = "GET"): Promise<{ readonly status: number; readonly body: string }> =>
  new Promise((resolve, reject) => {
    const headers = { "proxy-authorization": `Basic ${Buffer.from(`${r.username}:${r.password}`).toString("base64")}` };
    const req = request({ host: "127.0.0.1", port: r.port, path: url, method, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
const tunnel = (r: AwayRoute, to: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const headers = { "proxy-authorization": `Basic ${Buffer.from(`${r.username}:${r.password}`).toString("base64")}` };
    const req = request({ host: "127.0.0.1", port: r.port, path: to, method: "CONNECT", headers });
    req.on("connect", (res, socket) => (socket.destroy(), resolve(res.statusCode ?? 0)));
    req.on("error", reject);
    req.end();
  });

const setup = async (names: Record<string, string[]> = {}) => {
  const there = await serve("there");
  const places = new Map<string, AwayPlace>([
    ["a", { hostId: "h", peer: { threadId: "pa" } }],
    ["b", { hostId: "h", peer: { threadId: "pb" } }],
    ["other", { hostId: "h2", peer: { threadId: "po" } }],
    ["left", { hostId: "h", peer: null }],
  ]);
  const dialled: string[] = [];
  const seen: string[] = [];
  const own = await serve("own");
  let now = 1_000;
  const tunnels: Tunnels = {
    dial: async ({ hostId, threadId, port }) => {
      dialled.push(`${hostId}/${threadId}:${port}`);
      return new Promise<Duplex>((go, no) => {
        const s = connect(there.port, "127.0.0.1", () => go(s));
        s.once("error", no);
      });
    },
    seen: (hostId) => void seen.push(hostId),
    close: () => undefined,
  };
  const routes = makeAwayRoutes({
    placeOf: async (id) => places.get(id) ?? null,
    connect: () => async () => null,
    tunnels,
    resolve: async (h) => names[h] ?? [],
    framesOn: (port) => port === own.port,
    now: () => now,
    tellEveryMs: 10,
  });
  cleanups.push(routes.close);
  return { routes, places, dialled, seen, own, later: (ms: number) => void (now += ms) };
};

test("a thread that works here has no route", async () => {
  const { routes } = await setup();
  expect(await routes.route("home", "p")).toBeNull();
});

test("localhost is the thread's machine, however it is spelled, never this Mac", async () => {
  const mac = await serve("mac");
  const s = await setup({ "rebind.test": ["127.0.0.1"] });
  const r = (await s.routes.route("a", "p"))!;
  for (const host of ["localhost", "127.0.0.1", "app.localhost", "0.0.0.0", "[::1]", "2130706433", "rebind.test"]) expect(await get(r, `http://${host}:${mac.port}/x`), host).toEqual({ status: 200, body: "there /x" });
  expect(await tunnel(r, `localhost:${mac.port}`)).toBe(200);
  expect(mac.hits).toBe(0);
  expect(new Set(s.dialled)).toEqual(new Set([`h/pa:${mac.port}`]));
});

test("this Mac's network is closed by its real address, whatever name leads there", async () => {
  const names = { "nas.test": ["192.168.1.5"], "ten.test": ["10.0.0.1"], "six.test": ["fd00::1"], "nat.test": ["64:ff9b::c0a8:105"] };
  const s = await setup(names);
  const r = (await s.routes.route("a", "p"))!;
  for (const host of ["192.168.1.1", "3232235777", "10.0.0.1", "[fe80::1]", "169.254.169.254", ...Object.keys(names)]) {
    expect((await get(r, `http://${host}/`)).status, host).toBe(403);
    expect(await tunnel(r, `${host}:443`), host).toBe(403);
  }
  expect((await get(r, "http://192.168.1.1/")).body).toContain("your own network");
  expect(s.dialled).toEqual([]);
});

test("this Mac's own server shows a page by its secret address, read only, and nothing else", async () => {
  const s = await setup();
  const r = (await s.routes.route("a", "p"))!;
  const at = `http://127.0.0.1:${s.own.port}`;
  const cap = "c".repeat(43);
  expect((await get(r, `${at}/frame/${cap}/index.html`)).body).toBe(`own /frame/${cap}/index.html`);
  expect(s.own.hits).toBe(1);
  // Everything else on that number is the other machine's.
  for (const [url, method] of [[`${at}/frame/${cap}/x`, "POST"], [`${at}/healthz`, "GET"], [`${at}/frame/${cap}/../../healthz`, "GET"], [`${at}/frame/${cap}/%2e%2e/%2e%2e/healthz`, "GET"]] as const) expect((await get(r, url, method)).body, url).toMatch(/^there/);
  expect(s.own.hits).toBe(1);
});

test("a project's threads on one machine share a session; a port is the one's shown last; another machine or project has its own", async () => {
  const s = await setup();
  const a = (await s.routes.route("a", "p"))!;
  const b = (await s.routes.route("b", "p"))!;
  expect(b).toEqual(a);
  await get(a, "http://localhost:3000/");
  await s.routes.route("a", "p");
  await get(a, "http://localhost:3000/");
  expect(s.dialled).toEqual(["h/pb:3000", "h/pa:3000"]);
  const other = (await s.routes.route("other", "p"))!;
  expect(other.key).not.toBe(a.key);
  expect(other.username).not.toBe(a.username);
  expect((await s.routes.route("a", "p2"))!.username).not.toBe(a.username);
});

test("a thread that came back, or is not followed, has no localhost there", async () => {
  const s = await setup();
  const r = (await s.routes.route("a", "p"))!;
  s.places.set("a", null);
  expect((await get(r, "http://localhost:3000/")).status).toBe(502);
  expect(await s.routes.route("left", "p")).toMatchObject({ key: "h" });
  expect((await get(r, "http://localhost:3000/")).status).toBe(502);
  expect(s.dialled).toEqual([]);
});

test("a machine counts as looked at once a person used a page, and for half an hour after", async () => {
  const s = await setup();
  const r = (await s.routes.route("a", "p"))!;
  await get(r, "http://localhost:3000/");
  await new Promise((go) => setTimeout(go, 40));
  expect(s.seen).toEqual([]);
  s.routes.used("home");
  s.routes.used("a");
  await expect.poll(() => s.seen.length).toBeGreaterThan(2);
  expect(new Set(s.seen)).toEqual(new Set(["h"]));
  s.later(31 * 60_000);
  await new Promise((go) => setTimeout(go, 40));
  const n = s.seen.length;
  await new Promise((go) => setTimeout(go, 40));
  expect(s.seen.length).toBe(n);
  // Only the web since: that keeps no machine awake.
  s.routes.used("a");
  await new Promise((go) => setTimeout(go, 40));
  expect(s.seen.length).toBe(n);
});
