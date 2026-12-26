import { expect, test } from "vite-plus/test";
import { applyWhiteboardEdits, type Whiteboard, whiteboardDiff, type WhiteboardItem, whiteboardPage, diagramItems, EMPTY_WHITEBOARD, lineEnds } from "./whiteboard.js";
import { EditRefused } from "./doc-edit.js";

const item = (id: string, x: number, more: Partial<WhiteboardItem> = {}): WhiteboardItem => ({ id, type: "box", x, y: 0, w: 100, h: 50, ...more });
const board: Whiteboard = { items: [item("a", 0), item("b", 300), { id: "l", type: "arrow", x: 0, y: 0, w: 0, h: 0, from: "a", to: "b" }] };

test("a line runs between the edges of what it joins, follows it, and stays when it goes", () => {
  const ends = (b: Whiteboard) => lineEnds(b.items.find((i) => i.id === "l")!, new Map(b.items.map((i) => [i.id, i])));
  expect(ends(board)).toEqual([104, 25, 296, 25]);
  const moved = applyWhiteboardEdits(board, [{ do: "put", items: [item("b", 500)] }]);
  expect(ends(moved)).toEqual([104, 25, 496, 25]);
  const alone = applyWhiteboardEdits(moved, [{ do: "remove", ids: ["b"] }]);
  expect(alone.items.find((i) => i.id === "l")).toMatchObject({ from: "a", x: 104, w: 392 });
  expect(alone.items.find((i) => i.id === "l")!.to).toBeUndefined();
});

test("undo's edits bring back what was changed, removed, added and reordered", () => {
  const steps = [
    [{ do: "put", items: [item("a", 9, { text: "A", color: "red" }), item("c", 1)] }],
    [{ do: "remove", ids: ["a", "l"] }],
    [{ do: "order", ids: ["a"], to: "front" }],
    [{ do: "remove", ids: ["b"] }, { do: "put", items: [item("d", 4)] }],
  ] as const;
  for (const edits of steps) {
    const next = applyWhiteboardEdits(board, edits);
    expect(next).not.toEqual(board);
    expect(applyWhiteboardEdits(next, whiteboardDiff(next, board))).toEqual(board);
    expect(applyWhiteboardEdits(board, whiteboardDiff(board, next))).toEqual(next);
  }
});

test("a change says only what changed, so another's change to the same item stays", () => {
  const moved = applyWhiteboardEdits(board, [{ do: "put", items: [item("a", 9)] }]);
  const mine = whiteboardDiff(board, moved);
  expect(mine).toEqual([{ do: "set", id: "a", fields: { x: 9 } }]);
  const theirs = applyWhiteboardEdits(board, [{ do: "put", items: [item("a", 0, { color: "blue" })] }]);
  expect(applyWhiteboardEdits(theirs, mine).items[0]).toEqual(item("a", 9, { color: "blue" }));
  expect(applyWhiteboardEdits(theirs, [{ do: "set", id: "gone", fields: { x: 1 } }, { do: "set", id: "a", fields: { color: null } }])).toEqual(board);
});

test("a bad id and a pen with no line are refused", () => {
  expect(() => applyWhiteboardEdits(board, [{ do: "put", items: [item("a b", 0)] }])).toThrow(EditRefused);
  expect(() => applyWhiteboardEdits(board, [{ do: "put", items: [item("p", 0, { type: "pen" })] }])).toThrow(EditRefused);
});

test("a diagram from text: steps in layers, circles allowed, shapes and colours read, ids of their own", () => {
  const items = diagramItems({ items: [item("cart", 0)] }, { lines: "Cart -> Paid?: pays\nPaid? {diamond, green} -> Done\nPaid? -> Cart: no\n\nNotes {note}", direction: "right", x: 10, y: 20 });
  const by = Object.fromEntries(items.map((i) => [i.id, i]));
  expect(Object.keys(by).sort()).toEqual(["arrow", "arrow-2", "arrow-3", "cart-2", "done", "notes", "paid"]);
  expect(by["paid"]).toMatchObject({ type: "diamond", color: "green" });
  expect(by["cart-2"]!.x).toBeLessThan(by["paid"]!.x);
  expect(by["paid"]!.x).toBeLessThan(by["done"]!.x);
  expect(by["arrow"]).toMatchObject({ from: "cart-2", to: "paid", text: "pays" });
  const boxes = items.filter((i) => i.from === undefined);
  for (const a of boxes) for (const b of boxes) if (a !== b) expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y).toBe(true);
  expect(() => diagramItems(EMPTY_WHITEBOARD, { lines: "A {blob}", direction: "right", x: 0, y: 0 })).toThrow(/neither a shape/);
});

test("the page escapes what is written on the board", () => {
  const page = whiteboardPage({ items: [item("a", 0, { text: "<script>1</script>" })] }, '"><b>');
  expect(page).not.toContain("<script>");
  expect(page).not.toContain('"><b>');
});
