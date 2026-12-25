import { artifactChangedMarker, noteMarker, type PanelCommand, panelMarker } from "@aftermath/contracts";
import { beforeEach, expect, test, vi } from "vite-plus/test";

vi.mock("./side-kinds", () => ({ kindOf: () => ({ enabled: () => true }) }));
let rightOpen = false;
vi.mock("./side-layout-store", () => ({ getSideLayout: () => ({ rightOpen }), toggleRight: () => void (rightOpen = !rightOpen) }));
let active = "mine";
vi.mock("@/dock/dock-store", () => ({ getActiveChat: () => ({ key: active }) }));
vi.mock("@/diagnostics-gate", () => ({ DIAGNOSTICS_ENABLED: false }));
vi.mock("@/data/store", () => ({ getThreadMeta: () => ({ projectId: "p" }) }));
vi.mock("@/data/use-thread", () => ({ onThreadFold: () => () => undefined }));
const artifactPublished = vi.fn(async () => undefined);
vi.mock("@/data/artifacts", () => ({ artifactPublished }));
const loadNotes = vi.fn(async () => undefined);
vi.mock("@/data/notes", () => ({ loadNotes }));
let dirty = false;
const editor = {
  closeFile: vi.fn(),
  ensureEditorTab: vi.fn(),
  openFile: vi.fn(),
  saveFile: vi.fn(async () => true),
  setCloseAsk: vi.fn(),
  editorTabSnapshot: () => ({ docs: [{ path: "a.ts", dirty }] }),
};
vi.mock("./editor/editor-store", () => editor);

const tabs = await import("./side-tabs-store");
const { followPanelEffect } = await import("./panel-effects");
const { memoryOf } = await import("./notes/note-memory");

const act = (command: PanelCommand, chat = "mine") => followPanelEffect(chat, "Tool", `${panelMarker(command)} Done.`);
const kinds = (chat = "mine") => tabs.sideTabsOf(chat).map((t) => t.kind);

beforeEach(() => {
  tabs.dropSideTabs("mine");
  tabs.dropSideTabs("theirs");
  rightOpen = false;
  active = "mine";
  dirty = false;
  vi.clearAllMocks();
});

test("open shows the tab, once per kind, and close hides the column keeping its tabs", () => {
  expect(act({ do: "open", tab: "tasks" })).toBe(true);
  expect(rightOpen).toBe(true);
  act({ do: "open", tab: "changes" });
  act({ do: "open", tab: "tasks" });
  expect(kinds()).toEqual(["tasks", "changes"]);
  expect(tabs.activeTabId("mine")).toBe(tabs.sideTabsOf("mine")[0]!.id);
  act({ do: "close" });
  expect(rightOpen).toBe(false);
  act({ do: "close" });
  expect(rightOpen, "closing a closed column does not open it").toBe(false);
  expect(kinds()).toEqual(["tasks", "changes"]);
});

test("in another chat the owner's own panel never moves", () => {
  active = "theirs";
  rightOpen = true;
  act({ do: "close" });
  expect(rightOpen).toBe(true);
  rightOpen = false;
  act({ do: "open", tab: "tasks" });
  expect(rightOpen).toBe(false);
  expect(kinds()).toEqual(["tasks"]);
  expect(kinds("theirs")).toEqual([]);
});

test("a file, a note and an artifact open in their tabs", () => {
  act({ do: "open", tab: "editor", item: "src/a.ts", line: 4 });
  expect(editor.openFile).toHaveBeenCalledWith(tabs.sideTabsOf("mine")[0]!.id, "src/a.ts", 4);
  act({ do: "open", tab: "notes", item: "n1", global: true });
  expect(memoryOf(tabs.sideTabsOf("mine")[1]!.id)).toMatchObject({ openId: "n1", scope: "global" });
  act({ do: "open", tab: "artifacts", item: "a1", version: 2 });
  expect(tabs.sideTabsOf("mine")[2]).toMatchObject({ artifactId: "a1", artifactVersion: 2 });
});

test("close-tab closes every tab of the kind, never a terminal", () => {
  tabs.openTabOfKind("mine", "browser");
  tabs.openTabOfKind("mine", "terminal");
  tabs.openTabOfKind("mine", "browser");
  act({ do: "close-tab", tab: "browser" });
  act({ do: "close-tab", tab: "terminal" });
  expect(kinds()).toEqual(["terminal"]);
});

test("a file with unsaved changes is saved when asked, and never closed without the owner", () => {
  const id = tabs.openTabOfKind("mine", "editor");
  act({ do: "save-file", item: "a.ts" });
  expect(editor.saveFile, "nothing to save").not.toHaveBeenCalled();
  dirty = true;
  act({ do: "save-file", item: "a.ts" });
  expect(editor.saveFile).toHaveBeenCalledWith(id, "a.ts");
  act({ do: "close-file", item: "a.ts" });
  expect(editor.closeFile).not.toHaveBeenCalled();
  expect(editor.setCloseAsk).toHaveBeenCalledWith(id, "a.ts");
  dirty = false;
  act({ do: "close-file", item: "a.ts" });
  expect(editor.closeFile).toHaveBeenCalledWith(id, "a.ts");
});

test("changed notes and artifacts are read again; anything else is left alone", () => {
  followPanelEffect("mine", "Tool", noteMarker({ id: "n", global: false, op: "update" }));
  expect(loadNotes).toHaveBeenLastCalledWith("p", { fresh: true });
  followPanelEffect("mine", "Tool", noteMarker({ id: "n", global: true, op: "create" }));
  expect(loadNotes).toHaveBeenLastCalledWith(null, { fresh: true });
  followPanelEffect("mine", "Tool", artifactChangedMarker("a"));
  expect(artifactPublished).toHaveBeenCalledWith("a");
  expect(followPanelEffect("mine", "Read", "hello")).toBe(false);
});
