import { describe, expect, test } from "vite-plus/test";
import { isContextMenuKey, keyboardOpenPending } from "./context-menu";

describe("context menu keyboard open", () => {
  const event = { trusted: false, disabled: false, defaultPrevented: false };

  test("the keyboard path's own contextmenu keeps the open pending, for the content to focus its first item", () => {
    expect(keyboardOpenPending(true, event)).toBe(true);
  });

  test("a real right click or long press is a pointer open", () => {
    expect(keyboardOpenPending(true, { ...event, trusted: true })).toBe(false);
  });

  test("a disabled trigger opens no menu, so nothing stays pending", () => {
    expect(keyboardOpenPending(true, { ...event, disabled: true })).toBe(false);
  });

  test("a consumer that prevents the contextmenu opens no menu, so nothing stays pending", () => {
    expect(keyboardOpenPending(true, { ...event, defaultPrevented: true })).toBe(false);
  });

  test("nothing pending stays nothing pending", () => {
    expect(keyboardOpenPending(false, event)).toBe(false);
  });

  test("Shift+F10 and the Menu key open it", () => {
    expect(isContextMenuKey({ key: "F10", shiftKey: true })).toBe(true);
    expect(isContextMenuKey({ key: "ContextMenu", shiftKey: false })).toBe(true);
    expect(isContextMenuKey({ key: "F10", shiftKey: false })).toBe(false);
  });
});
