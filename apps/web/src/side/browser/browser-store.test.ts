import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";

// The tab store's registry and the column layout draw UI; only the stores are under test here.
vi.mock("../side-kinds", () => ({ kindOf: () => ({ enabled: () => true }) }));
vi.mock("../side-layout-store", () => ({ getSideLayout: () => ({ rightOpen: true }), toggleRight: () => undefined }));
vi.mock("../side-keys", () => ({ refocusColumn: () => undefined }));
const settings = { browser: { claudeUsesBrowser: true, agentAllowlist: [], tabCap: 8 } };
vi.mock("@/data/accounts", () => ({ appSettingsNow: () => settings, useAppSettings: () => settings }));
/** The workspace's listeners (`onWorkspace`), fired by `workspaceOf`. */
const workspaceListeners: ((w: { projects: { threads: { id: string }[] }[] }) => void)[] = [];
const there = { opens: true };
vi.mock("./there-page", () => ({ worksThere: (id: string) => id === "away", opensHere: () => there.opens, isPageThere: () => false }));
vi.mock("@/data/store", () => ({
  getThreadMeta: (id: string) => ({ id, projectId: "p1" }),
  useThreadMeta: () => undefined,
  onWorkspace: (l: (w: { projects: { threads: { id: string }[] }[] }) => void) => {
    workspaceListeners.push(l);
    return () => void workspaceListeners.splice(workspaceListeners.indexOf(l), 1);
  },
}));
const workspaceOf = (...threadIds: string[]): void => {
  for (const l of [...workspaceListeners]) l({ projects: [{ threads: threadIds.map((id) => ({ id })) }] });
};

/*
 * The browser tabs' renderer store (several tabs per chat, 2026-12-10): every Browser side tab is
 * its own browser in the main (registered by id), the main's opens/selections/closes reach the
 * tab strip, a draft's tabs move with it, and the open tabs persist across launches.
 */

const STORE = "aftermath.side.panelBrowserTabs";
/** Where builds before the shared strip kept every chat's own tabs. */
const PER_CHAT_STORE = "aftermath.side.browserTabs";

const makeBridge = () => {
  const listeners: ((e: BrowserEvent) => void)[] = [];
  const bridge = {
    show: vi.fn(),
    hide: vi.fn(),
    navigate: vi.fn(async () => true),
    action: vi.fn(),
    close: vi.fn(),
    rekey: vi.fn(),
    revealDownload: vi.fn(),
    state: vi.fn(async () => null),
    tabs: vi.fn(),
    pick: vi.fn(),
    keepPicks: vi.fn(),
    region: vi.fn(() => Promise.resolve(null)),
    pill: vi.fn(),
    onEvent: (l: (e: BrowserEvent) => void) => {
      listeners.push(l);
      return () => undefined;
    },
  } satisfies BrowserBridge;
  const fire = (e: BrowserEvent): void => {
    for (const l of listeners) l(e);
  };
  return { bridge, fire };
};

const memoryStorage = () => {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    data,
  };
};

const state = (chatKey: string, tabId: string, url: string, title: string): BrowserState => ({
  chatKey,
  tabId,
  url,
  title,
  loading: false,
  canGoBack: false,
  canGoForward: false,
  error: null,
  favicon: null,
  discarded: false,
  picking: false,
  agent: null,
});

let storage = memoryStorage();

/** The window's own listeners (`pagehide`, `beforeunload`). */
let windowListeners = new Map<string, () => void>();

const boot = async (b: ReturnType<typeof makeBridge>) => {
  vi.stubGlobal("window", {
    aftermathShell: { browser: b.bridge },
    localStorage: storage,
    addEventListener: (type: string, l: () => void) => void windowListeners.set(type, l),
    removeEventListener: (type: string) => void windowListeners.delete(type),
  });
  const tabs = await import("../side-tabs-store");
  const store = await import("./browser-store");
  const stop = store.installBrowserEvents();
  return { tabs, store, stop };
};

/**
 * The stores' first import transforms their whole module graph (seconds on a cold run, as in the
 * merge queue): done once here, under its own timeout, so the first test is not charged for it.
 * `vi.resetModules()` re-evaluates the modules per test but keeps the transforms.
 */
