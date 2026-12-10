import { beforeEach, expect, test, vi } from "vite-plus/test";

// The tab store's registry and the column layout draw UI; only the stores are under test here.
vi.mock("../side-kinds", () => ({ kindOf: () => ({ enabled: () => true }) }));
let rightOpen = false;
const toggleRight = vi.fn(() => {
  rightOpen = !rightOpen;
});
vi.mock("../side-layout-store", () => ({ getSideLayout: () => ({ rightOpen }), toggleRight }));
vi.mock("@/diagnostics-gate", () => ({ DIAGNOSTICS_ENABLED: false }));
vi.mock("@/data/store", () => ({ getThreadMeta: () => undefined }));
vi.mock("@/data/use-thread", () => ({ onThreadFold: () => () => undefined }));

/** The RPCs the stores make, by name: each answers from `replies`, and is recorded. */
const calls: { name: string; payload: unknown }[] = [];
const LIST = {
  ios: [
    { udid: "AAAA-1111", name: "iPhone 17 Pro", runtime: "iOS 26.1", state: "booted" },
    { udid: "BBBB-2222", name: "iPhone 16e", runtime: "iOS 18.6", state: "shutdown" },
  ],
  android: [{ avd: "Pixel_9", name: "Pixel 9", api: 35, state: "stopped", keyboard: true }],
};
const OPENED = { deviceSessionId: "s1", screen: { width: 402, height: 874, scale: 3 }, stream: "/device?cap=x", buttons: [] };
vi.mock("@/data/connection", () => ({
  call: async (f: (c: unknown) => unknown) => {
    let name = "";
    const client = new Proxy({}, { get: (_t, k) => (payload: unknown) => ((name = String(k)), payload) });
    const payload = f(client);
    calls.push({ name, payload });
    return name === "ListDevices" ? { ok: true, value: LIST } : name === "OpenDevice" ? { ok: true, value: OPENED } : { ok: true, value: {} };
  },
}));

const tabs = await import("../side-tabs-store");
const { deviceOf } = await import("./device-store");
const { FOLLOWED_MAX, followDeviceTool, rememberOnce } = await import("./device-auto-open");

const settle = () => new Promise((r) => setTimeout(r, 0));
const deviceTabs = (key: string) => tabs.sideTabsOf(key).filter((t) => t.kind === "device");

beforeEach(() => {
  calls.length = 0;
  rightOpen = false;
  toggleRight.mockClear();
});

test("device_open: the chat gets a Device tab showing that device, in front, the column opened", async () => {
  const chat = "thread-open";
  tabs.openBackgroundTab(chat, "tasks");
  await followDeviceTool(chat, "AAAA-1111", true);
  await settle();
  const [tab] = deviceTabs(chat);
  expect(tab, "a Device tab was added").toBeDefined();
  const state = deviceOf(tab!.id);
  expect(state.phase).toBe("live");
  if (state.phase !== "live") return;
  expect(state.device).toEqual({ platform: "ios", id: "AAAA-1111", name: "iPhone 17 Pro" });
  expect(state.chatKey).toBe(chat);
  expect(calls.find((c) => c.name === "OpenDevice")?.payload).toEqual({ platform: "ios", id: "AAAA-1111", chatKey: chat });
  expect(tabs.activeTabId(chat), "brought to the front").toBe(tab!.id);
  expect(toggleRight).toHaveBeenCalledTimes(1);

  // Opened again: the same tab, no second open.
  calls.length = 0;
  await followDeviceTool(chat, "iPhone 17 Pro", true);
  await settle();
  expect(deviceTabs(chat)).toHaveLength(1);
  expect(calls.map((c) => c.name)).toEqual(["ListDevices"]);
});

test("device_boot: the tab is added in the background; a picker tab is reused", async () => {
  const chat = "thread-boot";
  tabs.openBackgroundTab(chat, "tasks");
  tabs.openBackgroundTab(chat, "device");
  const picker = deviceTabs(chat)[0]!.id;
  const active = tabs.activeTabId(chat);
  await followDeviceTool(chat, "Pixel_9", false);
  await settle();
  expect(deviceTabs(chat).map((t) => t.id), "the picker tab is the one used").toEqual([picker]);
  const state = deviceOf(picker);
  expect(state.phase === "live" ? state.device.id : state.phase).toBe("Pixel_9");
  expect(tabs.activeTabId(chat), "not brought to the front").toBe(active);
  expect(toggleRight).not.toHaveBeenCalled();
});

test("a tab live on another device is never replaced: a new tab shows the new one", async () => {
  const chat = "thread-two";
  await followDeviceTool(chat, "AAAA-1111", true);
  await settle();
  await followDeviceTool(chat, "BBBB-2222", true);
  await settle();
  const shown = deviceTabs(chat).map((t) => {
    const s = deviceOf(t.id);
    return s.phase === "live" ? s.device.id : s.phase;
  });
  expect(shown).toEqual(["AAAA-1111", "BBBB-2222"]);
});

test("a device the panel does not list opens nothing", async () => {
  const chat = "thread-unlisted";
  await followDeviceTool(chat, "iPhone 15 Pro", true);
  await settle();
  expect(deviceTabs(chat)).toEqual([]);
  expect(calls.map((c) => c.name)).toEqual(["ListDevices"]);
});

test("the followed tool calls stay bounded: the oldest are forgotten, a replay of a recent one is still caught", () => {
  const seen = new Set<string>();
  expect(rememberOnce(seen, "t:a", 3)).toBe(true);
  expect(rememberOnce(seen, "t:a", 3), "a replay").toBe(false);
  for (const k of ["t:b", "t:c", "t:d"]) rememberOnce(seen, k, 3);
  expect([...seen]).toEqual(["t:b", "t:c", "t:d"]);
  expect(rememberOnce(seen, "t:d", 3)).toBe(false);
  for (let i = 0; i < FOLLOWED_MAX * 4; i += 1) rememberOnce(seen, `t:${i}`);
  expect(seen.size).toBe(FOLLOWED_MAX);
});
