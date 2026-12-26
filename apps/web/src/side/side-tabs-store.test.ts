import { beforeEach, expect, test, vi } from "vite-plus/test";

vi.mock("./side-kinds", () => ({ kindOf: () => ({ enabled: () => true }) }));

const tabs = await import("./side-tabs-store");
const chat = (key: string) => ({ key, projectId: "p", threadId: key, worktreePending: false });
const ids = (): string[] => tabs.panelTabs().tabs.map((t) => t.id);

beforeEach(() => {
  for (const key of ["a", "b"]) tabs.dropSideTabs(key);
});

test("every chat's tabs share one strip, in the order they were opened", () => {
  const a1 = tabs.openTabOfKind("a", "terminal");
  const b1 = tabs.openTabOfKind("b", "editor");
  const a2 = tabs.appendBackgroundTab("a", "browser");
  expect(ids()).toEqual([a1, b1, a2]);
  expect(tabs.panelTabs().activeId, "a background tab takes nothing").toBe(b1);
  tabs.showPanelTab(a1);
  expect(tabs.panelTabs().activeId).toBe(a1);
  expect(tabs.activeTabId("b"), "each chat keeps its own current tab").toBe(b1);
});

test("a chat's own selection leaves the shown tab alone", () => {
  tabs.openTabOfKind("a", "browser");
  const a2 = tabs.appendBackgroundTab("a", "browser");
  const b1 = tabs.openTabOfKind("b", "terminal");
  tabs.selectChatTab("a", a2);
  expect(tabs.activeTabId("a")).toBe(a2);
  expect(tabs.panelTabs().activeId).toBe(b1);
});

test("closing the shown tab shows its left neighbour, whichever chat's it is", () => {
  const a1 = tabs.openTabOfKind("a", "terminal");
  const b1 = tabs.openTabOfKind("b", "terminal");
  const a2 = tabs.openTabOfKind("a", "editor");
  tabs.closePanelTab(a2);
  expect(tabs.panelTabs()).toMatchObject({ activeId: b1 });
  tabs.showPanelTab(a1);
  tabs.closePanelTab(a1);
  expect(tabs.panelTabs()).toMatchObject({ activeId: b1 });
  tabs.dropSideTabs("b");
  expect(tabs.panelTabs()).toEqual({ tabs: [], activeId: null });
});

test("a New tab page becomes the tab of the chat in front, in its place", () => {
  const page = tabs.openNewTab("a");
  const b1 = tabs.appendBackgroundTab("b", "terminal");
  expect(tabs.chooseKind(chat("b"), page, "editor")).toBe(true);
  expect(ids()).toEqual([page, b1]);
  expect(tabs.keyOfTab(page)).toBe("b");
  expect(tabs.sideTabsOf("a")).toEqual([]);
  expect(tabs.panelTabs().activeId).toBe(page);
});

test("a draft's tabs keep their place when it becomes a thread", () => {
  const d = tabs.openTabOfKind("draft:1", "terminal");
  const b1 = tabs.openTabOfKind("b", "terminal");
  tabs.showPanelTab(d);
  tabs.rekeySideTabs("draft:1", "a");
  expect(ids()).toEqual([d, b1]);
  expect(tabs.panelTabs().activeId).toBe(d);
  expect(tabs.keyOfTab(d)).toBe("a");
});
