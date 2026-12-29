import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { addressOpen, addressPublic, listeningPorts } from "./addresses.js";
import { chromiumArgs } from "./chromium.js";
import { findBrowser } from "./find-browser.js";
import { type FilterProxy, type FilterProxyOptions, makeFilterProxy, type ProxyGrant } from "./proxy.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

const serve = async (body: string): Promise<number> => {
  const server: Server = createServer((req, res) => res.end(`${body} ${req.headers.host} ${req.headers["proxy-authorization"] ?? "-"}`));
  await new Promise<void>((go) => server.listen(0, "127.0.0.1", go));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return (server.address() as AddressInfo).port;
};

const proxyWith = async (opts: Partial<FilterProxyOptions>): Promise<FilterProxy> => {
  const proxy = await makeFilterProxy({
    ownPorts: () => new Set(),
    connectLocal: (port) => new Promise((go, no) => { const s = connect(port, "127.0.0.1", () => go(s)); s.once("error", no); }),
    ...opts,
  });
  cleanups.push(proxy.close);
  return proxy;
};

const auth = (g: ProxyGrant) => ({ "proxy-authorization": `Basic ${Buffer.from(`${g.username}:${g.password}`).toString("base64")}` });
const get = (proxy: FilterProxy, url: string, headers: Record<string, string>, method = "GET"): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: proxy.port, path: url, method, headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
const tunnel = (proxy: FilterProxy, to: string, headers: Record<string, string>): Promise<number> =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: proxy.port, path: to, method: "CONNECT", headers });
    req.on("connect", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });

describe("addressOpen", () => {
  const own = new Set([4780]);
  test("link-local, metadata and IPv6 spellings of them are closed on every port", () => {
    for (const a of ["169.254.169.254", "169.254.0.1", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "64:ff9b::a9fe:a9fe", "2002:a9fe:a9fe::1", "::a9fe:a9fe", "fe80::1", "fe80::1%en0", "febf::1", "fd00:ec2::254", "fd20:ce::254", "100.100.100.200", "168.63.129.16", "224.0.0.1", "ff02::1", "nonsense", ""]) {
      expect(addressOpen(a, 80, own), a).toBe(false);
    }
  });
  test("the server's own port is closed on every address of this machine, other ports are not", () => {
    const interfaces = Object.values(networkInterfaces()).flatMap((i) => i ?? []).map((i) => i.address).filter((a) => !a.startsWith("fe80") && !a.startsWith("169.254"));
    for (const a of ["127.0.0.1", "127.9.9.9", "0.0.0.0", "::1", "::", "::ffff:127.0.0.1", "::ffff:7f00:1", ...interfaces]) {
      expect(addressOpen(a, 4780, own), a).toBe(false);
      expect(addressOpen(a, 5173, own), a).toBe(true);
    }
    expect(addressOpen("93.184.216.34", 4780, own)).toBe(true);
    expect(addressOpen("2606:4700::1111", 443, own)).toBe(true);
    expect(addressOpen("64:ff9b::7f00:1", 5173, own)).toBe(false);
  });
  test("only the internet is public: no private network, nor any this machine is on", () => {
    const own = Object.values(networkInterfaces()).flatMap((i) => i ?? []).map((i) => i.address);
    for (const a of ["127.0.0.1", "0.0.0.0", "::1", "::ffff:127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.1", "192.168.1.1", "100.64.0.1", "169.254.169.254", "::ffff:192.168.1.1", "fd12::1", "fe80::1%en0", "fec0::1", "64:ff9b::c0a8:101", "64:ff9b::a01:203", "64:ff9b::ac10:1", "2002:c0a8:101::1", "::c0a8:101", "", "nas", ...own]) expect(addressPublic(a), a).toBe(false);
    for (const a of ["93.184.216.34", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "64:ff9b::5db8:d822"]) expect(addressPublic(a), a).toBe(true);
  });

  test("every port this process listens on is known", async () => {
    const port = await serve("x");
    expect(listeningPorts().has(port)).toBe(true);
  });
});

