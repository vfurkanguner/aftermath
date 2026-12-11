import { getThreadMeta } from "@/data/store";
import { getSideLayout, toggleRight } from "../side-layout-store";
import { activateTab, allSideTabSets, appendBackgroundTab, closeTab, onBeforeTabClose, onTabClosed, sideTabsOf } from "../side-tabs-store";
import { dropEditorTab, editorTabSnapshot, ensureEditorTab, isAtHome, openFile, returnHome, setCloseAsk } from "./editor-store";

/*
 * Open from chat (2026-12-10): a `path:line` in a chat message, a review finding or a test failure
 * opens in that chat's Editor tab at that line. The chat's column gets an Editor tab if it has
 * none, the tab is shown, and the column opens. The path is relative to the chat's checkout (its
 * worktree, else the project root), which is where the Editor tab starts.
 *
 * A tab the owner switched to another checkout switches back first; one holding unsaved files
 * there is left alone, and the file opens in another Editor tab on the chat's own checkout.
 */

/** The chat's Editor tab to open `path:line` in: the first on the chat's own checkout, else one that can go back to it. */
const editorTabFor = (key: string): string => {
  const editors = sideTabsOf(key).filter((t) => t.kind === "editor");
  const atHome = editors.find((t) => {
    const s = editorTabSnapshot(t.id);
    return s !== undefined && isAtHome(s);
  });
  if (atHome !== undefined) return atHome.id;
  const movable = editors.find((t) => returnHome(t.id));
  return movable?.id ?? appendBackgroundTab(key, "editor");
};

export interface OpenInEditor {
  readonly threadId: string;
  readonly path: string;
  readonly line: number | null;
  readonly column?: number | null;
  /** The file is not in the chat's checkout (deleted by the change): show this instead. */
  readonly onMissing?: () => void;
}

export const openInEditor = (opts: OpenInEditor): boolean => {
  const meta = getThreadMeta(opts.threadId);
  if (meta === undefined) return false;
  installEditorTabCleanup();
  const key = opts.threadId;
  const tabId = editorTabFor(key);
  activateTab(key, tabId);
  ensureEditorTab(tabId, meta.projectId, opts.threadId);
  openFile(tabId, opts.path, opts.line, opts.column ?? null, opts.onMissing);
  if (!getSideLayout().rightOpen) toggleRight();
  return true;
};

/** Tabs the owner confirmed closing (their close passes the guard once). */
const confirmed = new Set<string>();

const keyOfTab = (tabId: string): string | undefined => {
  for (const [key, set] of allSideTabSets()) if (set.tabs.some((t) => t.id === tabId)) return key;
  return undefined;
};

/** The owner confirmed "Discard unsaved changes?" for an Editor side tab: it closes. */
export const confirmCloseEditorTab = (tabId: string): void => {
  const key = editorTabSnapshot(tabId)?.closeAsk ?? keyOfTab(tabId);
  setCloseAsk(tabId, null);
  if (key === undefined || key === null) return;
  confirmed.add(tabId);
  try {
    closeTab(key, tabId);
  } finally {
    confirmed.delete(tabId);
  }
};

let installed = false;
/** A closed Editor side tab drops its state (open files, watch); one with unsaved files asks first. Idempotent. */
export const installEditorTabCleanup = (): void => {
  if (installed) return;
  installed = true;
  onTabClosed((tab) => {
    if (tab.kind === "editor") dropEditorTab(tab.id);
  });
  // Closing an Editor tab with unsaved files asks first (its buffers go with it): the tab is shown
  // and asks in the app's own dialog; its Discard closes it (`confirmCloseEditorTab`).
  onBeforeTabClose((tab) => {
    if (tab.kind !== "editor" || confirmed.has(tab.id)) return true;
    if ((editorTabSnapshot(tab.id)?.docs.some((d) => d.dirty) ?? false) === false) return true;
    const key = keyOfTab(tab.id);
    if (key === undefined) return true;
    activateTab(key, tab.id);
    setCloseAsk(tab.id, key);
    return false;
  });
};
