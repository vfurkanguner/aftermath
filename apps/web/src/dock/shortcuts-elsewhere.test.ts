import { beforeAll, afterAll, describe, expect, it, vi } from "vite-plus/test";

/* The same key table in a build for Linux: Ctrl holds ⌘'s place, and a terminal keeps its own keys. */

let table: typeof import("./shortcuts");
beforeAll(async () => {
  vi.stubGlobal("__AFTERMATH_OS__", "linux");
  vi.resetModules();
  table = await import("./shortcuts");
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const key = (init: Partial<KeyboardEvent>): KeyboardEvent =>
  ({ metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, repeat: false, isComposing: false, key: "", code: "", getModifierState: () => false, ...init }) as KeyboardEvent;

describe("the shortcuts off a Mac", () => {
  it("Ctrl is the app's key, the Windows key is nobody's", () => {
    expect(table.matchShortcut(key({ key: "k", code: "KeyK" }))).toBe("spotlight");
    expect(table.matchShortcut(key({ key: "T", code: "KeyT", shiftKey: true }))).toBe("reopen-tab");
    expect(table.matchShortcut(key({ key: "k", code: "KeyK", ctrlKey: false, metaKey: true }))).toBeNull();
  });

  it("labels them in this system's words and order", () => {
    expect(table.formatShortcut("reopen-tab")).toBe("Ctrl+Shift+T");
    expect(table.formatShortcut("spotlight")).toBe("Ctrl+K");
    expect(table.formatShortcut("move-tab-right")).toBe("Ctrl+Shift+PgDn");
  });

  it("AltGr types a character", () => {
    expect(table.matchShortcut(key({ key: "ß", code: "KeyS", altKey: true, getModifierState: (m: string) => m === "AltGraph" }))).toBeNull();
  });
});
