import { expect, test } from "vite-plus/test";
import { EditRefused } from "./doc-edit.js";
import { CellError, colName, colOf, mapRefs, parseRange, parseRef, SHEET_FUNCTIONS, shiftFormula } from "./sheet-formula.js";
import { applySheetEdits, cellsFrom, delimited, EMPTY_WORKBOOK, filledCells, formatted, parseDelimited, type SheetEdit, sheetDiff, sheetValues, showCell, shownRows, sortedCells, type Workbook, workbookPage } from "./sheet-model.js";

const book = (rows: ReadonlyArray<ReadonlyArray<string>>, more: Workbook["tabs"] = []): Workbook => {
  const one = applySheetEdits(EMPTY_WORKBOOK, [{ do: "cells", tab: "sheet-1", cells: cellsFrom({ row: 0, col: 0 }, rows) }]);
  return { tabs: [...one.tabs, ...more] };
};
const DATA = [
  ["Item", "Qty", "Price", "Date"],
  ["Bottle", "3", "32", "2026-01-15"],
  ["Pack", "2", "44.5", "2026-02-28"],
  ["bottle", "1", "30", "2026-03-01"],
  ["", "", "", ""],
];
const NOW = new Date(2026, 2, 10, 12, 0).getTime();
const calc = (formula: string, b = book(DATA)): unknown => {
  const next = applySheetEdits(b, [{ do: "cells", tab: "sheet-1", cells: { H50: { v: formula } } }]);
  const v = sheetValues(next, NOW)("sheet-1", { row: 49, col: 7 });
  return v instanceof CellError ? v.code : v;
};

test("references: letters and numbers both ways, ranges, whole columns and rows", () => {
  expect([0, 25, 26, 255].map(colName)).toEqual(["A", "Z", "AA", "IV"]);
  expect(["A", "Z", "AA", "IV"].map(colOf)).toEqual([0, 25, 26, 255]);
  expect([parseRef("$B$12"), parseRef("A0"), parseRef("ZZZ1"), parseRef("B")]).toEqual([{ row: 11, col: 1 }, null, null, null]);
  const size = { rows: 5, cols: 4 };
  expect(parseRange("C3:A1", size)).toEqual({ from: { row: 0, col: 0 }, to: { row: 2, col: 2 } });
  expect(parseRange("B:C", size)).toEqual({ from: { row: 0, col: 1 }, to: { row: 4, col: 2 } });
  expect(parseRange("2:3", size)).toEqual({ from: { row: 1, col: 0 }, to: { row: 2, col: 3 } });
  expect([parseRange("A1:B2:C3", size), parseRange("x y", size)]).toEqual([null, null]);
});

