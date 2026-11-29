import { getActiveChat } from "@/dock/dock-store";
import { SIDE_PANEL_ID } from "./ids";
import { activeTabId, closeTab, openNewTab } from "./side-tabs-store";

/** Whether keyboard focus is inside the side column. */
export const focusInSideColumn = (): boolean =>
  document.activeElement?.closest(`#${SIDE_PANEL_ID}`) != null;

/**
 * ⌘T / ⌘W with focus inside the column act on the column (a new tab, close the active tab) and
 * return true; anywhere else they return false and stay the dock's. With no chat to follow the
 * key is still the column's, and does nothing.
 */
export const sideColumnShortcut = (id: "new-tab" | "close-tab"): boolean => {
  if (!focusInSideColumn()) return false;
  const chat = getActiveChat();
  if (chat === null) return true;
  if (id === "new-tab") openNewTab(chat.key);
  else {
    const active = activeTabId(chat.key);
    if (active !== null) closeTab(chat.key, active);
  }
  // A closed tab takes its focused control with it (focus drops to the body): keep it in the
  // column so the next key still routes here. Focus the user already moved elsewhere is left alone.
  setTimeout(() => {
    if (document.activeElement === document.body || document.activeElement === null) {
      document.getElementById(SIDE_PANEL_ID)?.focus();
    }
  }, 0);
  return true;
};
