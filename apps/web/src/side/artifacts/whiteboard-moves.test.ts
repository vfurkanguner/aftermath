import type { Whiteboard, WhiteboardItem } from "@aftermath/contracts";
import { expect, it } from "vite-plus/test";
import { boardAction } from "./whiteboard-keys";
import { copied, endMoved, itemAt, movedItems, penItem, resized } from "./whiteboard-moves";

const box = (id: string, x: number, y = 0, more: Partial<WhiteboardItem> = {}): WhiteboardItem => ({ id, type: "box", x, y, w: 100, h: 50, ...more });
const line: WhiteboardItem = { id: "l", type: "arrow", x: 0, y: 0, w: 0, h: 0, from: "a", to: "b" };
const board: Whiteboard = { items: [box("f", -20, -20, { type: "frame", w: 140, h: 90, text: "Frame" }), box("a", 0), box("b", 300), line] };

it("finds the frontmost item; a line by coming near it, a frame by its edge or its name", () => {
  const at = (x: number, y: number) => itemAt(board, { x, y }, 5)?.id;
  expect([at(10, 10), at(200, 28), at(200, 40), at(110, 60), at(-20, 0), at(10, -30)]).toEqual(["a", "l", undefined, undefined, "f", "f"]);
});

it("a frame takes along what is in it; a line joined at both ends follows by itself", () => {
  expect(movedItems(board, new Set(["f"]), 5, 5).map((i) => i.id)).toEqual(["f", "a"]);
  expect(movedItems(board, new Set(["a", "b", "l"]), 5, 0).map((i) => [i.id, i.x])).toEqual([["a", 5], ["b", 305]]);
});

it("a line's end joins what it is dropped on, never the thing its other end is on", () => {
  const freed = endMoved(board, line, "to", { x: 220, y: 200 });
  expect(freed).toMatchObject({ from: "a", w: 220 - 104 });
  expect(freed.to).toBeUndefined();
  expect(endMoved(board, freed, "to", { x: 310, y: 10 }).to).toBe("b");
  expect(endMoved(board, line, "to", { x: 10, y: 10 }).to).toBeUndefined();
});

it("resizes from any corner, not through itself; a drawing with its box", () => {
  expect(resized(box("a", 0), "nw", 90, 10)).toMatchObject({ x: 84, y: 10, w: 16, h: 40 });
  const pen = penItem("p", [{ x: 10, y: 10 }, { x: 10.1, y: 10 }, { x: 20, y: 30 }], 1);
  expect(pen).toEqual({ id: "p", type: "pen", x: 10, y: 10, w: 10, h: 20, points: [0, 0, 10, 20] });
  expect(resized(pen, "se", 10, 20).points).toEqual([0, 0, 20, 40]);
});

it("copies have ids of their own and are joined to each other", () => {
  expect(copied(board, [box("a", 0), box("b", 300), line], 10, 0).map((i) => [i.id, i.x, i.from, i.to])).toEqual([
    ["a-2", 10, undefined, undefined],
    ["b-2", 310, undefined, undefined],
    ["l-2", 10, "a-2", "b-2"],
  ]);
});

it("keys: letters for the tools, never with Command held", () => {
  const key = (k: string, more = {}) => boardAction({ key: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...more });
  expect([key("a"), key("a", { metaKey: true }), key("D", { shiftKey: true }), key("n", { metaKey: true }), key("?", { shiftKey: true })]).toEqual(["arrow", "all", "duplicate", null, "help"]);
});
