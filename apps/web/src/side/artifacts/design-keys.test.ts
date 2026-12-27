import { matchShortcut } from "@/dock/shortcuts";
import { expect, test } from "vite-plus/test";
import { DESIGN_KEYS, designAction, passesBox } from "./design-keys";

const press = (key: string, held: Partial<Record<"metaKey" | "shiftKey" | "altKey" | "ctrlKey", boolean>> & { code?: string } = {}, onCanvas = true) =>
  designAction({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...held }, onCanvas);

test("M is the Note tool, and N stays the next screen", () => {
  expect([press("m"), press("n")]).toEqual(["note", "next-screen"]);
});

test("a letter is a tool; with Command it is the app's, except Play, Undo and Redo", () => {
  expect(press("v")).toBe("move");
  expect([press("V", { shiftKey: true }), press("h"), press("H", { shiftKey: true, metaKey: true })]).toEqual(["flip-y", "hand", "hide"]);
  expect(press("d")).toBe("duplicate");
  expect(press("d", { metaKey: true })).toBe("duplicate");
  expect(press("s", { metaKey: true })).toBeNull();
  expect(press("Enter", { metaKey: true })).toBe("play");
  expect(press("z", { metaKey: true })).toBe("undo");
  expect(press("Z", { metaKey: true, shiftKey: true })).toBe("redo");
  expect([press("n"), press("N", { shiftKey: true })]).toEqual(["next-screen", "previous-screen"]);
  expect([press("+", { shiftKey: true }), press("="), press("?", { shiftKey: true })]).toEqual(["zoom-in", "zoom-in", "help"]);
});

test("Enter and Delete on a button are the button's", () => {
  expect([press("Enter"), press("Enter", { shiftKey: true }), press("Tab"), press("Backspace")]).toEqual(["inside", "outside", "next-sibling", "remove"]);
  expect([press("Enter", {}, false), press("Backspace", {}, false), press("l", {}, false)]).toEqual([null, null, "layers"]);
});

test("Option's keys go by their place, and are no other key's", () => {
  expect(press("ç", { metaKey: true, altKey: true, code: "KeyC" })).toBe("copy-styles");
  expect([press("√", { altKey: true, code: "KeyV" }), press("v", { metaKey: true }), press("c", { altKey: true, code: "KeyC" })]).toEqual(["align-middle", null, null]);
  expect(press("‘", { altKey: true, metaKey: true, code: "BracketRight" })).toBe("to-front");
  expect([press("g", { metaKey: true }), press("Backspace", { metaKey: true }), press("G", { shiftKey: true })]).toEqual(["group", "ungroup", "grid"]);
});

test("no two actions share a key", () => {
  const all = DESIGN_KEYS.flatMap((k) => k.keys.flatMap((key) => (k.shift === undefined ? [true, false] : [k.shift]).map((shift) => `${k.mod ?? false} ${k.alt ?? false} ${shift} ${key}`)));
  expect(new Set(all).size).toBe(all.length);
});

test("Shift and a digit go by their place, whatever sign the keyboard writes", () => {
  expect([press("!", { shiftKey: true, code: "Digit1" }), press("=", { shiftKey: true, code: "Digit0" }), press("'", { shiftKey: true, code: "Digit2" }), press("+", { shiftKey: true, code: "Digit4" })]).toEqual(["fit", "actual-size", "zoom-to-screen", "zoom-in"]);
  expect([press("0"), press("1"), press("0", { metaKey: true })]).toEqual(["fit", "actual-size", "actual-size"]);
});

test("an empty request box keeps the letters and leaves the rest to the canvas", () => {
  const passes = (key: string, metaKey = false) => passesBox({ key, metaKey, ctrlKey: false, altKey: false, shiftKey: false });
  expect([passes("a"), passes("Escape"), passes(" ")]).toEqual([false, false, false]);
  expect([passes("Backspace"), passes("ArrowLeft"), passes("Tab"), passes("d", true)]).toEqual([true, true, true, true]);
});

test("no key of the canvas is one of the app's own, but for those the app leaves to it", () => {
  const taken = DESIGN_KEYS.flatMap((k) =>
    k.keys.flatMap((key) => {
      if (k.mod !== true) return [];
      const e = { key, code: `Key${key.toUpperCase()}`, metaKey: true, ctrlKey: false, altKey: k.alt ?? false, shiftKey: k.shift ?? false, repeat: false, isComposing: false } as KeyboardEvent;
      return matchShortcut(e) === null ? [] : [k.action];
    }),
  );
  expect(taken.sort()).toEqual(["bold", "duplicate", "invert", "underline", "ungroup"]);
});
