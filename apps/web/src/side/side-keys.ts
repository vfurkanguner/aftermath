import { getActiveChat } from "@/dock/dock-store";
import { modalDialogOpen } from "@/lib/modal-open";
import { SIDE_PANEL_ID, sideTabElementId } from "./ids";
import { getSideLayout } from "./side-layout-store";
import { newBrowserTab } from "./browser/browser-store";
import { closePanelTab, keyOfTab, openNewTab, panelTabs } from "./side-tabs-store";

const BROWSER_TAB_SELECTOR = '[data-testid="browser-tab"]';

/** Whether keyboard focus is inside the side column. */
export const focusInSideColumn = (): boolean =>
  document.activeElement?.closest(`#${SIDE_PANEL_ID}`) != null;

/**
 * ⌘K with focus in the column while it shows the "Open" page: the page's own search takes it (its
 * field shows the ⌘K hint) and this returns true; anywhere else the Spotlight opens as always.
 */
export const focusLauncherSearch = (): boolean => {
  if (!focusInSideColumn()) return false;
  const field = document.querySelector<HTMLInputElement>(`#${SIDE_PANEL_ID} [data-testid="side-launcher-search"]`);
  if (field === null) return false;
  field.focus();
  field.select();
  return true;
};

/**
 * A closed tab takes its focused control with it (focus drops to the body), by key or by mouse
 * (final review I1): keep the keyboard in the column, on the tab it shows now, else on the
 * column itself, so the next ⌘W / ⌘T still route here. Focus the user already moved elsewhere
 * is left alone.
 */
export const refocusColumn = (): void => {
  setTimeout(() => {
    const el = document.activeElement;
    if (el !== null && el !== document.body) return;
    const active = panelTabs().activeId;
    const tab = active === null ? null : document.getElementById(sideTabElementId(active));
    (tab ?? document.getElementById(SIDE_PANEL_ID))?.focus();
  }, 0);
};

/**
 * ⌘T / ⌘W with focus inside the column act on the column (a new tab, close the active tab) and
 * return true; anywhere else they return false and stay the dock's. While the column is
 * maximised the dock is hidden and inert, so the keys are the column's wherever focus is (final
 * review I1). With no chat in front there is nothing to open a tab for: ⌘T does nothing.
 */
export const sideColumnShortcut = (id: "new-tab" | "close-tab"): boolean => {
  const { rightOpen, rightMaximised } = getSideLayout();
  const maximised = rightOpen && rightMaximised;
  // Under a modal (a dialog, the Spotlight) the column is behind it: nothing happens to it. While
  // maximised the hidden dock must not act either, so the key is swallowed (re-review minor 1).
  if (modalDialogOpen()) return maximised;
  if (!focusInSideColumn() && !maximised) return false;
  const chat = getActiveChat();
  // ⌘T in a browser tab (its toolbar; the page itself is the main's, `browser-store`) opens another
  // browser tab; at the cap, the launcher as anywhere else.
  if (id === "new-tab") {
    if (chat === null) return true;
    const inBrowser = document.activeElement?.closest(BROWSER_TAB_SELECTOR) != null;
    // The browser's own chat, as ⌘T in its page does.
    const shown = panelTabs().activeId;
    const browserKey = inBrowser && shown !== null ? keyOfTab(shown) : null;
    if (browserKey === null || newBrowserTab(browserKey) === null) openNewTab(chat.key);
  }
  else {
    const active = panelTabs().activeId;
    if (active !== null) closePanelTab(active);
  }
  refocusColumn();
  return true;
};
