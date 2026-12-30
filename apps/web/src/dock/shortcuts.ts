import { matchesKeyboardEvent, parseHotkey } from "@tanstack/hotkeys";
import { GLYPHS, IS_MAC, joinKeys, OS } from "@/lib/os";

/*
 * The app's keys: one table that the listener matches and every label (menus, tooltips, the
 * Spotlight, the Keyboard shortcuts dialog) reads. TanStack Hotkeys matches the character the
 * layout types, as macOS menus do, and falls back to the key's place when it types no such
 * character (Cyrillic, Greek, ⌥, the digit row on AZERTY).
 *
 * Rules for a new key:
 * - It holds ⌘ (or is an F key, or ⌃⇥), so nothing a text field edits with is taken (⌘A/C/V/X/Z,
 *   ⌘⇧Z, ⌘/⌥ + arrows, ⌘⌫) and the keys work inside the composer too.
 * - Where another app has the habit, it is the same key: ⌘K, ⌘P, ⌘L, ⌘1…⌘9, ⇧⌘[ and ⇧⌘].
 * - A place with its own meaning for a key keeps it (`YIELDS`).
 * - Nothing fires while an input method composes or on auto-repeat.
 *
 * Linux and Windows hold Ctrl for ⌘. There a terminal needs Ctrl with a letter itself (^C, ^W, ^R), so
 * with the terminal in focus those stay its own, and the few keys the desktop takes get others (`ELSEWHERE`).
 *
 * ⌘K is matched here but run by the Spotlight's own listener. ⇧⌘T is in the app menu too, which
 * leaves the key to the page (`apps/desktop/src/menu.ts`).
 */

type Keys = readonly [string, ...string[]];

/** The first keys are the ones shown; the rest do the same. */
const SHORTCUTS = {
  spotlight: ["Mod+K"],
  "new-tab": ["Mod+T", "Mod+N"],
  settings: ["Mod+,"],
  shortcuts: ["Mod+/"],
  "toggle-sidebar": ["Mod+Alt+S"],
  "toggle-side-panel": ["Mod+Alt+J"],
  "maximise-side-panel": ["Mod+Alt+E"],
  "next-area": ["F6", "Mod+F6"],
  "previous-area": ["Shift+F6", "Mod+Shift+F6"],

  "thread-1": ["Mod+1"],
  "thread-2": ["Mod+2"],
  "thread-3": ["Mod+3"],
  "thread-4": ["Mod+4"],
  "thread-5": ["Mod+5"],
  "thread-6": ["Mod+6"],
  "thread-7": ["Mod+7"],
  "thread-8": ["Mod+8"],
  "thread-9": ["Mod+9"],
  "previous-thread": ["Mod+Alt+ArrowUp"],
  "next-thread": ["Mod+Alt+ArrowDown"],
  "needs-you": ["Mod+Shift+U"],
  "rename-thread": ["Mod+Alt+R"],
  "pin-thread": ["Mod+Shift+P"],

  "focus-composer": ["Mod+L"],
  "choose-model": ["Mod+Shift+M"],
  "choose-effort": ["Mod+Shift+E"],
  "choose-access": ["Mod+Shift+A"],
  "choose-project": ["Mod+Shift+O"],
  "toggle-worktree": ["Mod+Shift+X"],

  "close-tab": ["Mod+W"],
  "reopen-tab": ["Mod+Shift+T"],
  "next-tab": ["Mod+Shift+]", "Control+Tab"],
  "previous-tab": ["Mod+Shift+[", "Control+Shift+Tab"],
  "split-right": ["Mod+\\"],
  "split-down": ["Mod+Shift+\\"],
  "move-tab-left": ["Mod+Alt+ArrowLeft"],
  "move-tab-right": ["Mod+Alt+ArrowRight"],

  board: ["Mod+B"],
  terminal: ["Mod+J"],
  usage: ["Mod+U"],
  git: ["Mod+Shift+G"],
  changes: ["Mod+D"],
  "go-to-file": ["Mod+P"],
  browser: ["Mod+Shift+B"],
} as const satisfies Record<string, Keys>;

export type ShortcutId = keyof typeof SHORTCUTS;

/** Off a Mac: Ctrl+Alt with an arrow is the desktop's own (it changes workspaces). */
const ELSEWHERE: Partial<Record<ShortcutId, Keys>> = {
  "previous-thread": ["Mod+PageUp"],
  "next-thread": ["Mod+PageDown"],
  "move-tab-left": ["Mod+Shift+PageUp"],
  "move-tab-right": ["Mod+Shift+PageDown"],
};
const keysOf = (id: ShortcutId): Keys => (IS_MAC ? undefined : ELSEWHERE[id]) ?? SHORTCUTS[id];
const PLATFORM = OS;
const IDS = Object.keys(SHORTCUTS) as ShortcutId[];
const TABLE = IDS.flatMap((id) => keysOf(id).map((keys) => ({ id, chord: parseHotkey(keys, PLATFORM) })));