const WARM_UP_TIMEOUT_MS = 60_000;
beforeAll(async () => {
  vi.stubGlobal("window", {
    aftermathShell: { browser: makeBridge().bridge },
    localStorage: memoryStorage(),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  });
  await import("../side-tabs-store");
  await import("./browser-store");
  vi.unstubAllGlobals();
}, WARM_UP_TIMEOUT_MS);

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  storage = memoryStorage();
  windowListeners = new Map();
  workspaceListeners.splice(0);
  settings.browser.tabCap = 8;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("each Browser side tab is registered with the main as its own browser", async () => {
  const b = makeBridge();
  const { tabs, stop } = await boot(b);
  const one = tabs.appendBackgroundTab("t1", "browser");
  const two = tabs.openTabOfKind("t1", "browser");
  expect(b.bridge.tabs).toHaveBeenLastCalledWith("t1", [{ id: one }, { id: two }], two, 8);
  tabs.closeTab("t1", two);
  expect(b.bridge.close).toHaveBeenCalledWith("t1", two);
  stop();
});

test("a tab the main opens joins the strip; foreground ones become active, agent ones do not", async () => {
  const b = makeBridge();
  const { tabs, stop } = await boot(b);
  tabs.openTabOfKind("t1", "terminal");
  b.fire({ type: "tab-opened", chatKey: "t1", tabId: "st-agent", activate: false });
  expect(tabs.sideTabsOf("t1").map((t) => [t.id, t.kind])).toEqual([
    [expect.any(String), "terminal"],
    ["st-agent", "browser"],
  ]);
  expect(tabs.activeTabId("t1")).not.toBe("st-agent");
  // The same id again is not a second tab.
  b.fire({ type: "tab-opened", chatKey: "t1", tabId: "st-agent", activate: false });
  expect(tabs.sideTabsOf("t1")).toHaveLength(2);
  b.fire({ type: "tab-opened", chatKey: "t1", tabId: "st-popup", activate: true });
  expect(tabs.activeTabId("t1")).toBe("st-popup");
  // The agent closes one: it leaves the strip.
  b.fire({ type: "tab-closed", chatKey: "t1", tabId: "st-agent" });
  expect(tabs.sideTabsOf("t1").some((t) => t.id === "st-agent")).toBe(false);
  stop();
});

test("the agent's selection is followed only while the owner looks at the browser", async () => {
  const b = makeBridge();
  const { tabs, stop } = await boot(b);
  const a = tabs.openTabOfKind("t1", "browser");
  const c = tabs.appendBackgroundTab("t1", "browser");
  b.fire({ type: "selected", chatKey: "t1", tabId: c });
  expect(tabs.activeTabId("t1")).toBe(c);
  const term = tabs.openTabOfKind("t1", "terminal");
  b.fire({ type: "selected", chatKey: "t1", tabId: a });
  expect(tabs.activeTabId("t1")).toBe(term);
  stop();
});

test("⌘W in a page closes its tab; ⌘T opens another browser tab, up to the cap", async () => {
  const b = makeBridge();
  vi.stubGlobal("requestAnimationFrame", () => 0);
  const { tabs, store, stop } = await boot(b);
  settings.browser.tabCap = 2;
  const a = tabs.openTabOfKind("t1", "browser");
  b.fire({ type: "shortcut", chatKey: "t1", tabId: a, id: "new-tab" });
  expect(tabs.sideTabsOf("t1").filter((t) => t.kind === "browser")).toHaveLength(2);
  expect(store.canOpenBrowserTab("t1")).toBe(false);
  b.fire({ type: "shortcut", chatKey: "t1", tabId: a, id: "new-tab" });
  expect(tabs.sideTabsOf("t1")).toHaveLength(2);
  b.fire({ type: "shortcut", chatKey: "t1", tabId: a, id: "close-tab" });
  expect(tabs.sideTabsOf("t1").some((t) => t.id === a)).toBe(false);
  expect(b.bridge.close).toHaveBeenCalledWith("t1", a);
  stop();
});