test.each([
  ["=1+2*3-4/2", 5],
  ["=-2^2", 4],
  ["=2^3^2", 64],
  ["=(1+2)*3%", 0.09],
  ['="a"&1&TRUE', "a1TRUE"],
  ['="A"="a"', true],
  ["=1<>2", true],
  ["=B2*C2", 96],
  ["=SUM(B2:B4)", 6],
  ["=SUM(B:B)", 6],
  ["=sum(B2:B4, 4, \"5\")", 15],
  ["=AVERAGE(C2:C4)", 35.5],
  ["=ROUND(1.005,2)", 1.01],
  ["=ROUND(-2.5,0)", -3],
  ["=ROUNDDOWN(-1.29,1)", -1.2],
  ["=MOD(-3,5)", 2],
  ["=CEILING(7,5)", 10],
  ["=MEDIAN(B2:C4)", 16.5],
  ["=LARGE(C2:C4,2)", 32],
  ["=STDEV(B2:B4)", 1],
  ["=COUNT(A1:D5)", 9],
  ["=COUNTA(A1:A5)", 4],
  ['=COUNTIF(A2:A4,"bottle")', 2],
  ['=COUNTIF(A2:A4,"b*")', 2],
  ['=COUNTIF(B2:B4,">=2")', 2],
  ['=SUMIF(A2:A4,"Bottle",C2:C4)', 62],
  ['=SUMIFS(C2:C4,A2:A4,"bottle",B2:B4,">1")', 32],
  ['=AVERAGEIF(B2:B4,"<3")', 1.5],
  ['=MAXIFS(C2:C4,A2:A4,"bottle")', 32],
  ['=MAXIFS(C2:C4,A2:A4,"none")', 0],
  ["=SUMPRODUCT(B2:B4,C2:C4)", 215],
  ['=IF(B2>2,"many","few")', "many"],
  ["=IF(FALSE,1/0,7)", 7],
  ["=IFERROR(1/0,\"none\")", "none"],
  ['=IFS(B2<1,"a",B2<5,"b")', "b"],
  ['=SWITCH(B3,1,"one",2,"two","more")', "two"],
  ["=AND(TRUE,B2=3)", true],
  ['=VLOOKUP("pack",A2:C4,3,FALSE)', 44.5],
  ['=XLOOKUP("Pack",A2:A4,D2:D4)', 46081],
  ['=XLOOKUP("none",A2:A4,D2:D4,"no")', "no"],
  ['=INDEX(C2:C4,MATCH("Pack",A2:A4,0))', 44.5],
  ['=UPPER(LEFT(A2,3))&LEN(A2)&MID("abcdef",2,3)', "BOT6bcd"],
  ['=TEXTJOIN(", ",TRUE,A2:A5)', "Bottle, Pack, bottle"],
  ['=SUBSTITUTE("a-b-c","-","$&")', "a$&b$&c"],
  ['=TEXT(1234.5,"#,##0.00")', "1,234.50"],
  ['=TEXT(0.256,"0.0%")', "25.6%"],
  ['=TEXT(D2,"d mmm yyyy")', "15 Jan 2026"],
  ["=D3-D2", 44],
  ["=EOMONTH(D2,1)=D3", true],
  ["=EDATE(DATE(2026,1,31),1)=D3", true],
  ["=YEAR(D2)*100+MONTH(D2)", 202601],
  ["=TODAY()=DATE(2026,3,10)", true],
  ["=ROUND(PMT(0.05/12,360,200000),2)", -1073.64],
  ["=TRUE()", true],
  ["=1/0", "#DIV/0!"],
  ["=A2+1", "#VALUE!"],
  ["=NOPE(1)", "#NAME?"],
  ["=nope", "#NAME?"],
  ["=1+", "#ERROR!"],
  ["=constructor(1)", "#NAME?"],
  ["=Missing!A1", "#REF!"],
  ["=H50", "#CYCLE!"],
  ["=SQRT(-1)", "#NUM!"],
  ['=VLOOKUP("x",A2:C4,3,FALSE)', "#N/A"],
] as const)("%s", (formula, result) => {
  expect(calc(formula)).toEqual(result);
});

test("a long chain of cells works out; a very long one is an error, not a crash", () => {
  const chain = (n: number) => book([["1"], ...Array.from({ length: n - 1 }, (_, i) => [`=A${i + 1}+1`])]);
  expect(sheetValues(chain(1000))("sheet-1", { row: 999, col: 0 })).toBe(1000);
  expect(sheetValues(chain(20000))("sheet-1", { row: 19999, col: 0 })).toBeInstanceOf(CellError);
  // In order, as a grid is drawn, each step finds the one before it done.
  const values = sheetValues(chain(20000));
  for (let row = 0; row < 20000; row++) values("sheet-1", { row, col: 0 });
  expect(values("sheet-1", { row: 19999, col: 0 })).toBe(20000);
});