const CODE_EDITOR = ".cm-editor";
const SHEET = "[data-sheet-keys]";
const PDF = "[data-pdf-keys]";
const DESIGN = "[data-design-keys]";
/** With an element of a design taken. */
const DESIGN_TEXT = "[data-design-keys=text]";
/**
 * Where a key already means something else to what has the focus: the code editor's comment (⌘/),
 * next match (⌘D) and extra cursors (⌥⌘↑/↓), a spreadsheet's bold (⌘B), fill down (⌘D) and own keys
 * (⌘/), a design's duplicate (⌘D), ungroup (⇧⌘G), select the others (⇧⌘A), bold (⌘B) and underline
 * (⌘U), a PDF's previous match (⇧⌘G), the Git page's push and pull, a terminal program's F6.
 */
const YIELDS: Partial<Record<ShortcutId, string>> = {
  board: `${SHEET}, ${DESIGN_TEXT}`,
  usage: DESIGN_TEXT,
  git: `${PDF}, ${DESIGN}`,
  "choose-access": DESIGN,
  shortcuts: `${CODE_EDITOR}, ${SHEET}`,
  changes: `${CODE_EDITOR}, ${SHEET}, ${DESIGN}`,
  "previous-thread": `${CODE_EDITOR}, [data-scm-keys]`,
  "next-thread": `${CODE_EDITOR}, [data-scm-keys]`,
};
const TERMINAL = ".xterm";

const yields = (id: ShortcutId, e: KeyboardEvent): boolean => {
  const at = e.target instanceof Element ? e.target : null;
  if (at === null) return false;
  if (!IS_MAC && e.ctrlKey && !e.shiftKey && !e.altKey && !/^(?:Digit\d|Page(?:Up|Down)|F6|Comma)$/.test(e.code) && at.closest(TERMINAL) !== null) return true;
  if ((id === "next-area" || id === "previous-area") && !(IS_MAC ? e.metaKey : e.ctrlKey)) return at.closest(TERMINAL) !== null;
  const places = YIELDS[id];
  return places !== undefined && at.closest(places) !== null;
};

/** The shortcut `e` is, whatever has the focus. */
export const matchShortcut = (e: KeyboardEvent): ShortcutId | null => {
  if (e.repeat || e.isComposing) return null;
  // AltGr types a character (€, @) and reads as Ctrl+Alt on Windows.
  if (!IS_MAC && e.getModifierState?.("AltGraph")) return null;
  return TABLE.find(({ chord }) => matchesKeyboardEvent(e, chord, PLATFORM))?.id ?? null;
};

const OTHER_ORDER = ["Control", "Alt", "Shift", "Meta"] as const;
const glyphs = (id: ShortcutId, order: ReadonlyArray<string>): ReadonlyArray<string> => {
  const chord = parseHotkey(keysOf(id)[0], PLATFORM);
  const held = new Set<string>(chord.modifiers);
  const key = chord.key ?? "";
  return [...order.filter((m) => held.has(m)), key].map((k) => GLYPHS[k] ?? k.toUpperCase());
};

/** The keys of `id` as menus and the Spotlight show them: `⌘K`, `⌘⇧\`. */
export const formatShortcut = (id: ShortcutId): string => joinKeys(glyphs(id, IS_MAC ? ["Meta", "Alt", "Shift", "Control"] : OTHER_ORDER));

/** The same keys one by one, in the order the shortcuts dialog draws them: ⇧ ⌘ T, ⌘ ⌥ S. */
export const shortcutKeys = (id: ShortcutId): ReadonlyArray<string> => glyphs(id, IS_MAC ? ["Shift", "Meta", "Alt", "Control"] : OTHER_ORDER);

/** The keys of `id` for `aria-keyshortcuts`: `Meta+Shift+M`. */
export const ariaShortcut = (id: ShortcutId): string => {
  const chord = parseHotkey(keysOf(id)[0], PLATFORM);
  return [...chord.modifiers, chord.key].join("+");
};

/** The sidebar row (0-based) that ⌘1…⌘9 opens, or null for any other shortcut. */
export const threadRowOf = (id: ShortcutId): number | null => {
  const n = /^thread-(\d)$/.exec(id)?.[1];
  return n === undefined ? null : Number(n) - 1;
};

/** The dock's ids: every shortcut but the Spotlight's. */
export type DockShortcutId = Exclude<ShortcutId, "spotlight">;

/**
 * A capture-phase `keydown` listener on `window`. Returns its disposer. ⌘K is not the dock's: the
 * Spotlight host has its own capture listener on `window`, so this one lets that key through, and
 * any key that belongs to what has the focus. `run` answers `false` when the key is not its own now.
 */
export const installShortcuts = (run: (id: DockShortcutId) => boolean | void): (() => void) => {
  const onKeyDown = (e: KeyboardEvent): void => {
    const id = matchShortcut(e);
    if (id === null || id === "spotlight" || yields(id, e) || run(id) === false) return;
    e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener("keydown", onKeyDown, { capture: true });
  return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
};