test("a draft's browser tabs move to its thread when the tab set is rekeyed", async () => {
  const b = makeBridge();
  const { tabs, stop } = await boot(b);
  b.fire({ type: "tab-opened", chatKey: "draft:p1", tabId: "st-1", activate: false });
  tabs.rekeySideTabs("draft:p1", "t1");
  expect(b.bridge.rekey).toHaveBeenCalledWith("draft:p1", "t1");
  expect(tabs.tabOfKind("t1", "browser")).toBe("st-1");

  // A set without a Browser tab moves without touching any view.
  tabs.openBackgroundTab("draft:p2", "tasks");
  tabs.rekeySideTabs("draft:p2", "t2");
  expect(b.bridge.rekey).toHaveBeenCalledTimes(1);

  // Closing the moved tab ends the thread's view (not the draft's).
  tabs.closeTab("t1", "st-1");
  expect(b.bridge.close).toHaveBeenCalledWith("t1", "st-1");
  stop();
});

test("a thread's open browser tabs (URLs, selection) persist and come back unloaded", async () => {
  const first = makeBridge();
  const run1 = await boot(first);
  const a = run1.tabs.openTabOfKind("t1", "browser");
  const c = run1.tabs.openTabOfKind("t1", "browser");
  run1.tabs.openTabOfKind("draft:p9", "browser");
  first.fire({ type: "state", state: state("t1", a, "http://127.0.0.1:1/a", "A") });
  first.fire({ type: "state", state: state("t1", c, "http://127.0.0.1:1/c", "C") });
  first.fire({ type: "selected", chatKey: "t1", tabId: a });
  vi.advanceTimersByTime(1000);
  run1.stop();
  const saved = JSON.parse(storage.data.get(STORE) ?? "{}") as Record<string, unknown>;
  expect(Object.keys(saved)).toEqual(["t1"]);

  vi.resetModules();
  const second = makeBridge();
  const run2 = await boot(second);
  expect(run2.tabs.sideTabsOf("t1").map((t) => t.id)).toEqual([a, c]);
  expect(run2.tabs.activeTabId("t1")).toBe(a);
  expect(run2.store.browserStateOf("t1", c)).toMatchObject({ url: "http://127.0.0.1:1/c", title: "C", discarded: true });
  // The main learns each tab with its last page, to load when it is shown.
  expect(second.bridge.tabs).toHaveBeenLastCalledWith(
    "t1",
    [
      { id: a, url: "http://127.0.0.1:1/a", title: "A" },
      { id: c, url: "http://127.0.0.1:1/c", title: "C" },
    ],
    a,
    8,
  );
  // A tab the chat drops is dropped from the store too.
  run2.tabs.dropSideTabs("t1");
  vi.advanceTimersByTime(1000);
  expect(JSON.parse(storage.data.get(STORE) ?? "{}")).toEqual({});
  run2.stop();
});

test("the strip's title is the page's, else its host, else Browser", async () => {
  const { store } = await boot(makeBridge());
  expect(store.browserTabTitle(undefined, "Browser")).toBe("Browser");
  expect(store.browserTabTitle(state("t", "x", "http://127.0.0.1:5173/p", ""), "Browser")).toBe("127.0.0.1:5173");
  expect(store.browserTabTitle(state("t", "x", "http://a.test/", " Docs "), "Browser")).toBe("Docs");
});

test("quitting saves at once what is waiting for the debounced save", async () => {
  const b = makeBridge();
  const { tabs } = await boot(b);
  const a = tabs.openTabOfKind("t1", "browser");
  b.fire({ type: "state", state: state("t1", a, "http://127.0.0.1:1/a", "A") });
  expect(storage.data.get(STORE)).toBeUndefined();
  windowListeners.get("pagehide")?.();
  expect(Object.keys(JSON.parse(storage.data.get(STORE) ?? "{}"))).toEqual(["t1"]);
});

test("a deleted thread's browser tabs are dropped, restored or not; a brand-new thread's are kept", async () => {
  storage.data.set(
    STORE,
    JSON.stringify({ gone: { tabs: [{ id: "st-g", url: "http://a.test/", title: "" }], selected: null }, kept: { tabs: [{ id: "st-k", url: "", title: "" }], selected: null } }),
  );
  const b = makeBridge();
  const { tabs, stop } = await boot(b);
  expect(tabs.sideTabsOf("gone")).toHaveLength(1);
  workspaceOf("kept", "later");
  expect(tabs.sideTabsOf("gone")).toHaveLength(0);
  expect(b.bridge.close).toHaveBeenCalledWith("gone", "st-g");
  expect(tabs.sideTabsOf("kept")).toHaveLength(1);
  // A draft just became thread "new": the workspace has not listed it yet.
  tabs.openTabOfKind("new", "browser");
  tabs.openTabOfKind("later", "browser");
  workspaceOf("kept", "later");
  expect(tabs.sideTabsOf("new")).toHaveLength(1);
  // "later" is deleted.
  workspaceOf("kept", "new");
  expect(tabs.sideTabsOf("later")).toHaveLength(0);
  expect(tabs.sideTabsOf("new")).toHaveLength(1);
  stop();
});

