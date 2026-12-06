import { expect, test, vi } from "vite-plus/test";

// The tab store's registry and the column layout draw UI; only the stores are under test here.
vi.mock("../side-kinds", () => ({ kindOf: () => ({ enabled: () => true }) }));
vi.mock("../side-layout-store", () => ({ getSideLayout: () => ({ rightOpen: true }), toggleRight: () => undefined }));

/*
 * Review finding 1: a draft's Browser tab moves to the thread when the first message creates it
 * (`rekeySideTabs`); the main's view must move with it, never be left under the draft's key.
 */

test("a draft's browser moves to its thread when the tab set is rekeyed", async () => {
  const listeners: ((e: BrowserEvent) => void)[] = [];
  const bridge = {
    show: vi.fn(),
    hide: vi.fn(),
    navigate: vi.fn(async () => true),
    action: vi.fn(),
    close: vi.fn(),
    rekey: vi.fn(),
    state: vi.fn(async () => null),
    onEvent: (l: (e: BrowserEvent) => void) => {
      listeners.push(l);
      return () => undefined;
    },
  } satisfies BrowserBridge;
  vi.stubGlobal("window", { aftermathShell: { browser: bridge } });
  const tabs = await import("../side-tabs-store");
  const { installBrowserEvents } = await import("./browser-store");
  const stop = installBrowserEvents();

  // The agent's first use in the draft gives it a Browser tab; the draft becomes thread t1.
  for (const l of listeners) l({ type: "agent-opened", chatKey: "draft:p1" });
  expect(tabs.tabOfKind("draft:p1", "browser")).not.toBeNull();
  tabs.rekeySideTabs("draft:p1", "t1");
  expect(bridge.rekey).toHaveBeenCalledWith("draft:p1", "t1");
  expect(tabs.tabOfKind("t1", "browser")).not.toBeNull();

  // A set without a Browser tab moves without touching any view.
  tabs.openBackgroundTab("draft:p2", "tasks");
  tabs.rekeySideTabs("draft:p2", "t2");
  expect(bridge.rekey).toHaveBeenCalledTimes(1);

  // Closing the moved tab ends the thread's view (not the draft's).
  tabs.closeTab("t1", tabs.tabOfKind("t1", "browser")!);
  expect(bridge.close).toHaveBeenCalledWith("t1");
  stop();
  vi.unstubAllGlobals();
});
