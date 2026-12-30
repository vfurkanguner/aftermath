import { useSyncExternalStore } from "react";

/** The Settings modal's tabs, in the order the tab list shows them. */
export const SETTINGS_TABS = [
  "general",
  "appearance",
  "chat",
  "voice",
  "sandbox",
  "device",
  "browser",
  "computer",
  "sessionSearch",
  "mcp",
  "keys",
  "org",
  "accounts",
  "agent",
  "machines",
  "remote",
  "outside",
] as const;
export type SettingsTabId = (typeof SETTINGS_TABS)[number];

/** `null` while the modal is closed; the shown tab while it is open. */
let current: SettingsTabId | null = null;
const listeners = new Set<() => void>();

const set = (next: SettingsTabId | null): void => {
  if (next === current) return;
  current = next;
  for (const l of listeners) l();
};

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/**
 * Opens the Settings modal on `tab`. Without one it opens on General, or keeps the shown tab
 * when the modal is already open (⌘, twice does not jump back).
 */
export const openSettingsTab = (tab?: SettingsTabId): void => set(tab ?? current ?? "general");

/** Set by `openAddAccount` until the Accounts tab opens its "Add account" steps. */
let adding = false;
/** Opens Settings on Accounts with the "Add account" steps already open. */
export const openAddAccount = (): void => {
  adding = true;
  set("accounts");
};
/** Whether the Accounts tab was asked to add one; asked once. */
export const takeAddAccount = (): boolean => {
  const asked = adding;
  adding = false;
  return asked;
};

/** Switches the open modal's tab; a no-op while it is closed. */
export const selectSettingsTab = (tab: SettingsTabId): void => {
  if (current !== null) set(tab);
};

export const closeSettings = (): void => set(null);

/** The open tab, or `null` while the modal is closed. */
export const useSettingsTab = (): SettingsTabId | null =>
  useSyncExternalStore(subscribe, () => current);
