import { useSyncExternalStore } from "react";
import { getSideLayout, toggleRight } from "../side-layout-store";
import { activateTab, onTabClosed, onTabsRekeyed, openBackgroundTab, tabOfKind, useSideTabs } from "../side-tabs-store";

/*
 * The Browser tab's state (spec 2026-12-07 §3.4): what the desktop main reports of each chat's
 * browser (url, title, loading, history, error), kept per chat key in renderer memory. The main
 * owns the views; this only mirrors them. An agent's first use of a chat's browser gives the chat a
 * Browser tab in the background (never activated over another tab, the column never opened).
 */

export const bridge = (): BrowserBridge | undefined => window.aftermathShell?.browser;

const states = new Map<string, BrowserState>();
const listeners = new Set<() => void>();
const emit = (): void => {
  for (const l of listeners) l();
};
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

export const useBrowserState = (chatKey: string): BrowserState | undefined =>
  useSyncExternalStore(subscribe, () => states.get(chatKey));

/** Asks the main for a chat's state once (a tab mounting after a reload of the renderer). */
export const refreshBrowserState = (chatKey: string): void => {
  void bridge()
    ?.state(chatKey)
    .then((state) => {
      if (state === null) return;
      states.set(chatKey, state);
      emit();
    });
};

/** Starts following the main's browser events; returns the stop. */
export const installBrowserEvents = (): (() => void) => {
  const b = bridge();
  if (b === undefined) return () => undefined;
  const offEvents = b.onEvent((event) => {
    if (event.type === "state") {
      states.set(event.state.chatKey, event.state);
      emit();
    } else {
      openBackgroundTab(event.chatKey, "browser");
    }
  });
  // A closed Browser tab ends its chat's browser (the page, its history and its DevTools).
  const offClosed = onTabClosed((tab, key) => {
    if (tab.kind !== "browser") return;
    b.close(key);
    states.delete(key);
    emit();
  });
  // A draft became a thread: its Browser tab moved to the thread's key, so its page moves with it
  // (the main keys views by chat key; without this the page would be orphaned under the draft's).
  const offRekeyed = onTabsRekeyed((from, to, moved) => {
    if (!moved.some((t) => t.kind === "browser")) return;
    b.rekey(from, to);
    const state = states.get(from);
    states.delete(from);
    if (state !== undefined && !states.has(to)) states.set(to, { ...state, chatKey: to });
    emit();
  });
  return () => {
    offEvents();
    offClosed();
    offRekeyed();
  };
};

/**
 * "Open in browser": the chat's browser loads `url` (the main makes it if needed), and its Browser
 * tab (added if it has none) becomes the active one in an open column.
 */
export const openInBrowser = (chatKey: string, projectId: string, url: string): void => {
  const b = bridge();
  if (b === undefined) return;
  void b.navigate(chatKey, projectId, url);
  openBackgroundTab(chatKey, "browser");
  const tab = tabOfKind(chatKey, "browser");
  if (tab !== null) activateTab(chatKey, tab);
  if (!getSideLayout().rightOpen) toggleRight();
};

/** Whether a chat's set has a Browser tab (for the launcher's "already open" state). */
export const useHasBrowserTab = (chatKey: string): boolean => useSideTabs(chatKey).tabs.some((t) => t.kind === "browser");
