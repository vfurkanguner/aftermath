import { describe, expect, test } from "vite-plus/test";
import {
  DEFAULT_HOTKEY,
  formatHotkey,
  type Hotkey,
  hotkeyFromEvent,
  isCombo,
  isPress,
  isRelease,
  isUsable,
  parseHotkey,
  serializeHotkey,
} from "./hotkey";

const key = (code: string, mods: Partial<{ ctrl: boolean; alt: boolean; shift: boolean; meta: boolean }> = {}, extra = {}) => ({
  code,
  ctrlKey: mods.ctrl ?? false,
  altKey: mods.alt ?? false,
  shiftKey: mods.shift ?? false,
  metaKey: mods.meta ?? false,
  ...extra,
});

describe("parseHotkey / serializeHotkey", () => {
  test("the default parses to ⌥Space", () => {
    const h = parseHotkey(DEFAULT_HOTKEY);
    expect(h).toEqual({ code: "Space", ctrl: false, alt: true, shift: false, meta: false });
    expect(h && formatHotkey(h)).toBe("⌥Space");
  });

  test("round-trips, modifiers in a fixed order", () => {
    const h = parseHotkey("shift+ctrl+KeyD");
    expect(h && serializeHotkey(h)).toBe("Ctrl+Shift+KeyD");
    expect(h && formatHotkey(h)).toBe("⌃⇧D");
  });

  test("refuses junk, modifier-only and unknown modifiers", () => {
    expect(parseHotkey("")).toBeNull();
    expect(parseHotkey("Alt+AltLeft")).toBeNull();
    expect(parseHotkey("Hyper+Space")).toBeNull();
    expect(parseHotkey("Alt+Spa ce")).toBeNull();
  });

  test("refuses keys that would type or that the app owns", () => {
    expect(parseHotkey("Space")).toBeNull(); // bare key types
    expect(parseHotkey("Shift+KeyA")).toBeNull(); // capitals
    expect(parseHotkey("Meta+KeyK")).toBeNull(); // ⌘ alone is the app's (Spotlight, dock keys)
    expect(parseHotkey("Meta+Alt+KeyS")).toBeNull(); // ⌘⌥S toggles the sidebar
    expect(parseHotkey("Meta+Shift+Backslash")).toBeNull(); // a dock split
    expect(parseHotkey("F5")).not.toBeNull(); // F keys may stand alone
    expect(parseHotkey("Ctrl+Meta+KeyD")).not.toBeNull();
  });
});

describe("isUsable", () => {
  const h = (p: Partial<Hotkey>): Hotkey => ({ code: "KeyD", ctrl: false, alt: false, shift: false, meta: false, ...p });
  test("needs ⌃ or ⌥ (or an F key)", () => {
    expect(isUsable(h({ ctrl: true }))).toBe(true);
    expect(isUsable(h({ alt: true }))).toBe(true);
    expect(isUsable(h({}))).toBe(false);
    expect(isUsable(h({ meta: true }))).toBe(false);
    expect(isUsable(h({ meta: true, alt: true }))).toBe(false);
    expect(isUsable(h({ meta: true, ctrl: true }))).toBe(true);
    expect(isUsable(h({ code: "F13" }))).toBe(true);
    expect(isUsable(h({ code: "F13", shift: true }))).toBe(true);
  });
});

describe("hotkeyFromEvent", () => {
  test("a modifier alone names no key yet", () => {
    expect(hotkeyFromEvent(key("AltLeft", { alt: true }))).toBeNull();
    expect(hotkeyFromEvent(key("Space", { alt: true }))).toEqual(parseHotkey("Alt+Space"));
  });
});

describe("isPress / isRelease", () => {
  const altSpace = parseHotkey("Alt+Space") as Hotkey;
  test("combo: auto-repeats still match (so a held ⌥Space never types a no-break space)", () => {
    expect(isCombo(altSpace, key("Space", { alt: true }, { repeat: true }))).toBe(true);
    expect(isCombo(altSpace, key("Space", { alt: true, shift: true }, { repeat: true }))).toBe(false);
  });

  test("press: exact modifiers, no auto-repeat, not mid-IME", () => {
    expect(isPress(altSpace, key("Space", { alt: true }))).toBe(true);
    expect(isPress(altSpace, key("Space", { alt: true, shift: true }))).toBe(false);
    expect(isPress(altSpace, key("Space"))).toBe(false);
    expect(isPress(altSpace, key("Space", { alt: true }, { repeat: true }))).toBe(false);
    expect(isPress(altSpace, key("Space", { alt: true }, { isComposing: true }))).toBe(false);
  });

  test("release: the key, or one of its modifiers, let go", () => {
    expect(isRelease(altSpace, key("Space", { alt: true }))).toBe(true);
    expect(isRelease(altSpace, key("AltLeft"))).toBe(true);
    expect(isRelease(altSpace, key("AltRight"))).toBe(true);
    // ⇧ is no part of it.
    expect(isRelease(altSpace, key("ShiftLeft", { alt: true }))).toBe(false);
    expect(isRelease(altSpace, key("KeyA", { alt: true }))).toBe(false);
  });
});
