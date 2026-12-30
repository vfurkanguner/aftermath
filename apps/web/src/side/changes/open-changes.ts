import type { DiffBaseChoice } from "@aftermath/contracts";
import { getSideLayout, toggleRight } from "../side-layout-store";
import { activateTab, appendBackgroundTab, onTabClosed, tabOfKind } from "../side-tabs-store";

/*
 * What each Changes tab shows, kept while its column is closed: the base, the selected file, the
 * commit's message. Not stored: a fresh start shows the thread's own base and its first file. The
 * Editor's "Show changes" writes the file here and opens the tab.
 */

export interface ChangesMemory {
  base: DiffBaseChoice | null;
  selected: string | null;
  message: string;
}
const memory = new Map<string, ChangesMemory>();
// A closed tab's memory goes with it.
onTabClosed((tab) => memory.delete(tab.id));

export const memoryOf = (tabId: string): ChangesMemory => {
  let m = memory.get(tabId);
  if (m === undefined) {
    m = { base: null, selected: null, message: "" };
    memory.set(tabId, m);
  }
  return m;
};

const shown = new Set<(threadId: string, path: string) => void>();
/** Tells a Changes tab on screen which file was asked for; returns the way to stop. */
export const onChangesOf = (cb: (threadId: string, path: string) => void): (() => void) => {
  shown.add(cb);
  return () => shown.delete(cb);
};
/** Shows a file in the thread's Changes tab as it is (its base kept), opened if there is none. */
export const showInChanges = (threadId: string, path: string): void => {
  const tabId = tabOfKind(threadId, "changes") ?? appendBackgroundTab(threadId, "changes");
  memoryOf(tabId).selected = path;
  activateTab(threadId, tabId);
  if (!getSideLayout().rightOpen) toggleRight();
  for (const cb of shown) cb(threadId, path);
};

/** Shows a file's uncommitted changes in the thread's Changes tab, opened if there is none. */
export const openChangesOf = (threadId: string, path: string): void => {
  const tabId = tabOfKind(threadId, "changes") ?? appendBackgroundTab(threadId, "changes");
  const m = memoryOf(tabId);
  m.base = "head";
  m.selected = path;
  activateTab(threadId, tabId);
  if (!getSideLayout().rightOpen) toggleRight();
};
