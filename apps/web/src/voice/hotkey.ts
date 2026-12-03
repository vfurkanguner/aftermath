/*
 * The dictation key: hold it to talk, or tap it to start and tap again to stop. Stored as text
 * ("Alt+Space") and matched by the physical key (`code`), because ⌥ changes the character a key
 * types on macOS (⌥Space types a no-break space). Pure, so it is unit-tested.
 */

export interface Hotkey {
  /** `KeyboardEvent.code` of the main key: "Space", "KeyD", "F5". */
  readonly code: string;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly meta: boolean;
}

export const DEFAULT_HOTKEY = "Alt+Space";
/** Voice commands: the dictation key with ⇧. */
export const DEFAULT_COMMAND_HOTKEY = "Alt+Shift+Space";

/** A press shorter than this is a tap (toggle); longer is a hold (talk while held). */
export const TAP_MS = 300;

const MODIFIER_CODES = new Set([
  "ShiftLeft",
  "ShiftRight",
  "ControlLeft",
  "ControlRight",
  "AltLeft",
  "AltRight",
  "MetaLeft",
  "MetaRight",
  "CapsLock",
  "Fn",
]);
/** Keys that may be the dictation key without a modifier: nothing types with them. */
const BARE_OK = /^F([1-9]|1[0-9]|20)$/;
const CODE_PATTERN = /^[A-Za-z0-9]{1,24}$/;
/**
 * Combos the app or macOS already own; a dictation key must not take them over: ⌘ with anything
 * but ⌃ is the app's (the dock's ⌘ keys, ⌘⌥S/⌘⌥J, ⌘⇧ splits) or a text field's (⌘C, ⌘⇧Z).
 */
const isTaken = (h: Hotkey): boolean => h.meta && !h.ctrl;

export const parseHotkey = (text: string): Hotkey | null => {
  const parts = text.split("+").map((p) => p.trim()).filter((p) => p !== "");
  const code = parts.pop();
  if (code === undefined || !CODE_PATTERN.test(code) || MODIFIER_CODES.has(code)) return null;
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  for (const m of mods) if (!["ctrl", "alt", "shift", "meta"].includes(m)) return null;
  const hotkey: Hotkey = { code, ctrl: mods.has("ctrl"), alt: mods.has("alt"), shift: mods.has("shift"), meta: mods.has("meta") };
  return isUsable(hotkey) ? hotkey : null;
};

/** Whether `h` can be the dictation key: a modifier with it (or an F key), and not one the app owns. */
export const isUsable = (h: Hotkey): boolean => {
  const anyModifier = h.ctrl || h.alt || h.meta || h.shift;
  if (!anyModifier && !BARE_OK.test(h.code)) return false;
  // ⇧ alone types capitals: never enough on a key that types.
  if (h.shift && !h.ctrl && !h.alt && !h.meta && !BARE_OK.test(h.code)) return false;
  return !isTaken(h);
};

export const serializeHotkey = (h: Hotkey): string =>
  [h.ctrl ? "Ctrl" : null, h.alt ? "Alt" : null, h.shift ? "Shift" : null, h.meta ? "Meta" : null, h.code]
    .filter((p): p is string => p !== null)
    .join("+");

const keyLabel = (code: string): string => {
  if (code === "Space") return "Space";
  if (code.startsWith("Key")) return code.slice(3);
  if (code.startsWith("Digit")) return code.slice(5);
  return code;
};

/** As macOS menus show keys: `⌥Space`, `⌃⌥D`. */
export const formatHotkey = (h: Hotkey): string =>
  `${h.ctrl ? "⌃" : ""}${h.alt ? "⌥" : ""}${h.shift ? "⇧" : ""}${h.meta ? "⌘" : ""}${keyLabel(h.code)}`;

interface KeyLike {
  readonly code: string;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
  readonly repeat?: boolean;
  readonly isComposing?: boolean;
}

/** The key a press names (Settings records the dictation key from one), or `null` for a modifier alone. */
export const hotkeyFromEvent = (e: KeyLike): Hotkey | null =>
  MODIFIER_CODES.has(e.code) || e.code === ""
    ? null
    : { code: e.code, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey };

/** Whether `e` is `h`'s combination, auto-repeats included (each must be swallowed, or ⌥Space types). */
export const isCombo = (h: Hotkey, e: KeyLike): boolean =>
  e.code === h.code && e.ctrlKey === h.ctrl && e.altKey === h.alt && e.shiftKey === h.shift && e.metaKey === h.meta;

/** Whether `e` is the first press of `h` (not an auto-repeat, not mid-IME), modifiers exactly. */
export const isPress = (h: Hotkey, e: KeyLike): boolean => e.repeat !== true && e.isComposing !== true && isCombo(h, e);

/** Whether a `keyup` ends a hold of `h`: its key, or one of its modifiers, let go. */
export const isRelease = (h: Hotkey, e: KeyLike): boolean => {
  if (e.code === h.code) return true;
  if (h.ctrl && !e.ctrlKey && e.code.startsWith("Control")) return true;
  if (h.alt && !e.altKey && e.code.startsWith("Alt")) return true;
  if (h.shift && !e.shiftKey && e.code.startsWith("Shift")) return true;
  if (h.meta && !e.metaKey && e.code.startsWith("Meta")) return true;
  return false;
};
