import { EventEmitter } from "node:events";
import { expect, test, vi } from "vite-plus/test";

class FakeSession extends EventEmitter {
  proxy: { proxyRules?: string; proxyBypassRules?: string } = {};
  proxySets = 0;
  leak: string | null = null;
  setPermissionRequestHandler = (): void => undefined;
  setPermissionCheckHandler = (): void => undefined;
  setDevicePermissionHandler = (): void => undefined;
  setDisplayMediaRequestHandler = (): void => undefined;
  webRequest = { onBeforeRequest: (): void => undefined };
  setProxy = async (p: FakeSession["proxy"]): Promise<void> => {
    this.proxy = p;
    this.proxySets++;
  };
  clearAuthCache = async (): Promise<void> => undefined;
  closeAllConnections = async (): Promise<void> => undefined;
  resolveProxy = async (url: string): Promise<string> => (url === this.leak ? "DIRECT" : `PROXY ${this.proxy.proxyRules!.replace("http://", "")}`);
}
const sessions = new Map<string, FakeSession>();
const fromPartition = (name: string): FakeSession => {
  if (!sessions.has(name)) sessions.set(name, new FakeSession());
  return sessions.get(name)!;
};
vi.mock("electron", () => ({ app: { getPath: () => "/tmp" }, session: { fromPartition } }));
const { awaySession, isAwaySession, makeRouteAsker, sessionFor, wireAway } = await import("./away-session.js");
const { browserPartition, browserSession } = await import("./session.js");

const route = (over: object = {}) => ({ key: "h", port: 4000, username: "u", password: "p", ...over });

test("a thread here and a draft have the project's session; one away has its machine's own, routed", async () => {
  const asked: string[] = [];
  const ask = async (id: string) => (asked.push(id), id === "away" ? route() : null);
  expect(await sessionFor(ask, "here", "p1")).toBe(browserSession("p1"));
  expect(await sessionFor(ask, "draft:1", "p1")).toBe(browserSession("p1"));
  expect(asked).toEqual(["here"]);
  const away = (await sessionFor(ask, "away", "p1")) as unknown as FakeSession;
  expect(away).not.toBe(browserSession("p1"));
  expect(away.proxy).toMatchObject({ mode: "fixed_servers", proxyRules: "http://127.0.0.1:4000", proxyBypassRules: "<-loopback>" });
  expect([isAwaySession(away as never), isAwaySession(browserSession("p1"))]).toEqual([true, false]);
  expect(new Set([browserPartition("p1"), browserPartition("p1", "h"), browserPartition("p1", "h2"), browserPartition("p2", "h")]).size).toBe(4);
});

test("routed once, and again when the server has another way out", async () => {
  const ses = (await awaySession("p2", route())) as unknown as FakeSession;
  await awaySession("p2", route());
  expect(ses.proxySets).toBe(1);
  await awaySession("p2", route({ port: 4001 }));
  expect([ses.proxySets, ses.proxy.proxyRules]).toEqual([2, "http://127.0.0.1:4001"]);
});

test("a session that lets any address past the proxy is never handed out", async () => {
  fromPartition(browserPartition("p3", "h")).leak = "http://localhost:3000/";
  await expect(awaySession("p3", route())).rejects.toThrow("not routed");
  fromPartition(browserPartition("p3", "h")).leak = null;
  await expect(awaySession("p3", route())).resolves.toBeDefined();
});

test("the server is asked again until it answers; a refusal or silence is an error", async () => {
  vi.useFakeTimers();
  try {
    const posts: { id: string }[] = [];
    const asker = makeRouteAsker((m) => void posts.push(m as { id: string }));
    const first = asker.ask("t", "p");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(posts.length).toBe(3);
    asker.answered({ type: "browser-route", id: posts[0]!.id, ok: true, route: null });
    expect(await first).toBeNull();
    const refused = asker.ask("t", "p");
    asker.answered({ type: "browser-route", id: posts.at(-1)!.id, ok: false, route: null });
    await expect(refused).rejects.toThrow();
    const silent = expect(asker.ask("t", "p")).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(10_000);
    await silent;
  } finally {
    vi.useRealTimers();
  }
});

test("its page signs in to its own proxy only", async () => {
  const ses = await awaySession("p4", route({ port: 4004 }));
  const wc = Object.assign(new EventEmitter(), { session: ses, policy: "", setWebRTCIPHandlingPolicy(p: string) { this.policy = p; } });
  wireAway(wc as never);
  expect(wc.policy).toBe("disable_non_proxied_udp");
  const login = (auth: object, details: object = {}): unknown[] | null => {
    let got: unknown[] | null = null;
    wc.emit("login", { preventDefault: () => undefined }, details, { isProxy: true, host: "127.0.0.1", port: 4004, ...auth }, (...a: unknown[]) => (got = a));
    return got;
  };
  expect(login({})).toEqual(["u", "p"]);
  expect(login({}, { firstAuthAttempt: false })).toEqual([]);
  for (const other of [{ isProxy: false }, { host: "example.com" }, { port: 80 }]) expect(login(other)).toBeNull();
});
