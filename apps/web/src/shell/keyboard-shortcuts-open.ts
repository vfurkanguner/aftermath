import { useSyncExternalStore } from "react";

/** Whether the Keyboard shortcuts dialog is up: the status bar's button, ⌘/ and the Spotlight open it. */
let open = false;
const listeners = new Set<() => void>();
const set = (next: boolean): void => {
  open = next;
  for (const l of listeners) l();
};
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

export const openKeyboardShortcuts = (): void => set(true);
export const closeKeyboardShortcuts = (): void => set(false);
export const useKeyboardShortcutsOpen = (): boolean => useSyncExternalStore(subscribe, () => open);
