import { beforeEach, expect, test, vi } from "vite-plus/test";

// Card AFT-548: an agent's side-panel tool (browser_open on 2026-12-16) put its page in a Browser
// tab nobody could see. The shared reveal opens the column on the tool's tab and item.

vi.mock("./side-kinds", () => ({ kindOf: () => ({ enabled: () => true }) }));
let rightOpen = false;
const toggleRight = vi.fn(() => {
  rightOpen = !rightOpen;
});
vi.mock("./side-layout-store", () => ({ getSideLayout: () => ({ rightOpen }), toggleRight }));
let activeChat: string | null = null;
vi.mock("@/dock/dock-store", () => ({ getActiveChat: () => (activeChat === null ? null : { key: activeChat }) }));
vi.mock("@/diagnostics-gate", () => ({ DIAGNOSTICS_ENABLED: false }));
vi.mock("@/data/store", () => ({ getThreadMeta: () => undefined }));
vi.mock("@/data/use-thread", () => ({ onThreadFold: () => () => undefined }));

const tabs = await import("./side-tabs-store");
const { FOLLOWED_MAX, revealHintOf, rememberOnce, revealSideTool } = await import("./side-reveal");

const BROWSER_OPEN = "mcp__aftermath-browser__browser_open";
const BROWSER_SNAPSHOT = "mcp__aftermath-browser__browser_snapshot";
const LAUNCH = "mcp__aftermath-device__device_launch_app";
const NONE = new Map();

/** A chat whose agent opened a page: a Browser tab added in the background (as the main's tab-opened does). */
const chatWithAgentPage = (chat: string, other: "terminal" | "device" | null = "terminal"): string => {
  if (other !== null) tabs.openBackgroundTab(chat, other);
  return tabs.appendBackgroundTab(chat, "browser");
};

beforeEach(() => {
  rightOpen = false;
  activeChat = null;
  toggleRight.mockClear();
});

test("browser_open with the side panel closed: the column opens on the Browser tab with the new page", async () => {
  const chat = "t-closed";
  activeChat = chat;
  const page = chatWithAgentPage(chat);
  expect(await revealSideTool(chat, BROWSER_OPEN, { url: "https://appstoreconnect.apple.com" }, NONE)).toBe("reveal");
  expect(rightOpen, "the column opened").toBe(true);
  expect(tabs.activeTabId(chat)).toBe(page);
});

test("browser_open with the panel open on another tab (Terminal, Device): it switches to Browser", async () => {
  for (const other of ["terminal", "device"] as const) {
    const chat = `t-open-${other}`;
    activeChat = chat;
    rightOpen = true;
    const page = chatWithAgentPage(chat, other);
    tabs.activateTab(chat, tabs.sideTabsOf(chat)[0]!.id);
    expect(await revealSideTool(chat, BROWSER_OPEN, { url: "https://example.com" }, NONE)).toBe("reveal");
    expect(tabs.activeTabId(chat)).toBe(page);
    expect(rightOpen, "still open, never toggled shut").toBe(true);
    expect(toggleRight).not.toHaveBeenCalled();
  }
});

test("show: false leaves the panel alone; background reads do by default", async () => {
  const chat = "t-quiet";
  activeChat = chat;
  chatWithAgentPage(chat);
  const before = tabs.activeTabId(chat);
  expect(await revealSideTool(chat, BROWSER_OPEN, { url: "https://example.com", show: "false" }, NONE)).toBe("none");
  expect(await revealSideTool(chat, BROWSER_OPEN, { url: "https://example.com", show: false }, NONE)).toBe("none");
  expect(await revealSideTool(chat, BROWSER_SNAPSHOT, {}, NONE)).toBe("none");
  expect(tabs.activeTabId(chat)).toBe(before);
  expect(toggleRight).not.toHaveBeenCalled();
  // A read the agent asks to show does.
  expect(await revealSideTool(chat, BROWSER_SNAPSHOT, { show: true }, NONE)).toBe("reveal");
});

test("the owner is in another chat: only a hint, nothing takes their focus", async () => {
  const chat = "t-background";
  activeChat = "t-owner-typing";
  const page = chatWithAgentPage(chat);
  expect(await revealSideTool(chat, BROWSER_OPEN, { url: "https://example.com" }, NONE)).toBe("hint");
  expect(toggleRight).not.toHaveBeenCalled();
  expect(revealHintOf(chat)).toBe("browser");
  expect(revealHintOf("t-owner-typing")).toBeNull();
  // The page is the one the chat's panel shows when the owner goes there.
  expect(tabs.activeTabId(chat)).toBe(page);
  // Revealed later in that chat: the hint is gone.
  activeChat = chat;
  expect(await revealSideTool(chat, BROWSER_OPEN, { url: "https://example.com" }, NONE)).toBe("reveal");
  expect(revealHintOf(chat)).toBeNull();
});

test("every kind goes through the same path: a kind's own target picks the item", async () => {
  const chat = "t-device";
  activeChat = chat;
  tabs.openBackgroundTab(chat, "terminal");
  const device = tabs.appendBackgroundTab(chat, "device");
  const target = vi.fn(() => device);
  expect(await revealSideTool(chat, LAUNCH, { app: "com.x" }, new Map([["device", target]]))).toBe("reveal");
  expect(target).toHaveBeenCalledWith(chat, { name: LAUNCH, input: { app: "com.x" }, show: true });
  expect(tabs.activeTabId(chat)).toBe(device);
  expect(await revealSideTool(chat, "mcp__aftermath-board__board_list_cards", {}, NONE), "not a side-panel tool").toBeNull();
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
