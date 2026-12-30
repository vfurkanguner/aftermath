import { createServer as createHttp, type Server as HttpServer } from "node:http";
import { connect, createServer, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { makeTunnels, serveTunnel } from "./port-tunnel.js";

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
        () => void used++,
      );
    }),
  );
  const over = makeTunnels(idleMs);
  open.push(() => {
    over.close();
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
    dial: (port: number, threadId = "t") => over.dial({ hostId: "h", threadId, port, connect: connectThere }),
    seen: () => over.seen("h", connectThere),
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

const get = async (at: Promise<Duplex>, path = "/"): Promise<string> => {
  const s = await at;
  let out = "";
  s.on("data", (d: Buffer) => (out += d.toString("latin1")));
  s.once("end", () => s.end());
  s.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
  await new Promise((resolve, reject) => s.once("close", resolve).once("error", reject));
  return out;
};

describe("port tunnel", () => {
  it("reaches the other machine's server, many connections over one tunnel", async () => {
    const big = "x".repeat(3_000_000);
    const app = await listening(createHttp((req, res) => res.end(req.url === "/big" ? big : `page ${req.url}`)));
    const m = await machines();
    const all = await Promise.all(Array.from({ length: 12 }, (_, i) => get(m.dial(portOf(app)), `/${i}`)));
    all.forEach((a, i) => expect(a).toContain(`page /${i}`));
    expect((await get(m.dial(portOf(app)), "/big")).length).toBeGreaterThan(big.length);
    expect(m.tunnels).toBe(1);
    expect(new Set(m.asked)).toEqual(new Set(["t"]));
  });

  it("counts the machine as used only when a person is said to look, also once the page has loaded", async () => {
    const app = await listening(createHttp((_req, res) => res.end("ok")));
    const m = await machines(50);
    await get(m.dial(portOf(app)));
    expect(m.used).toBe(0);
    m.seen();
    await expect.poll(() => m.used).toBe(1);
    // Let go again after that, and made again for the next look.
    await expect.poll(() => m.released).toBe(1);
    m.seen();
    await expect.poll(() => m.used).toBe(2);
    await expect.poll(() => m.released).toBe(2);
    // One that sleeps is left alone.
    m.there = false;
    m.seen();
    await new Promise((r) => setTimeout(r, 50));
    expect(m.used).toBe(2);
  });

  it("fails where nothing listens", async () => {
    const probe = await listening(createServer());
    const free = portOf(probe);
    await new Promise((r) => probe.close(r));
    const m = await machines();
    await expect(m.dial(free)).rejects.toThrow("refused");
  });

  it("carries both ways for as long as it is open, and a half-closed side", async () => {
    const echo = await listening(createServer({ allowHalfOpen: true }, (s) => {
      s.on("data", (d) => s.write(`<${d.toString()}>`));
      s.on("end", () => s.end("bye"));
    }));
    const m = await machines();
    const s = await m.dial(portOf(echo));
    let got = "";
    s.on("data", (d: Buffer) => (got += d.toString()));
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
    await get(m.dial(portOf(app)));
    await expect.poll(() => m.released).toBe(1);
    expect(await get(m.dial(portOf(app)))).toContain("ok");
    expect(m.tunnels).toBe(2);
  });

  it("fails while the machine is away, and works again when it is back", async () => {
    const app = await listening(createHttp((_req, res) => res.end("ok")));
    const m = await machines();
    expect(await get(m.dial(portOf(app)))).toContain("ok");
    m.there = false;
    m.cut();
    await expect.poll(() => m.released).toBe(1);
    await expect(m.dial(portOf(app))).rejects.toMatchObject({ code: "EHOSTUNREACH" });
    m.there = true;
    expect(await get(m.dial(portOf(app)))).toContain("ok");
  });
});
