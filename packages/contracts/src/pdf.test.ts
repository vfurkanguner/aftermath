import { expect, test } from "vite-plus/test";
import { pdfFind, pdfPages, pdfPageText, pdfRects } from "./pdf.js";

const line = (str: string, y: number, hasEOL = true) => ({ str, transform: [10, 0, 0, 10, 72, y], width: str.length * 5, hasEOL });

test("words are found whatever their case, their line breaks and the Turkish i", () => {
  const { text } = pdfPageText([{ type: "beginMarkedContent" }, line("The İstanbul", 700), line("office opens", 688)]);
  expect(text).toBe("The İstanbul\noffice opens\n");
  expect(pdfFind(text, " istanbul   OFFICE")).toEqual([{ start: 4, end: 19 }]);
  expect(pdfFind("aaa", "aa")).toHaveLength(1);
  expect(pdfFind("abc", "  ")).toEqual([]);
});

test("a range is one box a line, as wide as its words, on turned text too", () => {
  const page = pdfPageText([line("one two", 700, false), line(" three", 700), line("four", 688)]);
  const all = pdfRects(page, { start: 0, end: page.text.length });
  expect(all).toHaveLength(2);
  expect(all[0]).toEqual([72, 697.8, 107, 708.6]);
  const two = pdfRects(page, { start: 4, end: 7 })[0]!;
  expect(two[0]).toBeGreaterThan(88);
  expect(two[2]).toBeCloseTo(107, 0);
  const [up] = pdfRects(pdfPageText([{ str: "side", transform: [0, 10, -10, 0, 50, 100], width: 20, hasEOL: false }]), { start: 0, end: 4 });
  expect(up).toEqual([41.4, 100, 52.2, 120]);
});

test("page numbers as people write them", () => {
  expect(pdfPages("1-3, 7", 9)).toEqual([1, 2, 3, 7]);
  expect(pdfPages("8-", 9)).toEqual([8, 9]);
  expect(pdfPages("3-1", 9)).toEqual([3, 2, 1]);
  for (const bad of ["", "0", "10", "a", "1-10", "-2"]) expect(pdfPages(bad, 9), bad).toBeNull();
});
