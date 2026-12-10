import { describe, expect, it } from "vite-plus/test";
import { formatShortcut, matchShortcut } from "./shortcuts";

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
