import { createServer as createHttp, type Server as HttpServer } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { makePortForwards, pageUse, type PortForwards, serveTunnel } from "./port-tunnel.js";

const open: (() => unknown)[] = [];
afterEach(async () => {
  for (const end of open.splice(0).reverse()) await end();
});

const portOf = (s: Server | HttpServer): number => (s.address() as { port: number }).port;
const listening = async <S extends Server | HttpServer>(s: S): Promise<S> => {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  open.push(() => s.close());
  return s;
};

/** Both ends of the paired link, over a plain socket. */
const machines = async (idleMs?: number) => {
  let tunnels = 0;
  let released = 0;
  let used = 0;
  let now = 1_000;
  let there = true;
  const asked: string[] = [];
  const raws = new Set<Socket>();
  const host = await listening(
    createServer((raw) => {
      raws.add(raw);
      serveTunnel(
        raw,
        async (threadId, port) => {
          asked.push(threadId);
          return new Promise<Duplex>((resolve, reject) => {
            const s = connect({ host: "127.0.0.1", port, allowHalfOpen: true });
            s.once("connect", () => resolve(s));
            s.once("error", reject);
          });
        },
        pageUse(() => void used++, () => now),
      );
    }),
  );
  const forwards: PortForwards = makePortForwards(idleMs);
  open.push(() => {
    forwards.close();
    for (const r of raws) r.destroy();
  });
  const connectThere = async () =>
    there
      ? {
          tunnel: async () => {
            tunnels++;
            const s = connect(portOf(host), "127.0.0.1");
            await new Promise((r) => s.once("connect", r));
            return s as Duplex;
          },
          release: () => void released++,
        }
      : null;
  return {
    forward: (port: number, threadId = "t") => forwards.open({ hostId: "h", threadId, port, shownBy: `own-${threadId}`, connect: connectThere }),
    drop: (threadId: string) => forwards.dropThread(`own-${threadId}`),
    later: (ms: number) => void (now += ms),
    asked,
    cut: () => raws.forEach((r) => r.destroy()),
    set there(v: boolean) {
      there = v;
    },
    get tunnels() {
      return tunnels;
    },
    get released() {
      return released;
    },
    get used() {
      return used;
    },
  };
};

const get = (port: number, path = "/", more = ""): Promise<string> =>
  new Promise((resolve, reject) => {
    const s = connect(port, "127.0.0.1");
    let out = "";
    s.on("data", (d) => (out += d.toString("latin1")));
    s.once("error", reject);
    s.once("close", () => resolve(out));
    s.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n${more}Connection: close\r\n\r\n`);
  });

describe("port tunnel", () => {
  it("shows the other machine's server here, many connections over one tunnel", async () => {
    const big = "x".repeat(3_000_000);
    const app = await listening(createHttp((req, res) => res.end(req.url === "/big" ? big : `page ${req.url}`)));
    const m = await machines();
    const here = await m.forward(portOf(app));
    // The number is taken here (the server is on this machine too): another one.
    expect(here).not.toBe(portOf(app));
    expect(await m.forward(portOf(app))).toBe(here);
    const all = await Promise.all(Array.from({ length: 12 }, (_, i) => get(here, `/${i}`)));
    all.forEach((a, i) => expect(a).toContain(`page /${i}`));
    expect((await get(here, "/big")).length).toBeGreaterThan(big.length);
    expect(m.tunnels).toBe(1);
    expect(new Set(m.asked)).toEqual(new Set(["t"]));
  });

  it("counts a page as looked at from its opening, not what one left open asks by itself", async () => {
    const app = await listening(createHttp((_req, res) => res.end("ok")));
    const m = await machines();
    const here = await m.forward(portOf(app));
    await get(here, "/poll");
    expect(m.used).toBe(0);
    await get(here, "/", "Sec-Fetch-Mode: navigate\r\n");
    expect(m.used).toBe(1);
    await get(here, "/poll");
    expect(m.used).toBe(2);
    m.later(31 * 60_000);
    await get(here, "/poll");
    expect(m.used).toBe(2);
  });

  it("never stands before a server of this machine's, on either loopback address, and goes with its thread", async () => {
    const own = createServer();
    await new Promise<void>((r) => own.listen(0, "::1", r));
    open.push(() => own.close());
    const m = await machines();
    const here = await m.forward(portOf(own));
    expect(here).not.toBe(portOf(own));
    const reach = (host: string) =>
      new Promise<boolean>((r) => {
        const s = connect({ host, port: here });
        s.once("connect", () => (s.destroy(), r(true)));
        s.once("error", () => r(false));
      });
    expect([await reach("127.0.0.1"), await reach("::1")]).toEqual([true, true]);
    m.drop("t");
    await expect.poll(async () => [await reach("127.0.0.1"), await reach("::1")]).toEqual([false, false]);
  });

  it("keeps the same number when it is free here", async () => {
    const probe = await listening(createServer());
    const free = portOf(probe);
    await new Promise((r) => probe.close(r));
    const m = await machines();
    expect(await m.forward(free)).toBe(free);
    // Nothing listens there: the browser's connection just ends.
    expect(await get(free).catch(() => "")).toBe("");
  });

  it("carries both ways for as long as it is open, and a half-closed side", async () => {
    const echo = await listening(createServer({ allowHalfOpen: true }, (s) => {
      s.on("data", (d) => s.write(`<${d.toString()}>`));
      s.on("end", () => s.end("bye"));
    }));
    const m = await machines();
    const s = connect({ port: await m.forward(portOf(echo)), host: "127.0.0.1", allowHalfOpen: true });
    let got = "";
    s.on("data", (d) => (got += d.toString()));
    s.write("one");
    await expect.poll(() => got).toBe("<one>");
    s.write("two");
    await expect.poll(() => got).toBe("<one><two>");
    s.end();
    await expect.poll(() => got).toBe("<one><two>bye");
  });

  it("lets an unused tunnel go, and makes another when it is needed", async () => {
    const app = await listening(createHttp((_req, res) => res.end("ok")));
    const m = await machines(50);
    const here = await m.forward(portOf(app));
    await get(here);
    await expect.poll(() => m.released).toBe(1);
    expect(await get(here)).toContain("ok");
    expect(m.tunnels).toBe(2);
  });

  it("ends the connection while the machine is away, and works again when it is back", async () => {
    const app = await listening(createHttp((_req, res) => res.end("ok")));
    const m = await machines();
    const here = await m.forward(portOf(app));
    expect(await get(here)).toContain("ok");
    m.there = false;
    m.cut();
    await expect.poll(() => m.released).toBe(1);
    expect(await get(here).catch(() => "")).toBe("");
    m.there = true;
    expect(await get(here)).toContain("ok");
  });
});
