import { getThreadMeta } from "@/data/store";
import { getSideLayout, toggleRight } from "../side-layout-store";
import { activateTab, appendBackgroundTab, onBeforeTabClose, onTabClosed, tabOfKind } from "../side-tabs-store";
import { dropEditorTab, editorTabSnapshot, ensureEditorTab, openFile } from "./editor-store";

/*
 * Open from chat (2026-12-10): a `path:line` in a chat message, a review finding or a test failure
 * opens in that chat's Editor tab at that line. The chat's column gets an Editor tab if it has
 * none, the tab is shown, and the column opens. The path is relative to the chat's checkout (its
 * worktree, else the project root), which is where the Editor tab starts.
 */

export const openInEditor = (opts: { readonly threadId: string; readonly path: string; readonly line: number | null; readonly column?: number | null }): boolean => {
  const meta = getThreadMeta(opts.threadId);
  if (meta === undefined) return false;
  installEditorTabCleanup();
  const key = opts.threadId;
  const tabId = tabOfKind(key, "editor") ?? appendBackgroundTab(key, "editor");
  activateTab(key, tabId);
  ensureEditorTab(tabId, meta.projectId, opts.threadId);
  openFile(tabId, opts.path, opts.line, opts.column ?? null);
  if (!getSideLayout().rightOpen) toggleRight();
  return true;
};

let installed = false;
/** A closed Editor side tab drops its state (open files, watch); one with unsaved files asks first. Idempotent. */
export const installEditorTabCleanup = (): void => {
  if (installed) return;
  installed = true;
  onTabClosed((tab) => {
    if (tab.kind === "editor") dropEditorTab(tab.id);
  });
  // Closing an Editor tab with unsaved files asks first (its buffers go with it).
  onBeforeTabClose((tab) => {
    if (tab.kind !== "editor") return true;
    const dirty = editorTabSnapshot(tab.id)?.docs.filter((d) => d.dirty).length ?? 0;
    return dirty === 0 || window.confirm(`Close the Editor and discard unsaved changes in ${dirty === 1 ? "1 file" : `${dirty} files`}?`);
  });
};
