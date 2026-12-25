import { useSyncExternalStore } from "react";
import { onTabClosed } from "../side-tabs-store";

/** What each Notes tab shows, kept while the tab is hidden (only the active tab is mounted). */

export type Scope = "project" | "global";

export interface TabMemory {
  scope: Scope;
  openId: string | null;
  query: string;
  preview: boolean;
  archivedOpen: boolean;
}
const memory = new Map<string, TabMemory>();
export const memoryOf = (tabId: string): TabMemory => {
  let m = memory.get(tabId);
  if (m === undefined) {
    m = { scope: "project", openId: null, query: "", preview: false, archivedOpen: false };
    memory.set(tabId, m);
  }
  return m;
};

onTabClosed((tab) => {
  if (tab.kind === "notes") memory.delete(tab.id);
});

let shown = 0;
const listeners = new Set<() => void>();

/** Shows a note in the tab from outside it. The note it showed saves itself as it is left. */
export const showNote = (tabId: string, noteId: string, scope: Scope): void => {
  const m = memoryOf(tabId);
  if (m.openId === noteId && m.scope === scope) return;
  m.scope = scope;
  m.openId = noteId;
  shown += 1;
  for (const l of listeners) l();
};

/** Re-renders a Notes tab when `showNote` changed what one shows. */
export const useShownNote = (): number =>
  useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => shown,
  );
