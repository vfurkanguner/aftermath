import { matchShortcut } from "@/dock/shortcuts";
import { expect, test } from "vite-plus/test";
import { DESIGN_KEYS, designAction } from "./design-keys";

const press = (key: string, held: Partial<Record<"metaKey" | "shiftKey" | "altKey" | "ctrlKey", boolean>> & { code?: string } = {}, onCanvas = true) =>
  designAction({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...held }, onCanvas);

test("a letter is a tool; with Command it is the app's, except Play, Undo and Redo", () => {
  expect(press("v")).toBe("move");
  expect(press("V", { shiftKey: true })).toBeNull();
  expect(press("d")).toBe("duplicate");
  expect(press("d", { metaKey: true })).toBeNull();
  expect(press("Enter", { metaKey: true })).toBe("play");
  expect(press("z", { metaKey: true })).toBe("undo");
  expect(press("Z", { metaKey: true, shiftKey: true })).toBe("redo");
  expect([press("n"), press("N", { shiftKey: true })]).toEqual(["next-screen", "previous-screen"]);
  expect([press("+", { shiftKey: true }), press("="), press("?", { shiftKey: true })]).toEqual(["zoom-in", "zoom-in", "help"]);
});

test("Enter and Delete on a button are the button's", () => {
  expect([press("Enter"), press("Backspace")]).toEqual(["rename", "remove"]);
  expect([press("Enter", {}, false), press("Backspace", {}, false), press("l", {}, false)]).toEqual([null, null, "layers"]);
});

test("Option's keys go by their place, and are no other key's", () => {
  expect(press("ç", { metaKey: true, altKey: true, code: "KeyC" })).toBe("copy-styles");
  expect([press("√", { altKey: true, code: "KeyV" }), press("v", { metaKey: true }), press("c", { altKey: true, code: "KeyC" })]).toEqual([null, null, null]);
  expect([press("g", { metaKey: true }), press("Backspace", { metaKey: true }), press("G", { shiftKey: true })]).toEqual(["group", "ungroup", "grid"]);
});

test("no two actions share a key", () => {
  const all = DESIGN_KEYS.flatMap((k) => k.keys.flatMap((key) => (k.shift === undefined ? [true, false] : [k.shift]).map((shift) => `${k.mod ?? false} ${k.alt ?? false} ${shift} ${key}`)));
  expect(new Set(all).size).toBe(all.length);
});

test("no key of the canvas is one of the app's own, which come first", () => {
  const taken = DESIGN_KEYS.flatMap((k) =>
    k.keys.flatMap((key) => {
      if (k.mod !== true) return [];
      const e = { key, code: `Key${key.toUpperCase()}`, metaKey: true, ctrlKey: false, altKey: k.alt ?? false, shiftKey: k.shift ?? false, repeat: false, isComposing: false } as KeyboardEvent;
      return matchShortcut(e) === null ? [] : [k.action];
    }),
  );
  expect(taken).toEqual([]);
});
