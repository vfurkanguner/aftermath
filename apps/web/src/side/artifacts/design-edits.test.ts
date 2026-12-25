import type { DesignEdit, GrantedDesign } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { ahead, backFrom } from "./design-edits";

const screen = (id: string, more = {}) => ({ id, name: id, x: 0, y: 0, width: 390, height: 844, rev: "r", url: null, ...more });
const design: GrantedDesign = {
  guides: [{ id: "g1", page: "page-1", axis: "x", at: 20 }],
  pages: [{ id: "page-1", name: "Page 1" }, { id: "wide", name: "Wide" }],
  tweaks: [{ id: "accent", label: "Accent", kind: "color", value: "#111111", initial: "#111111" }],
  screens: [screen("cart", { x: 10 }), screen("pay", { x: 480, page: "page-1" }), screen("home", { page: "wide" })],
};

test("each change is undone by the change that sets the old values", () => {
  const round = (edits: DesignEdit[]) => ahead(ahead(design, edits), backFrom(design, edits)!);
  for (const edits of [
    [{ do: "screen", screen: "cart", x: 50, y: 5 }],
    [{ do: "screen", screen: "cart", name: "Basket" }, { do: "set-tweak", tweak: "accent", value: "#222222" }],
    [{ do: "page", page: "wide", name: "Desktop" }],
    [{ do: "guide", guide: "g1", page: "page-1", axis: "x", at: 40 }, { do: "guide", guide: "g2", page: "wide", axis: "y", at: 4 }],
    [{ do: "remove-guide", guide: "g1" }],
    [{ do: "grid", grid: { columns: 4, margin: 16, gutter: 8 } }],
  ] satisfies DesignEdit[][]) {
    expect(ahead(design, edits)).not.toEqual(design);
    expect(round(edits)).toEqual(design);
  }
  expect(backFrom(design, [{ do: "screen", screen: "cart", hidden: true }])).toEqual([{ do: "screen", screen: "cart", hidden: false }]);
  expect(backFrom(design, [{ do: "screen", screen: "cart", page: "wide" }])).toEqual([{ do: "screen", screen: "cart", x: 10, y: 0, page: "page-1" }]);
  expect(backFrom(design, [{ do: "arrange", page: "page-1" }])).toHaveLength(3);
  expect(backFrom({ ...design, screens: [screen("cart", { locked: true })] }, [{ do: "arrange", page: "page-1" }])).toEqual([]);
  expect(backFrom(design, [{ do: "screen", screen: "cart", locked: true, group: "A" }])).toEqual([{ do: "screen", screen: "cart", locked: false, group: "" }]);
  expect(backFrom(design, [{ do: "words", screen: "cart", from: "a", to: "b", selector: "h1" }])).toEqual([{ do: "words", screen: "cart", from: "b", to: "a", selector: "h1" }]);
  expect(backFrom(design, [{ do: "remove", screen: "cart" }])).toBeNull();
  expect(backFrom(design, [{ do: "style", screen: "cart", selectors: ["h1"], set: { color: "red" } }])).toBeNull();
});
