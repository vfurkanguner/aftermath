import { describe, expect, it } from "vite-plus/test";
import { ariaShortcut, formatShortcut, matchShortcut, shortcutKeys, threadRowOf } from "./shortcuts";

const key = (init: Partial<KeyboardEvent>): KeyboardEvent =>
  ({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, isComposing: false, key: "", code: "", ...init }) as KeyboardEvent;

describe("UI 6 tab shortcuts", () => {
  it("⇧⌘T reopens a closed tab; ⌘T stays a new tab", () => {
    expect(matchShortcut(key({ key: "T", code: "KeyT", shiftKey: true }))).toBe("reopen-tab");
    expect(matchShortcut(key({ key: "t", code: "KeyT" }))).toBe("new-tab");
    // A layout with no ASCII on the key: matched by its physical code.
    expect(matchShortcut(key({ key: "Е", code: "KeyT", shiftKey: true }))).toBe("reopen-tab");
  });

  it("⌘⌥← / ⌘⌥→ move the active tab", () => {
    expect(matchShortcut(key({ key: "ArrowLeft", code: "ArrowLeft", altKey: true }))).toBe("move-tab-left");
    expect(matchShortcut(key({ key: "ArrowRight", code: "ArrowRight", altKey: true }))).toBe("move-tab-right");
    // ⌘← alone is a text field's "line start": not ours.
    expect(matchShortcut(key({ key: "ArrowLeft", code: "ArrowLeft" }))).toBeNull();
  });

  it("keeps the split keys and other ⇧ keys as they were", () => {
    expect(matchShortcut(key({ key: "|", code: "Backslash", shiftKey: true }))).toBe("split-down");
    expect(matchShortcut(key({ key: "W", code: "KeyW", shiftKey: true }))).toBeNull();
  });

  it("labels the new keys", () => {
    expect(formatShortcut("reopen-tab")).toBe("⌘⇧T");
    expect(formatShortcut("move-tab-left")).toBe("⌘⌥←");
    expect(formatShortcut("move-tab-right")).toBe("⌘⌥→");
  });
});

describe("the key table", () => {
  it("matches the character a layout types, and the key's place when it types none", () => {
    // AZERTY: the key at W's place types z, which stays undo.
    expect(matchShortcut(key({ key: "z", code: "KeyW" }))).toBeNull();
    expect(matchShortcut(key({ key: "w", code: "KeyZ" }))).toBe("close-tab");
    // Turkish Q: the key at the backslash's place types a comma.
    expect(matchShortcut(key({ key: ",", code: "Backslash" }))).toBe("settings");
    // Option types another letter on macOS.
    expect(matchShortcut(key({ key: "ß", code: "KeyS", altKey: true }))).toBe("toggle-sidebar");
    expect(matchShortcut(key({ key: "´", code: "KeyE", altKey: true }))).toBe("maximise-side-panel");
    // Cyrillic.
    expect(matchShortcut(key({ key: "л", code: "KeyK" }))).toBe("spotlight");
  });

  it("⌘1…⌘9 are the sidebar's rows, on AZERTY's digit row too", () => {
    expect(matchShortcut(key({ key: "1", code: "Digit1" }))).toBe("thread-1");
    expect(matchShortcut(key({ key: "&", code: "Digit1" }))).toBe("thread-1");
    expect(threadRowOf("thread-9")).toBe(8);
    expect(threadRowOf("board")).toBeNull();
  });

  it("takes every key of a shortcut", () => {
    expect(matchShortcut(key({ key: "n", code: "KeyN" }))).toBe("new-tab");
    expect(matchShortcut(key({ key: "}", code: "BracketRight", shiftKey: true }))).toBe("next-tab");
    expect(matchShortcut(key({ key: "{", code: "BracketLeft", shiftKey: true }))).toBe("previous-tab");
    expect(matchShortcut(key({ key: "Tab", code: "Tab", metaKey: false, ctrlKey: true }))).toBe("next-tab");
    expect(matchShortcut(key({ key: "Tab", code: "Tab", metaKey: false, ctrlKey: true, shiftKey: true }))).toBe("previous-tab");
    expect(matchShortcut(key({ key: "F6", code: "F6", metaKey: false }))).toBe("next-area");
  });

  it("leaves a text field's own keys, plain typing, repeats and composing alone", () => {
    for (const k of ["a", "c", "v", "x", "z"]) expect(matchShortcut(key({ key: k, code: `Key${k.toUpperCase()}` }))).toBeNull();
    expect(matchShortcut(key({ key: "Z", code: "KeyZ", shiftKey: true }))).toBeNull();
    expect(matchShortcut(key({ key: "ArrowUp", code: "ArrowUp", shiftKey: true }))).toBeNull();
    expect(matchShortcut(key({ key: "k", code: "KeyK", metaKey: false }))).toBeNull();
    expect(matchShortcut(key({ key: "k", code: "KeyK", ctrlKey: true }))).toBeNull();
    expect(matchShortcut(key({ key: "k", code: "KeyK", repeat: true }))).toBeNull();
    expect(matchShortcut(key({ key: "k", code: "KeyK", isComposing: true }))).toBeNull();
  });

  it("names the keys for menus, the dialog and assistive technology", () => {
    expect(formatShortcut("choose-model")).toBe("⌘⇧M");
    expect(shortcutKeys("next-thread")).toEqual(["⌘", "⌥", "↓"]);
    expect(shortcutKeys("next-area")).toEqual(["F6"]);
    expect(ariaShortcut("choose-model").split("+").sort()).toEqual(["M", "Meta", "Shift"]);
  });
});