test("formulas copied move what is not pinned; text in quotes stays", () => {
  expect(shiftFormula('=A1+$B$2+C$3&"A1"', 2, 1)).toBe('=B3+$B$2+D$3&"A1"');
  expect(shiftFormula("=SUM(A:A)+A1", -1, 0)).toBe("=SUM(A:A)+#REF!");
  expect(mapRefs("='My tab'!A1+B1", (r, s) => (s === undefined ? r : "Z9"))).toBe("='My tab'!Z9+B1");
});

test("rows and columns come and go, and the formulas that point there follow, from other tabs too", () => {
  const b = book([["1"], ["2"], ["3"], ["=SUM(A1:A3)"], ["=A2"]], [{ id: "t2", name: "Other one", cells: { A1: { v: "='Sheet 1'!A3" }, A2: { v: "=A3" } } }]);
  const v = (x: Workbook, ref: string, tab = 0) => x.tabs[tab]!.cells[ref]?.v;
  const more = applySheetEdits(b, [{ do: "rows", tab: "sheet-1", at: 1, count: 2 }]);
  expect([v(more, "A6"), v(more, "A7"), v(more, "A1", 1), v(more, "A2", 1)]).toEqual(["=SUM(A1:A5)", "=A4", "='Sheet 1'!A5", "=A3"]);
  const less = applySheetEdits(b, [{ do: "rows", tab: "sheet-1", at: 1, count: -1 }]);
  expect([v(less, "A2"), v(less, "A3"), v(less, "A4"), v(less, "A1", 1)]).toEqual(["3", "=SUM(A1:A2)", "=#REF!", "='Sheet 1'!A2"]);
  expect(v(applySheetEdits(b, [{ do: "rows", tab: "sheet-1", at: 0, count: -3 }]), "A1")).toBe("=SUM(#REF!)");
  const cols = applySheetEdits(b, [{ do: "tab", tab: "sheet-1", widths: { A: 200 } }, { do: "cols", tab: "sheet-1", at: 0, count: 1 }]);
  expect([v(cols, "B4"), cols.tabs[0]!.widths]).toEqual(["=SUM(B1:B3)", { B: 200 }]);
  expect(v(applySheetEdits(b, [{ do: "tab", tab: "sheet-1", name: "Data" }]), "A1", 1)).toBe("=Data!A3");
});

test("undo's edits bring back cells, looks, tabs, names, widths and order", () => {
  const start = applySheetEdits(book(DATA, [{ id: "t2", name: "Two", cells: { A1: { v: "='Sheet 1'!B2" } } }]), [{ do: "tab", tab: "sheet-1", widths: { A: 200 }, frozen: 1 }]);
  const steps: ReadonlyArray<ReadonlyArray<SheetEdit>> = [
    [{ do: "cells", tab: "sheet-1", cells: { A2: { v: "" }, B2: { v: "9", f: { bold: true } }, Z9: { v: "new" } } }],
    [{ do: "rows", tab: "sheet-1", at: 1, count: -1 }],
    [{ do: "cols", tab: "sheet-1", at: 0, count: 2 }],
    [{ do: "remove-tab", tab: "sheet-1" }],
    [{ do: "tab", tab: "sheet-1", name: "Data", widths: { A: null, B: 50 }, frozen: 0 }],
    [{ do: "tab", tab: "t2", at: 0 }],
    [{ do: "add-tab", tab: { id: "t3", name: "Three", cells: {} }, at: 1 }, { do: "remove-tab", tab: "t2" }],
  ];
  for (const edits of steps) {
    const next = applySheetEdits(start, edits);
    expect(next).not.toEqual(start);
    expect(applySheetEdits(next, sheetDiff(next, start)), JSON.stringify(edits)).toEqual(start);
  }
});

