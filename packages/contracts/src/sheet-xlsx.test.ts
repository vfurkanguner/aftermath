import { strToU8, zipSync } from "fflate";
import { expect, test } from "vite-plus/test";
import { EditRefused } from "./doc-edit.js";
import { sheetValues, shownRows, type Workbook } from "./sheet-model.js";
import { readSheetFile, readXlsx, writeXlsx } from "./sheet-xlsx.js";

const book: Workbook = {
  tabs: [
    {
      id: "sheet-1",
      name: "Costs & more",
      cells: {
        A1: { v: "Item", f: { bold: true, fill: "green" } },
        B1: { v: "Price", f: { bold: true, italic: true, color: "red", align: "center", wrap: true } },
        A2: { v: "Bottle <1 l>" },
        B2: { v: "32.5", f: { kind: "currency", symbol: "€", digits: 2 } },
        A3: { v: "'007" },
        B3: { v: "0.25", f: { kind: "percent", digits: 1 } },
        B4: { v: "=SUM(B2:B3)*2", f: { kind: "number", digits: 2 } },
        C2: { v: "2026-01-15", f: { kind: "date" } },
        C3: { v: "TRUE" },
        C4: { v: "=1/0" },
      },
      widths: { A: 201 },
      frozen: 1,
    },
    { id: "sheet-2", name: "Other", cells: { A1: { v: "='Costs & more'!B4" } } },
  ],
};

test("a workbook written and read again is the same", () => {
  expect(readXlsx(writeXlsx(book))).toEqual({ book, asValues: 0, cut: false });
});

const file = (parts: Readonly<Record<string, string>>): Uint8Array => zipSync(Object.fromEntries(Object.entries(parts).map(([n, t]) => [n, strToU8(t)])));
const excel = (sheet: string, more: Readonly<Record<string, string>> = {}): Uint8Array =>
  file({
    "xl/workbook.xml": `<?xml version="1.0"?><x:workbook xmlns:x="m" xmlns:r="r"><x:workbookPr/><x:sheets><x:sheet name="Data" sheetId="7" r:id="rId9"/></x:sheets></x:workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId9" Target="/xl/worksheets/first.xml"/></Relationships>`,
    "xl/worksheets/first.xml": `<worksheet><sheetData>${sheet}</sheetData></worksheet>`,
    ...more,
  });

test("what Excel writes: shared strings with runs, shared formulas, dates, functions it alone knows", () => {
  const r = readXlsx(
    excel(
      `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" s="1"><v>46037</v></c></row>
       <row r="2"><c r="A2"><v>1</v></c><c r="B2"><f t="shared" ref="B2:B3" si="0">A2*2</f><v>2</v></c><c r="C2"><f>_xlfn.CONCAT("a","b")</f><v>x</v></c></row>
       <row r="3"><c r="A3"><v>4</v></c><c r="B3"><f t="shared" si="0"/><v>8</v></c><c r="C3" t="str"><f>LAMBDA(x,x)(1)</f><v>kept</v></c></row>`,
      {
        "xl/sharedStrings.xml": `<sst><si><r><t>Hel</t></r><r><t xml:space="preserve">lo &amp; </t></r></si><si><t>12</t></si></sst>`,
        "xl/styles.xml": `<styleSheet><numFmts count="1"><numFmt numFmtId="170" formatCode="dd/mm/yyyy"/></numFmts><fonts><font><sz val="11"/></font></fonts><fills><fill><patternFill patternType="none"/></fill></fills><cellXfs><xf numFmtId="0"/><xf numFmtId="170"/></cellXfs></styleSheet>`,
      },
    ),
  );
  expect(r.asValues).toBe(1);
  const tab = r.book.tabs[0]!;
  expect([tab.name, tab.cells["A1"]?.v, tab.cells["B1"]?.v, tab.cells["C1"]?.v, tab.cells["B3"]?.v, tab.cells["C3"]?.v]).toEqual(["Data", "Hello & ", "'12", "2026-01-15", "=A3*2", "kept"]);
  expect(shownRows(sheetValues(r.book), tab)[2]).toEqual(["4", "8", "kept"]);
});

test("what is no workbook, or is made to fill the memory, is refused", () => {
  expect(() => readXlsx(strToU8("not a zip"))).toThrow(EditRefused);
  expect(() => readXlsx(file({ "a.txt": "x" }))).toThrow(EditRefused);
  expect(() => readXlsx(excel(" ".repeat(70 * 1024 * 1024)))).toThrow("too large");
  // No entity is ever expanded.
  expect(readXlsx(excel(`<row r="1"><c r="A1" t="str"><v>&boom;</v></c></row>`)).book.tabs[0]!.cells["A1"]?.v).toBe("&boom;");
});

test("a CSV: numbers count, a line that looks like a formula is text", () => {
  const r = readSheetFile("data/My costs.csv", strToU8("name,cost\nBottle,3\n=1+1,4\n"));
  expect(r.book.tabs[0]!.name).toBe("My costs");
  expect(shownRows(sheetValues(r.book), r.book.tabs[0]!)).toEqual([["name", "cost"], ["Bottle", "3"], ["=1+1", "4"]]);
});
