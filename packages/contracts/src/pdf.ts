import { Schema } from "effect";

/*
 * A PDF in the side panel: what may be changed in one, and the text of a page as a reader has it.
 * Shared by the server (the agents' tools) and the viewer, so both find a phrase in the same place.
 * Places are in the PDF's own points, from the page's bottom left. Browser-safe, no pdf.js here.
 */

export const PDF_FILE = "document.pdf";
export const isPdfPath = (path: string): boolean => /\.pdf$/i.test(path);

/** The highlighters, as the RGB the file keeps. */
export const PDF_COLORS = { yellow: [255, 226, 89], green: [150, 225, 140], blue: [140, 200, 255], pink: [255, 165, 205] } as const satisfies Record<string, readonly [number, number, number]>;
export type PdfColor = keyof typeof PDF_COLORS;
export const PDF_COLOR_NAMES = Object.keys(PDF_COLORS) as ReadonlyArray<PdfColor>;

export const PDF_EDITS_MAX = 200;
export const PDF_NOTE_MAX = 2_000;
const RECTS_MAX = 400;
const VALUE_MAX = 20_000;
export const PDF_QUERY_MAX = 400;

export const PdfRect = Schema.Tuple([Schema.Number, Schema.Number, Schema.Number, Schema.Number]);
/** Left, bottom, right, top. */
export type PdfRect = readonly [number, number, number, number];

export const PdfEdit = Schema.Union([
  /** Highlights: the lines at `rects` of a page, or every place of `text` (on one page, or on all). */
  Schema.Struct({
    do: Schema.Literal("mark"),
    page: Schema.optionalKey(Schema.Number),
    rects: Schema.optionalKey(Schema.Array(PdfRect).check(Schema.isMaxLength(RECTS_MAX))),
    text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(PDF_QUERY_MAX))),
    color: Schema.Literals(PDF_COLOR_NAMES),
    note: Schema.String.check(Schema.isMaxLength(PDF_NOTE_MAX)),
  }),
  /** Takes a highlight away, by the id the file gives it. */
  Schema.Struct({ do: Schema.Literal("unmark"), page: Schema.Number, mark: Schema.String }),
  /** Fills a form field: a text, an option's name, or `on` and `off`. */
  Schema.Struct({ do: Schema.Literal("fill"), field: Schema.String, value: Schema.String.check(Schema.isMaxLength(VALUE_MAX)) }),
]);
export type PdfEdit = typeof PdfEdit.Type;

/** A piece of a page's text, as pdf.js gives it. */
export interface PdfTextItem {
  readonly str: string;
  readonly transform: ReadonlyArray<number>;
  readonly width: number;
  readonly hasEOL: boolean;
}

export interface PdfPageText {
  readonly text: string;
  readonly items: ReadonlyArray<{ readonly at: number; readonly item: PdfTextItem }>;
}

export const pdfPageText = (all: ReadonlyArray<unknown>): PdfPageText => {
  let text = "";
  const items: Array<{ at: number; item: PdfTextItem }> = [];
  for (const raw of all) {
    // Marks of the page's structure come between the texts.
    if (typeof (raw as { str?: unknown }).str !== "string") continue;
    const item = raw as PdfTextItem;
    if (item.str !== "") items.push({ at: text.length, item });
    text += item.str;
    if (item.hasEOL) text += "\n";
  }
  return { text, items };
};

/** One letter as it is compared: no case, and the Turkish i's as one. */
const folded = (c: string): string => (c === "İ" || c === "ı" || c === "I" ? "i" : (c.toLowerCase()[0] ?? c));

const foldedText = (text: string): { readonly text: string; readonly from: ReadonlyArray<number> } => {
  let out = "";
  const from: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      if (out === "" || out.endsWith(" ")) continue;
      out += " ";
    } else out += folded(c);
    from.push(i);
  }
  return { text: out, from };
};

export interface PdfRange {
  readonly start: number;
  readonly end: number;
}

/** Where `query` stands in a page's text, whatever its case and its line breaks. */
export const pdfFind = (text: string, query: string, max = 1_000): PdfRange[] => {
  const hay = foldedText(text);
  const needle = foldedText(query).text.trim();
  const out: PdfRange[] = [];
  if (needle === "") return out;
  for (let at = hay.text.indexOf(needle); at >= 0 && out.length < max; at = hay.text.indexOf(needle, at + needle.length)) {
    out.push({ start: hay.from[at]!, end: hay.from[at + needle.length - 1]! + 1 });
  }
  return out;
};

/** A letter's share of its line: near enough to place a phrase within a longer piece. */
const weight = (c: string): number => (/[ijlıİ.,:;'|!]/.test(c) ? 0.26 : /[ftrI()[\]\s-]/.test(c) ? 0.32 : /[mwMW@%]/.test(c) ? 0.86 : /\p{Lu}/u.test(c) ? 0.68 : 0.54);
const widthOf = (text: string): number => Array.from(text).reduce((sum, c) => sum + weight(c), 0);

/** The lines a range covers, one box per line. */
export const pdfRects = (page: PdfPageText, { start, end }: PdfRange): PdfRect[] => {
  const out: Array<[number, number, number, number]> = [];
  for (const { at, item } of page.items) {
    const from = Math.max(0, start - at);
    const to = Math.min(item.str.length, end - at);
    if (from >= to || item.str.slice(from, to).trim() === "") continue;
    const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = item.transform;
    const size = Math.hypot(c, d);
    const along = Math.hypot(a, b);
    if (size === 0 || along === 0) continue;
    const whole = widthOf(item.str);
    const x0 = (widthOf(item.str.slice(0, from)) / whole) * item.width;
    const x1 = (widthOf(item.str.slice(0, to)) / whole) * item.width;
    const corners = [x0, x1].flatMap((x) => [-0.22, 0.86].map((y) => [e + (a / along) * x + (c / size) * size * y, f + (b / along) * x + (d / size) * size * y] as const));
    const xs = corners.map((p) => p[0]);
    const ys = corners.map((p) => p[1]);
    const box: [number, number, number, number] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    const last = out.at(-1);
    if (last !== undefined && Math.abs(last[1] - box[1]) < size / 3 && box[0] - last[2] < size && box[0] >= last[0]) {
      last[1] = Math.min(last[1], box[1]);
      last[2] = Math.max(last[2], box[2]);
      last[3] = Math.max(last[3], box[3]);
    } else out.push(box);
  }
  return out.map((r) => [round(r[0]), round(r[1]), round(r[2]), round(r[3])] as const);
};
const round = (n: number): number => Math.round(n * 100) / 100;

/** Page numbers as people write them (`1-3, 7`, `5-` to the end, `3-1` backwards), or null. */
export const pdfPages = (text: string, count: number): number[] | null => {
  const out: number[] = [];
  for (const part of text.split(",")) {
    const m = /^\s*(\d+)\s*(?:(-)\s*(\d+)?)?\s*$/.exec(part);
    if (m === null) return null;
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : m[3] === undefined ? count : Number(m[3]);
    if (from < 1 || to < 1 || from > count || to > count) return null;
    for (let n = from; from <= to ? n <= to : n >= to; n += from <= to ? 1 : -1) out.push(n);
    if (out.length > 20_000) return null;
  }
  return out;
};