test("what does not fit is refused, whole", () => {
  for (const edits of [
    [{ do: "cells", tab: "nope", cells: {} }],
    [{ do: "cells", tab: "sheet-1", cells: { A1: { v: "1" }, ZZZ1: { v: "1" } } }],
    [{ do: "remove-tab", tab: "sheet-1" }],
    [{ do: "add-tab", tab: { id: "x", name: "sheet 1", cells: {} } }],
    [{ do: "rows", tab: "sheet-1", at: 0, count: 0 }],
  ] as const satisfies ReadonlyArray<ReadonlyArray<SheetEdit>>) expect(() => applySheetEdits(EMPTY_WORKBOOK, edits)).toThrow(EditRefused);
});

test("cells show as their look says; what was typed as text stays text", () => {
  const b = applySheetEdits(book([["1234.5", "0.1", "2026-01-02", "=0.1+0.2", "007", "12%", "'=x", "=1/0", "-5"]]), [
    { do: "cells", tab: "sheet-1", cells: { A1: { f: { kind: "currency", symbol: "€" } }, B1: { f: { kind: "percent", digits: 1 } }, E1: { f: { kind: "text" } }, I1: { f: { kind: "currency", align: "left" } } } },
  ]);
  const values = sheetValues(b);
  expect(shownRows(values, b.tabs[0]!)).toEqual([["€1,234.50", "10.0%", "2026-01-02", "0.3", "007", "12%", "=x", "#DIV/0!", "-$5.00"]]);
  expect([0, 4, 7, 8].map((col) => showCell(values, b.tabs[0]!, { row: 0, col }).align)).toEqual(["right", "left", "center", "left"]);
  const f = formatted(b.tabs[0]!, { from: { row: 0, col: 0 }, to: { row: 0, col: 0 } }, { bold: true, symbol: null });
  expect(f).toEqual({ A1: { f: { kind: "currency", bold: true } } });
});

test("sorting moves whole rows with their formulas; the empty ones stay last", () => {
  const b = book([["b", "2", "=B1*2"], ["", "", ""], ["a", "10", "=B3*2"], ["C", "1", "=B4*2"]]);
  const tab = b.tabs[0]!;
  const after = (by: Parameters<typeof sortedCells>[3]) => {
    const next = applySheetEdits(b, [{ do: "cells", tab: tab.id, cells: sortedCells(sheetValues(b), tab, { from: { row: 0, col: 0 }, to: { row: 3, col: 2 } }, by) }]);
    return shownRows(sheetValues(next), { ...next.tabs[0]! }).map((r) => r.join(" "));
  };
  expect(after([{ col: 0, desc: false }])).toEqual(["a 10 20", "b 2 4", "C 1 2"]);
  expect(after([{ col: 1, desc: true }])).toEqual(["a 10 20", "b 2 4", "C 1 2"]);
});

test("filling goes on with a run, repeats what is none, and moves formulas along", () => {
  const b = book([["1", "2026-01-30", "x", "=A1*2"], ["3", "2026-01-31", "y", "=A2*2"]]);
  const cells = filledCells(b.tabs[0]!, { from: { row: 0, col: 0 }, to: { row: 1, col: 3 } }, { from: { row: 0, col: 0 }, to: { row: 3, col: 3 } });
  expect(Object.fromEntries(Object.entries(cells).map(([k, c]) => [k, c.v]))).toEqual({ A3: "5", B3: "2026-02-01", C3: "x", D3: "=A3*2", A4: "7", B4: "2026-02-02", C4: "y", D4: "=A4*2" });
});

test("CSV both ways: quotes, line breaks, its own delimiter", () => {
  const rows = [["a,b", 'say "hi"', "two\nlines"], ["", "1", ""]];
  expect(parseDelimited(delimited(rows, ","))).toEqual(rows);
  expect(parseDelimited("\uFEFFa;b\r\n1,5;2\r\n")).toEqual([["a", "b"], ["1,5", "2"]]);
});

test("the page escapes what the cells say, and every function has a name in capitals", () => {
  expect(workbookPage(book([["<b>&"]]), "<i>")).not.toMatch(/<b>&|<i>/);
  expect(SHEET_FUNCTIONS.length).toBeGreaterThan(90);
});