describe("the filtering proxy", () => {
  test("forwards nothing without a context's credentials, nor passes them on", async () => {
    const port = await serve("dev");
    const proxy = await proxyWith({});
    const g = proxy.grant({ kind: "web" });
    expect((await get(proxy, `http://localhost:${port}/`, {})).status).toBe(407);
    expect((await get(proxy, `http://localhost:${port}/`, { "proxy-authorization": `Basic ${Buffer.from(`${g.username}:wrong`).toString("base64")}` })).status).toBe(407);
    expect(await tunnel(proxy, `127.0.0.1:${port}`, {})).toBe(407);
    expect(await get(proxy, `http://localhost:${port}/`, auth(g))).toEqual({ status: 200, body: `dev localhost:${port} -` });
    expect(await tunnel(proxy, `127.0.0.1:${port}`, auth(g))).toBe(200);
    g.revoke();
    expect((await get(proxy, `http://localhost:${port}/`, auth(g))).status).toBe(407);
  });

  test("refuses its own server's port and metadata, by any name or spelling, in requests and tunnels", async () => {
    const port = await serve("own");
    const names: Record<string, string[]> = { "rebind.test": ["127.0.0.1"], "meta.test": ["169.254.169.254"], "mixed.test": ["169.254.169.254", "127.0.0.1"], "six.test": ["::ffff:127.0.0.1"] };
    const proxy = await proxyWith({ ownPorts: () => new Set([port]), resolve: async (h) => names[h] ?? [] });
    const g = proxy.grant({ kind: "web" });
    for (const host of ["127.0.0.1", "localhost", "a.localhost", "localhost.", "0", "0x7f.1", "2130706433", "[::1]", "[::ffff:127.0.0.1]", "rebind.test", "mixed.test", "six.test"]) {
      expect((await get(proxy, `http://${host}:${port}/`, auth(g))).status, host).toBe(403);
      expect(await tunnel(proxy, `${host}:${port}`, auth(g)), host).toBe(403);
      expect(g.failure(`http://${host}:${port}/x`), host).toBe("blocked");
    }
    for (const host of ["169.254.169.254", "[fe80::1]", "[fd00:ec2::254]", "meta.test"]) {
      expect((await get(proxy, `http://${host}/latest/meta-data`, auth(g))).status, host).toBe(403);
      expect(await tunnel(proxy, `${host}:443`, auth(g)), host).toBe(403);
    }
    expect((await get(proxy, "http://nowhere.test/", auth(g))).status).toBe(502);
    expect(g.failure("http://nowhere.test/")).toBe("unresolved");
  });

  test("a dev server on this machine is reached through connectLocal, near the chat's folder", async () => {
    const port = await serve("dev");
    const asked: unknown[] = [];
    const proxy = await proxyWith({ connectLocal: (p, o) => { asked.push([p, o]); return new Promise((go) => { const s = connect(p, "127.0.0.1", () => go(s)); }); } });
    expect((await get(proxy, `http://[::1]:${port}/`, auth(proxy.grant({ kind: "web", near: "/work/a" })))).status).toBe(200);
    expect(asked).toEqual([[port, { near: "/work/a" }]]);
  });

  test("a page being printed reaches its own folder on the server and nothing else", async () => {
    const port = await serve("frame");
    const other = await serve("dev");
    const proxy = await proxyWith({ ownPorts: () => new Set([port]) });
    const folder = `http://127.0.0.1:${port}/frame/${"a".repeat(20)}/`;
    const g = proxy.grant({ kind: "frame", folder });
    expect((await get(proxy, `${folder}index.html`, auth(g))).status).toBe(200);
    expect((await get(proxy, `${folder}x`, auth(g), "POST")).status).toBe(403);
    for (const url of [`${folder}../${"b".repeat(20)}/x`, `${folder}%2e%2e/x`, `http://127.0.0.1:${port}/healthz`, `http://localhost:${port}/frame/${"a".repeat(20)}/x`, `http://127.0.0.1:${other}/`]) {
      expect((await get(proxy, url, auth(g))).status, url).toBe(403);
    }
    expect(await tunnel(proxy, `127.0.0.1:${port}`, auth(g))).toBe(403);
  });
});

describe("findBrowser", () => {
  test("the named path, else the newest headless shell; none: undefined", () => {
    const root = mkdtempSync(join(tmpdir(), "find-browser-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const put = (dir: string, name: string): string => {
      mkdirSync(join(root, dir), { recursive: true });
      const path = join(root, dir, name);
      writeFileSync(path, "");
      chmodSync(path, 0o755);
      return path;
    };
    expect(findBrowser({})).toBeUndefined();
    expect(findBrowser({ PLAYWRIGHT_BROWSERS_PATH: root })).toBeUndefined();
    const old = put("chromium_headless_shell-999/chrome-linux", "headless_shell");
    const newer = put("chromium_headless_shell-1200/chrome-headless-shell-linux64", "chrome-headless-shell");
    put("chromium-1300/chrome-linux", "chrome");
    expect(findBrowser({ PLAYWRIGHT_BROWSERS_PATH: root })).toBe(newer);
    expect(findBrowser({ PLAYWRIGHT_BROWSERS_PATH: root, AFTERMATH_BROWSER_PATH: old })).toBe(old);
    expect(findBrowser({ PLAYWRIGHT_BROWSERS_PATH: root, AFTERMATH_BROWSER_PATH: "/nope" })).toBeUndefined();
  });
});

test("Chromium is started behind the proxy, with its own sandbox", () => {
  const args = chromiumArgs(1234, "/tmp/p", "linux");
  expect(args).toContain("--proxy-server=http://127.0.0.1:1234");
  expect(args).toContain("--proxy-bypass-list=<-loopback>");
  expect(args.some((a) => /no-sandbox|disable-setuid-sandbox|remote-debugging-port|allow-file/.test(a))).toBe(false);
});
