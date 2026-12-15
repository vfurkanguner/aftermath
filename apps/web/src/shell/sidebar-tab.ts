import { useSyncExternalStore } from "react";

/*
 * The sidebar panel's two tabs (owner 2026-12-15, "Sidebar'i böyle tabli yapıya çevir"): Recents
 * (every project's chats, newest first, Pinned above) and Projects (the project-grouped tree).
 * The chosen tab is kept in `localStorage`, so it survives a relaunch; Recents until one is chosen.
 */

export const SIDEBAR_TABS = ["recents", "projects"] as const;
export type SidebarTab = (typeof SIDEBAR_TABS)[number];

export const KEY_SIDEBAR_TAB = "aftermath.sidebar.tab";

/** A stored value as a tab: anything else (absent, an old or a hand-edited value) is Recents. */
export const parseSidebarTab = (raw: string | null): SidebarTab =>
  SIDEBAR_TABS.find((tab) => tab === raw) ?? "recents";

const read = (): SidebarTab => {
  try {
    return parseSidebarTab(window.localStorage.getItem(KEY_SIDEBAR_TAB));
  } catch {
    return "recents";
  }
};

let tab: SidebarTab = read();
const listeners = new Set<() => void>();

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const useSidebarTab = (): SidebarTab =>
  useSyncExternalStore(
    subscribe,
    () => tab,
    () => tab,
  );

export const setSidebarTab = (next: SidebarTab): void => {
  if (tab === next) return;
  tab = next;
  try {
    window.localStorage.setItem(KEY_SIDEBAR_TAB, next);
  } catch {
    // A blocked or full store: the choice holds for this session.
  }
  for (const l of listeners) l();
};
