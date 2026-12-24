/*
 * The dock's keys. None of them is a key a macOS text field edits with (⌘A/C/V/X/Z, ⌘⇧Z,
 * ⌘/⌥ + arrows, ⌘⌫), so they fire inside the composer too, the way ⌘W closes a browser tab
 * while you type. Nothing fires during IME composition or on auto-repeat.
 * ⌘J opens or focuses a terminal. ⌘U opens or focuses the Usage panel. ⌘B opens or focuses the
 * active project's board. ⌘, opens the Settings modal (the renderer owns it: the app menu has no
 * Settings item). ⌘K opens the Spotlight (phase 10): its host listens for it itself, so the dock's
 * listener leaves that key alone.
 * ⌘⌥S shows or hides the sidebar and ⌘⌥J the side panel (side panels). On macOS ⌥ changes the
 * character a key types (⌥S types ß), so these two are matched by the physical `code` only.
 * UI 6: ⌘⌥← / ⌘⌥→ move the active tab left / right in its group (by `code` too), and ⇧⌘T
 * reopens the last closed tab (the app menu's File › Reopen Closed Tab shows it, but leaves the
 * key to the page: `apps/desktop/src/menu.ts`).
 */

export type ShortcutId =
  | "split-right"
  | "split-down"
  | "new-tab"
  | "close-tab"
  | "terminal"
  | "usage"
  | "board"
  | "settings"
  | "spotlight"
  | "toggle-sidebar"
  | "toggle-side-panel"
  | "reopen-tab"
  | "move-tab-left"
  | "move-tab-right";

/**
 * One key of the table: the character it types, its physical code (the fallback), ⇧ and ⌥. A key
 * with `alt` is matched by `code` alone.
 */
interface ShortcutKey {
  readonly key: string;
  readonly code: string;
  readonly shift: boolean;
  readonly alt?: true;
}

const BACKSLASH_CODE = "Backslash";
const BACKSLASH_KEY = "\\";
/** ⇧\ on US layouts. */
const PIPE_KEY = "|";

/**
 * The one table both `matchShortcut` and `formatShortcut` read. The split keys are matched by a
 * rule of their own (`\` or `|`, ⇧ picks the direction) but are listed here for their labels.
 */
const SHORTCUT_KEYS: Readonly<Record<ShortcutId, ShortcutKey>> = {
  "split-right": { key: BACKSLASH_KEY, code: BACKSLASH_CODE, shift: false },
  "split-down": { key: BACKSLASH_KEY, code: BACKSLASH_CODE, shift: true },
  "new-tab": { key: "t", code: "KeyT", shift: false },
  "close-tab": { key: "w", code: "KeyW", shift: false },
  terminal: { key: "j", code: "KeyJ", shift: false },
  usage: { key: "u", code: "KeyU", shift: false },
  board: { key: "b", code: "KeyB", shift: false },
  settings: { key: ",", code: "Comma", shift: false },
  spotlight: { key: "k", code: "KeyK", shift: false },
  "toggle-sidebar": { key: "s", code: "KeyS", shift: false, alt: true },
  "toggle-side-panel": { key: "j", code: "KeyJ", shift: false, alt: true },
  "reopen-tab": { key: "t", code: "KeyT", shift: true },
  "move-tab-left": { key: "←", code: "ArrowLeft", shift: false, alt: true },
  "move-tab-right": { key: "→", code: "ArrowRight", shift: false, alt: true },
};

