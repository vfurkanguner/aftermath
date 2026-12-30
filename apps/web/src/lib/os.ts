/*
 * The system this build is for (`AFTERMATH_TARGET_OS`, scripts/os-words.mjs): macOS unless the build
 * says otherwise. The words follow by themselves (the build rewrites them); this is for the keys.
 */
declare const __AFTERMATH_OS__: string | undefined;

export type Os = "mac" | "linux" | "windows";
const built = typeof __AFTERMATH_OS__ === "string" ? __AFTERMATH_OS__ : "mac";
export const OS: Os = built === "linux" || built === "windows" ? built : "mac";
export const IS_MAC = OS === "mac";

type Mods = Pick<KeyboardEvent, "metaKey" | "ctrlKey">;
/** The app's own modifier alone: ⌘ on a Mac, Ctrl elsewhere. */
export const modOnly = (e: Mods, mac: boolean = IS_MAC): boolean => (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey);
/** The app's own modifier, whatever else is held (a click that opens to the right). */
export const modHeld = (e: Mods, mac: boolean = IS_MAC): boolean => (mac ? e.metaKey : e.ctrlKey);
/** The key that modifier is (`KeyboardEvent.key`). */
export const MOD_KEY = IS_MAC ? "Meta" : "Control";

export const GLYPHS: Readonly<Record<string, string>> = {
  ...(IS_MAC ? { Meta: "⌘", Alt: "⌥", Shift: "⇧", Control: "⌃" } : { Meta: "Super", Alt: "Alt", Shift: "Shift", Control: "Ctrl" }),
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  PageUp: "PgUp",
  PageDown: "PgDn",
};
/** Caps in this system's order: a Mac's as written, elsewhere Ctrl, Alt, Shift and then the key. */
export const orderedKeys = (keys: ReadonlyArray<string>): ReadonlyArray<string> =>
  IS_MAC ? keys : [...["Ctrl", "Alt", "Shift"].filter((m) => keys.includes(m)), ...keys.filter((k) => !["Ctrl", "Alt", "Shift"].includes(k))];
/** Keys as one word: `⌘⇧T` on a Mac, `Ctrl+Shift+T` elsewhere. */
export const joinKeys = (keys: ReadonlyArray<string>): string => keys.join(IS_MAC ? "" : "+");
/** The app's modifier with `key`: `⌘1`, `Ctrl+1`. */
export const modWith = (key: string): string => joinKeys([IS_MAC ? "⌘" : "Ctrl", key]);
