/*
 * The dock's keys. None of them is a key a macOS text field edits with (⌘A/C/V/X/Z, ⌘⇧Z,
 * ⌘/⌥ + arrows, ⌘⌫), so they fire inside the composer too, the way ⌘W closes a browser tab
 * while you type. Nothing fires during IME composition or on auto-repeat.
 * ⌘B and ⌘J are not bound in phase 4: they pass through.
 */

export type ShortcutId = "split-right" | "split-down" | "new-tab" | "close-tab";

const BACKSLASH_CODE = "Backslash";
const BACKSLASH_KEY = "\\";
/** ⇧\ on US layouts, when `code` is not `Backslash`. */
const PIPE_KEY = "|";
const NEW_TAB_CODE = "KeyT";
const CLOSE_TAB_CODE = "KeyW";

export const matchShortcut = (e: KeyboardEvent): ShortcutId | null => {
  if (!e.metaKey || e.ctrlKey || e.altKey || e.repeat || e.isComposing) return null;
  if (e.code === BACKSLASH_CODE || e.key === BACKSLASH_KEY || e.key === PIPE_KEY) {
    return e.shiftKey ? "split-down" : "split-right";
  }
  if (e.shiftKey) return null;
  if (e.code === NEW_TAB_CODE) return "new-tab";
  if (e.code === CLOSE_TAB_CODE) return "close-tab";
  return null;
};

/** A capture-phase `keydown` listener on `window`. Returns its disposer. */
export const installShortcuts = (run: (id: ShortcutId) => void): (() => void) => {
  const onKeyDown = (e: KeyboardEvent): void => {
    const id = matchShortcut(e);
    if (id === null) return;
    e.preventDefault();
    e.stopPropagation();
    run(id);
  };
  window.addEventListener("keydown", onKeyDown, { capture: true });
  return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
};
