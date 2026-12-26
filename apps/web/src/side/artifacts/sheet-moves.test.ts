import { applySheetEdits, cellsFrom, EMPTY_WORKBOOK, parseRange, sheetValues } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { sheetAction, writes } from "./sheet-keys";
import { copyOf, moved, oneCell, pasted, selected, summed, takesRef } from "./sheet-moves";

const book = applySheetEdits(EMPTY_WORKBOOK, [{ do: "cells", tab: "sheet-1", cells: { ...cellsFrom({ row: 0, col: 0 }, [["a", "1", "=B1*2"], ["b", "2", ""], [null, null, null], ["c", "x", ""]]), B1: { v: "1", f: { bold: true } } } }]);
const tab = book.tabs[0]!;
const room = { rows: 100, cols: 26 };
const range = (r: string) => parseRange(r, room)!;
const key = (k: string, more: { shiftKey?: boolean; metaKey?: boolean } = {}) => ({ key: k, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...more });

test("arrows move one cell, stop at the edge, reach the end of a run with ⌘ and select with ⇧", () => {
  const at = (row: number, col: number) => oneCell({ row, col });
  expect(moved(at(0, 0), key("ArrowUp"), tab, room, 10)).toEqual(at(0, 0));
  expect(moved(at(0, 0), key("ArrowDown", { metaKey: true }), tab, room, 10)).toEqual(at(1, 0));
  expect(moved(at(1, 0), key("ArrowDown", { metaKey: true }), tab, room, 10)).toEqual(at(3, 0));
  expect(moved(at(3, 0), key("ArrowDown", { metaKey: true }), tab, room, 10)).toEqual(at(99, 0));
  expect(moved(at(0, 0), key("End"), tab, room, 10)).toEqual(at(0, 2));
  expect(selected(moved(at(2, 2), key("ArrowLeft", { shiftKey: true }), tab, room, 10)!)).toEqual(range("B3:C3"));
  expect(moved(at(2, 2), key("PageDown"), tab, room, 10)).toEqual(at(12, 2));
  expect(moved(at(0, 0), key("x"), tab, room, 10)).toBeNull();
});

test("a paste of what was copied here brings formulas and looks; other text is rows", () => {
  const copied = copyOf(sheetValues(book), tab, range("B1:C1"));
  expect(copied.text).toBe("1\t2");
  expect(pasted("1\t2", copied, range("B5"))).toEqual({ cells: { B5: { v: "1", f: { bold: true } }, C5: { v: "=B5*2", f: null } }, range: range("B5:C5") });
  expect(pasted("7\t8\r\n9\t\r\n", copied, range("D1"))?.cells).toEqual({ D1: { v: "7" }, E1: { v: "8" }, D2: { v: "9" }, E2: { v: "" } });
  expect(Object.keys(pasted("7", null, range("D1:E2"))!.cells)).toEqual(["D1", "E1", "D2", "E2"]);
});

test("what is selected adds up; a formula takes a cell only where one fits", () => {
  expect(summed(sheetValues(book), tab, range("A1:C4"))).toEqual({ count: 7, numbers: 3, sum: 5 });
  expect(summed(sheetValues(book), tab, range("A1"))).toBeNull();
  expect(["=", "=SUM(", "=A1+", "=SUM(A1:"].map(takesRef)).toEqual([true, true, true, true]);
  expect(["", "a+", "=A1", "=SUM(A1)"].map(takesRef)).toEqual([false, false, false, false]);
});

test("keys: letters write, with ⌘ they act", () => {
  expect([writes(key("b")), sheetAction(key("b"))]).toEqual([true, null]);
  expect([writes(key("b", { metaKey: true })), sheetAction(key("b", { metaKey: true }))]).toEqual([false, "bold"]);
  expect(sheetAction(key("Z", { metaKey: true, shiftKey: true }))).toBe("redo");
});