test("past the saved-chats cap, the threads changed longest ago are the ones dropped", async () => {
  const keys = Array.from({ length: 41 }, (_, i) => `c${i}`);
  const saved = Object.fromEntries(keys.map((k) => [k, { tabs: [{ id: `st-${k}`, url: "", title: "" }], selected: null }]));
  storage.data.set(STORE, JSON.stringify(saved));
  const b = makeBridge();
  const { stop } = await boot(b);
  // c0 is the oldest saved, but the owner uses it now.
  b.fire({ type: "state", state: state("c0", "st-c0", "http://a.test/", "") });
  vi.advanceTimersByTime(1000);
  const out = Object.keys(JSON.parse(storage.data.get(STORE) ?? "{}"));
  expect(out).toHaveLength(40);
  expect(out).toContain("c0");
  expect(out).not.toContain("c1");
  expect(out.at(-1)).toBe("c0");
  stop();
});

test("tabs an earlier build kept per chat: only the latest chat's come into the shared strip", async () => {
  const chat = (id: string) => ({ tabs: [{ id, url: "http://a.test/", title: "" }], selected: id });
  storage.data.set(PER_CHAT_STORE, JSON.stringify({ old: chat("st-old"), last: chat("st-last") }));
  const first = await boot(makeBridge());
  expect(first.tabs.panelTabs().tabs.map((t) => t.id)).toEqual(["st-last"]);
  expect(first.tabs.panelTabs().activeId).toBe("st-last");
  first.stop();
});

test("a page's download shows on its tab (saved, then done) until dismissed or the tab closes", async () => {
  const b = makeBridge();
  const { tabs, store, stop } = await boot(b);
  const one = tabs.appendBackgroundTab("t1", "browser");
  const download = { id: "download-1", name: "AuthKey.p8", path: "/Users/me/Downloads/AuthKey.p8", state: "progressing" as const };
  b.fire({ type: "download", chatKey: "t1", tabId: one, download });
  expect(store.browserDownloadOf("t1", one)).toEqual(download);
  b.fire({ type: "download", chatKey: "t1", tabId: one, download: { ...download, state: "completed" } });
  expect(store.browserDownloadOf("t1", one)?.state).toBe("completed");
  store.dismissBrowserDownload("t1", one);
  expect(store.browserDownloadOf("t1", one)).toBeUndefined();
  b.fire({ type: "download", chatKey: "t1", tabId: one, download });
  tabs.closeTab("t1", one);
  expect(store.browserDownloadOf("t1", one)).toBeUndefined();
  stop();
});

test("an agent on another machine: what it opens to show loads in a tab here, its other calls touch none", async () => {
  const b = makeBridge();
  const { tabs, store, stop } = await boot(b);
  const open = (name: string, input: unknown, show = true) => store.browserRevealTarget("away", { show, name: `mcp__aftermath-browser__${name}`, input });
  expect(await open("browser_open", { url: "https://a.test/" }, false)).toBeNull();
  expect(await open("browser_navigate", { url: "https://a.test/" })).toBeNull();
  expect(b.bridge.navigate).not.toHaveBeenCalled();
  const first = await open("browser_open", { url: "https://a.test/" });
  expect(b.bridge.navigate).toHaveBeenLastCalledWith("away", first, "p1", "https://a.test/");
  expect(await open("browser_open", { url: "https://b.test/" })).toBe(first);
  const second = await open("browser_open", { url: "https://c.test/", newTab: "true" });
  expect(second).not.toBe(first);
  there.opens = false;
  expect(await open("browser_open", { url: "http://10.0.0.1/" })).toBeNull();
  expect(b.bridge.navigate).toHaveBeenCalledTimes(3);
  expect(tabs.sideTabsOf("away").filter((t) => t.kind === "browser")).toHaveLength(2);
  stop();
});
