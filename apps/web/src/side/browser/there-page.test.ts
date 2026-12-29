import { beforeEach, expect, test, vi } from "vite-plus/test";

const browser = { claudeUsesBrowser: true, agentAllowlist: [] as string[] };
vi.mock("@/data/accounts", () => ({ appSettingsNow: () => ({ browser }) }));
vi.mock("@/data/store", () => ({ getThreadMeta: (id: string) => (id === "away" ? { move: { state: "moved" } } : { id }) }));
vi.mock("@/remote/remote-config", () => ({ isRemoteWindow: () => false }));
const { isPageThere, opensHere, worksThere } = await import("./there-page");

beforeEach(() => {
  browser.claudeUsesBrowser = true;
  browser.agentAllowlist = [];
});

test("only a thread that went to another machine works there", () => {
  expect([worksThere("away"), worksThere("home"), worksThere(null)]).toEqual([true, false, false]);
});

test("a page of that machine is one on its loopback", () => {
  for (const url of ["http://127.0.0.1:8765/try-me.html?a=1#b", "http://localhost:3000", "https://localhost:3000", "http://0.0.0.0:3000/", "http://[::1]:3000/", "http://app.localhost:3000/"]) expect(isPageThere(url), url).toBe(true);
  for (const url of ["https://example.com/", "http://10.0.0.2:3000/", "http://localhost.example.com/", "file:///etc/hosts", "nonsense"]) expect(isPageThere(url), url).toBe(false);
});

test("the agent's pages open here, by this Mac's own browser settings", () => {
  expect([opensHere("http://localhost:3000/"), opensHere("https://example.com/"), opensHere("javascript:alert(1)")]).toEqual([true, true, false]);
  browser.agentAllowlist = ["example.com"];
  expect([opensHere("https://other.com/"), opensHere("https://example.com/")]).toEqual([false, true]);
  browser.claudeUsesBrowser = false;
  expect(opensHere("https://example.com/")).toBe(false);
});
