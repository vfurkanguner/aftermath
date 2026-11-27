/*
 * The dock's keys. None of them is a key a macOS text field edits with (⌘A/C/V/X/Z, ⌘⇧Z,
 * ⌘/⌥ + arrows, ⌘⌫), so they fire inside the composer too, the way ⌘W closes a browser tab
 * while you type. Nothing fires during IME composition or on auto-repeat.
 * ⌘B and ⌘J are not bound in phase 4: they pass through.
 */

export type ShortcutId = "split-right" | "split-down" | "new-tab" | "close-tab";

const BACKSLASH_CODE = "Backslash";
const BACKSLASH_KEY = "\\";
/** ⇧\ on US layouts. */
const PIPE_KEY = "|";
const NEW_TAB_KEY = "t";
const CLOSE_TAB_KEY = "w";
const NEW_TAB_CODE = "KeyT";
const CLOSE_TAB_CODE = "KeyW";
/** Space through tilde: a key that types one of these is matched by its character only. */
const PRINTABLE_ASCII = /^[\x20-\x7e]$/;

const split = (e: KeyboardEvent): ShortcutId => (e.shiftKey ? "split-down" : "split-right");

/**
 * Matches the character the layout types, as macOS menus do: on AZERTY the physical `KeyW`
 * types `z`, so ⌘Z must stay undo; on Dvorak ⌘, must not close the tab, and on Turkish-Q the
 * `\` key types `,`, which must not split. The physical code is only a fallback when the key
 * types no printable ASCII character at all (Cyrillic, Greek).
 */
export const matchShortcut = (e: KeyboardEvent): ShortcutId | null => {
  if (!e.metaKey || e.ctrlKey || e.altKey || e.repeat || e.isComposing) return null;
  const key = e.key.length === 1 ? e.key.toLowerCase() : "";
  if (key === BACKSLASH_KEY || key === PIPE_KEY) return split(e);
  if (PRINTABLE_ASCII.test(key)) {
    if (e.shiftKey) return null;
    if (key === NEW_TAB_KEY) return "new-tab";
    if (key === CLOSE_TAB_KEY) return "close-tab";
    return null;
  }
  if (e.code === BACKSLASH_CODE) return split(e);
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