/** The ids matched by their key alone (no ⇧, no ⌥, not a split key), in table order. */
const PLAIN_IDS = (Object.keys(SHORTCUT_KEYS) as ShortcutId[]).filter(
  (id) =>
    !SHORTCUT_KEYS[id].shift &&
    SHORTCUT_KEYS[id].alt !== true &&
    SHORTCUT_KEYS[id].code !== BACKSLASH_CODE,
);
/** The ⇧⌘ ids (not the split key): matched by their character, like the plain ones. */
const SHIFT_IDS = (Object.keys(SHORTCUT_KEYS) as ShortcutId[]).filter(
  (id) =>
    SHORTCUT_KEYS[id].shift &&
    SHORTCUT_KEYS[id].alt !== true &&
    SHORTCUT_KEYS[id].code !== BACKSLASH_CODE,
);
/** The ⌘⌥ ids, matched by physical code. */
const ALT_IDS = (Object.keys(SHORTCUT_KEYS) as ShortcutId[]).filter(
  (id) => SHORTCUT_KEYS[id].alt === true,
);
/** Space through tilde: a key that types one of these is matched by its character only. */
const PRINTABLE_ASCII = /^[\x20-\x7e]$/;
export const COMMAND_GLYPH = "⌘";
const SHIFT_GLYPH = "⇧";
const OPTION_GLYPH = "⌥";

const split = (e: KeyboardEvent): ShortcutId => (e.shiftKey ? "split-down" : "split-right");

/**
 * Matches the character the layout types, as macOS menus do: on AZERTY the physical `KeyW`
 * types `z`, so ⌘Z must stay undo; on Dvorak ⌘, must not close the tab, and on Turkish-Q the
 * `\` key types `,`, which must not split. The physical code is only a fallback when the key
 * types no printable ASCII character at all (Cyrillic, Greek).
 */
export const matchShortcut = (e: KeyboardEvent): ShortcutId | null => {
  if (!e.metaKey || e.ctrlKey || e.repeat || e.isComposing) return null;
  if (e.altKey) {
    if (e.shiftKey) return null;
    return ALT_IDS.find((id) => SHORTCUT_KEYS[id].code === e.code) ?? null;
  }
  const key = e.key.length === 1 ? e.key.toLowerCase() : "";
  if (key === BACKSLASH_KEY || key === PIPE_KEY) return split(e);
  if (PRINTABLE_ASCII.test(key)) {
    return (e.shiftKey ? SHIFT_IDS : PLAIN_IDS).find((id) => SHORTCUT_KEYS[id].key === key) ?? null;
  }
  if (e.code === BACKSLASH_CODE) return split(e);
  return (e.shiftKey ? SHIFT_IDS : PLAIN_IDS).find((id) => SHORTCUT_KEYS[id].code === e.code) ?? null;
};

/** The keys of `id` as menus and the Spotlight show them: `⌘K`, `⌘⇧\`. */
export const formatShortcut = (id: ShortcutId): string => {
  const { key, shift, alt } = SHORTCUT_KEYS[id];
  return `${COMMAND_GLYPH}${alt === true ? OPTION_GLYPH : ""}${shift ? SHIFT_GLYPH : ""}${key.toUpperCase()}`;
};

/** The same keys one by one, in the order the shortcuts dialog draws them: ⇧ ⌘ T, ⌘ ⌥ S. */
export const shortcutKeys = (id: ShortcutId): ReadonlyArray<string> => {
  const { key, shift, alt } = SHORTCUT_KEYS[id];
  return [...(shift ? [SHIFT_GLYPH] : []), COMMAND_GLYPH, ...(alt === true ? [OPTION_GLYPH] : []), key.toUpperCase()];
};

/** The dock's ids: every shortcut but the Spotlight's. */
export type DockShortcutId = Exclude<ShortcutId, "spotlight">;

/**
 * A capture-phase `keydown` listener on `window`. Returns its disposer. ⌘K is not the dock's: the
 * Spotlight host has its own capture listener on `window`, so this one lets that key through.
 */
export const installShortcuts = (run: (id: DockShortcutId) => void): (() => void) => {
  const onKeyDown = (e: KeyboardEvent): void => {
    const id = matchShortcut(e);
    if (id === null || id === "spotlight") return;
    e.preventDefault();
    e.stopPropagation();
    run(id);
  };
  window.addEventListener("keydown", onKeyDown, { capture: true });
  return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
};
