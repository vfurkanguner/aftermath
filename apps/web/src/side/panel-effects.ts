import { type PanelCommand, panelEffectOf, type PanelTab } from "@aftermath/contracts";
import { artifactPublished } from "@/data/artifacts";
import { loadNotes } from "@/data/notes";
import { getThreadMeta } from "@/data/store";
import { getActiveChat } from "@/dock/dock-store";
import { tabOfArtifact } from "./artifacts/artifact-reveal";
import { showPdfPlace } from "./artifacts/pdf-place";
import { closeFile, editorTabSnapshot, ensureEditorTab, openFile, saveFile, setCloseAsk } from "./editor/editor-store";
import { showNote } from "./notes/note-memory";
import { getSideLayout, toggleRight } from "./side-layout-store";
import { showTab, tabOfKindFor } from "./side-reveal";
import { closeTab, setTabArtifact, sideTabsOf } from "./side-tabs-store";

/*
 * What an agent's finished tool call asks of the side panel (contracts `panel-tools.ts`): open it on
 * a tab and what the tab shows, close it, close a tab; and the notes and artifacts it changed, read
 * again wherever they show. It acts on the tabs of the agent's own chat only; `side-reveal.ts`
 * says when one of them may take the front.
 */

const openCommand = (threadId: string, c: Extract<PanelCommand, { do: "open" }>): void => {
  const projectId = getThreadMeta(threadId)?.projectId;
  if (c.tab === "artifacts" && c.item !== undefined) {
    const tabId = tabOfArtifact(threadId, c.item);
    setTabArtifact(threadId, tabId, c.item, c.version);
    // A PDF's page, and the words on it.
    if (c.line !== undefined) showPdfPlace(c.item, { page: c.line, ...(c.find === undefined ? {} : { find: c.find }) });
    showTab(threadId, tabId, "artifacts");
    return;
  }
  const tabId = tabOfKindFor(threadId, c.tab, true);
  if (tabId === null) return;
  if (c.tab === "editor" && c.item !== undefined && projectId !== undefined) {
    ensureEditorTab(tabId, projectId, threadId);
    openFile(tabId, c.item, c.line ?? null);
  }
  if (c.tab === "notes" && c.item !== undefined) showNote(tabId, c.item, c.global === true ? "global" : "project");
  showTab(threadId, tabId, c.tab);
};

const closeTabs = (threadId: string, kind: PanelTab): void => {
  // A Terminal tab is the owner's shell: the server refuses it too.
  if (kind === "terminal") return;
  for (const tab of sideTabsOf(threadId)) if (tab.kind === kind) closeTab(threadId, tab.id);
};

const fileCommand = (threadId: string, what: "save-file" | "close-file", path: string): void => {
  for (const tab of sideTabsOf(threadId)) {
    const doc = tab.kind === "editor" ? editorTabSnapshot(tab.id)?.docs.find((d) => d.path === path) : undefined;
    if (doc === undefined) continue;
    if (what === "save-file") {
      if (doc.dirty) void saveFile(tab.id, path);
    } else if (doc.dirty) setCloseAsk(tab.id, path);
    else closeFile(tab.id, path);
  }
};

const runCommand = (threadId: string, c: PanelCommand): void => {
  switch (c.do) {
    case "open":
      return openCommand(threadId, c);
    case "close":
      if (getActiveChat()?.key === threadId && getSideLayout().rightOpen) toggleRight();
      return;
    case "close-tab":
      return closeTabs(threadId, c.tab);
    case "save-file":
    case "close-file":
      return fileCommand(threadId, c.do, c.item);
  }
};

/** Does what the result of `name` asks; false when it asks nothing of the panel. */
export const followPanelEffect = (threadId: string, name: string, output: string): boolean => {
  const effect = panelEffectOf(name, output, false);
  if (effect === null) return false;
  if (effect.type === "panel") runCommand(threadId, effect.command);
  else if (effect.type === "artifact") void artifactPublished(effect.id);
  else void loadNotes(effect.global ? null : (getThreadMeta(threadId)?.projectId ?? null), { fresh: true });
  return true;
};
