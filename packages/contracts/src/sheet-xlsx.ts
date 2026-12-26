import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { EditRefused } from "./doc-edit.js";
import { CellError, type CellValue, colName, colOf, dateOf, isKnownFormula, parseRef, refOf, SHEET_MAX_COLS, SHEET_MAX_ROWS, shiftFormula } from "./sheet-formula.js";
import {
  asText,
  type CellFormat,
  cellValue,
  fromFile,
  parseDelimited,
  SHEET_COLORS,
  SHEET_INK,
  SHEET_MAX_CELLS,
  SHEET_MAX_TABS,
  SHEET_NAME_MAX,
  SHEET_TEXT_MAX,
  SHEET_WIDTH,
  type SheetCell,
  type SheetColor,
  type SheetTab,
  sheetValues,
  type Workbook,
} from "./sheet-model.js";

/*
 * Excel files in and out: what a spreadsheet here holds (values, formulas, looks, widths, frozen
 * rows), nothing else of the file (no charts, macros, links or pictures). A file is untrusted: its
 * parts are read by name and by size, its XML by a tokenizer that knows no entity but the plain five.
 */

/** The most one part may unpack to, and all that are read. */
const PART_MAX = 64 * 1024 * 1024;
const ALL_MAX = 128 * 1024 * 1024;
export const SHEET_FILE_MAX_BYTES = 20 * 1024 * 1024;
export const isSheetPath = (path: string): boolean => /\.(xlsx|xlsm|csv|tsv)$/i.test(path);

const COPY = {
  unreadable: "The file could not be read as an Excel workbook (.xlsx).",
  tooLarge: "The workbook is too large.",
} as const;

// ------------------------------------------------------------ XML

interface Tag {
  readonly name: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly kind: "open" | "close" | "alone";
  /** The text before it. */
  readonly before: string;
}
const plainText = (s: string): string =>
  !s.includes("&")
    ? s
    : s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi, (whole, hex?: string, dec?: string, name?: string) => {
        if (name !== undefined) return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[name.toLowerCase()] ?? whole;
        const code = hex === undefined ? Number(dec) : Number.parseInt(hex, 16);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
      });
/** Every tag in order, without its namespace prefix. */
function* tags(xml: string): Generator<Tag> {
  let at = 0;
  for (;;) {
    const open = xml.indexOf("<", at);
    if (open < 0) return;
    const before = xml.slice(at, open);
    if (xml.startsWith("<!--", open)) {
      const end = xml.indexOf("-->", open);
      if (end < 0) return;
      at = end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", open)) {
      const end = xml.indexOf("]]>", open);
      if (end < 0) return;
      yield { name: "#text", attrs: {}, kind: "alone", before: before + xml.slice(open + 9, end).replaceAll("&", "&amp;") };
      at = end + 3;
      continue;
    }
    const close = xml.indexOf(">", open);
    if (close < 0) return;
    at = close + 1;
    const inside = xml.slice(open + 1, close);
    if (inside.startsWith("?") || inside.startsWith("!")) continue;
    const kind = inside.startsWith("/") ? "close" : inside.endsWith("/") ? "alone" : "open";
    const body = kind === "close" ? inside.slice(1) : kind === "alone" ? inside.slice(0, -1) : inside;
    const space = body.search(/\s/);
    const full = space < 0 ? body : body.slice(0, space);
    const attrs: Record<string, string> = {};
    if (space >= 0) for (const m of body.slice(space).matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[m[1]!.replace(/^(?!r:)[\w.-]+:/, "")] = plainText(m[2] ?? m[3] ?? "");
    yield { name: full.slice(full.indexOf(":") + 1), attrs, kind, before };
  }
}

// ------------------------------------------------------------ reading

const DATE_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);
const formatOfCode = (id: number, code: string | undefined): CellFormat => {
  if (id === 49 || code === "@") return { kind: "text" };
  if (DATE_IDS.has(id)) return { kind: "date" };
  const known: Readonly<Record<number, CellFormat>> = { 1: { digits: 0 }, 2: { digits: 2 }, 3: { kind: "number", digits: 0 }, 4: { kind: "number", digits: 2 }, 9: { kind: "percent", digits: 0 }, 10: { kind: "percent", digits: 2 }, 37: { kind: "number", digits: 0 }, 38: { kind: "number", digits: 0 }, 39: { kind: "number", digits: 2 }, 40: { kind: "number", digits: 2 } };
  if (code === undefined) return known[id] ?? {};
  const first = code.split(";")[0]!;
  const symbol = /\[\$([^\]-]+)/.exec(first)?.[1] ?? /"([^"\s\d]{1,3})"/.exec(first)?.[1] ?? /[$€£¥₺₹]/.exec(first)?.[0];
  const bare = first.replace(/"[^"]*"|\[[^\]]*\]|\\./g, "");
  if (/[ymdhs]/i.test(bare) && !/[0#]/.test(bare)) return { kind: "date" };
  const digits = (/\.([0#]+)/.exec(bare)?.[1] ?? "").length;
  if (bare.includes("%")) return { kind: "percent", digits };
  if (!/[0#]/.test(bare)) return {};
  if (symbol !== undefined) return { kind: "currency", symbol: symbol.trim(), digits };
  return bare.includes(",") ? { kind: "number", digits } : { digits };
};
const channels = (hex: string): readonly [number, number, number] => [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as unknown as readonly [number, number, number];
/** The nearest of the colours here; black, white and what cannot be read are none. */
const nearest = (rgb: string | undefined): SheetColor | undefined => {
  if (rgb === undefined || !/^[0-9a-f]{6,8}$/i.test(rgb)) return undefined;
  const [r, g, b] = channels(rgb.slice(-6));
  const [high, low] = [Math.max(r, g, b), Math.min(r, g, b)];
  if (high - low < 14) return high < 60 || low > 245 ? undefined : "gray";
  const d = high - low;
  const hue = ((high === r ? ((g - b) / d + 6) % 6 : high === g ? (b - r) / d + 2 : (r - g) / d + 4) * 60 + 360) % 360;
  return hue < 15 || hue >= 345 ? "red" : hue < 42 ? "orange" : hue < 70 ? "yellow" : hue < 170 ? "green" : hue < 250 ? "blue" : hue < 290 ? "purple" : "pink";
};

const stylesOf = (xml: string): CellFormat[] => {
  const codes = new Map<number, string>();
  const fonts: CellFormat[] = [];
  const fills: (SheetColor | undefined)[] = [];
  const out: CellFormat[] = [];
  let area = "";
  let font: { bold?: boolean; italic?: boolean; color?: SheetColor } = {};
  let fill: SheetColor | undefined;
  let xf: CellFormat = {};
  const on = (t: Tag): boolean => t.attrs["val"] !== "0" && t.attrs["val"] !== "false";
  for (const t of tags(xml)) {
    if (["fonts", "fills", "cellXfs", "cellStyleXfs", "borders", "dxfs", "numFmts"].includes(t.name)) {
      area = t.kind === "open" ? t.name : "";
      continue;
    }
    const ends = t.kind !== "open";
    if (area === "numFmts" && t.name === "numFmt") codes.set(Number(t.attrs["numFmtId"]), t.attrs["formatCode"] ?? "");
    else if (area === "fonts") {
      if (t.name === "font") {
        if (t.kind !== "close") font = {};
        if (ends) fonts.push(font);
      } else if (t.kind === "close") continue;
      else if (t.name === "b") font.bold = on(t);
      else if (t.name === "i") font.italic = on(t);
      else if (t.name === "color") {
        const c = nearest(t.attrs["rgb"]);
        if (c !== undefined) font.color = c;
      }
    } else if (area === "fills") {
      if (t.name === "fill") {
        if (t.kind !== "close") fill = undefined;
        if (ends) fills.push(fill);
      } else if (t.name === "fgColor" && t.kind !== "close") fill = nearest(t.attrs["rgb"]);
    } else if (area === "cellXfs") {
      if (t.name === "xf") {
        if (t.kind !== "close") {
          const id = Number(t.attrs["numFmtId"] ?? 0);
          const f = fonts[Number(t.attrs["fontId"] ?? 0)] ?? {};
          const bg = fills[Number(t.attrs["fillId"] ?? 0)];
          xf = { ...formatOfCode(id, codes.get(id)), ...(f.bold ? { bold: true } : {}), ...(f.italic ? { italic: true } : {}), ...(f.color === undefined ? {} : { color: f.color }), ...(bg === undefined ? {} : { fill: bg }) };
        }
        if (ends) out.push(xf);
      } else if (t.name === "alignment" && t.kind !== "close") {
        const h = t.attrs["horizontal"];
        xf = { ...xf, ...(h === "left" || h === "center" || h === "right" ? { align: h } : {}), ...(t.attrs["wrapText"] === "1" || t.attrs["wrapText"] === "true" ? { wrap: true } : {}) };
      }
    }
  }
  return out;
};

const stringsOf = (xml: string): string[] => {
  const out: string[] = [];
  let text = "";
  let hidden = 0;
  for (const t of tags(xml)) {
    if (t.name === "si") {
      if (t.kind === "close" || t.kind === "alone") out.push(text);
      text = "";
    } else if (t.name === "rPh") hidden += t.kind === "open" ? 1 : t.kind === "close" ? -1 : 0;
    else if (hidden === 0 && ((t.name === "t" && t.kind === "close") || t.name === "#text")) text += plainText(t.before);
  }
  return out;
};

export interface ReadWorkbook {
  readonly book: Workbook;
  /** Formulas that cannot be worked out here: their last result is kept instead. */
  readonly asValues: number;
  /** Something did not fit (rows, columns, tabs or cells past the most). */
  readonly cut: boolean;
}

const sheetOf = (xml: string, id: string, name: string, strings: ReadonlyArray<string>, styles: ReadonlyArray<CellFormat>, shift: number, room: { cells: number; cut: boolean; asValues: number }): SheetTab => {
  const cells: Record<string, SheetCell> = {};
  const widths: Record<string, number> = {};
  const shared = new Map<string, { readonly formula: string; readonly row: number; readonly col: number }>();
  let frozen = 0;
  let cell: { ref: string; type: string; style: number } | null = null;
  let value = "";
  let formula = "";
  let share: { readonly si: string } | null = null;
  let row = -1;
  let col = -1;
  const done = (): void => {
    if (cell === null) return;
    const at = parseRef(cell.ref);
    const { cell: is } = { cell };
    cell = null;
    if (at === null) {
      room.cut = true;
      return;
    }
    if (share !== null) {
      const first = shared.get(share.si);
      if (formula !== "") shared.set(share.si, { formula: `=${formula}`, ...at });
      else if (first !== undefined) formula = shiftFormula(first.formula, at.row - first.row, at.col - first.col).slice(1);
    }
    const f = styles[is.style] ?? {};
    let v = "";
    if (is.type === "s") v = asText(strings[Number(value)] ?? "");
    else if (is.type === "str" || is.type === "inlineStr") v = asText(plainText(value));
    else if (is.type === "b") v = value.trim() === "1" ? "TRUE" : "FALSE";
    else if (is.type === "e") v = asText(plainText(value));
    else if (is.type === "d") v = plainText(value).slice(0, 10);
    else if (value.trim() !== "") {
      const n = Number(value);
      const day = f.kind === "date" ? n + shift : n;
      v = f.kind === "date" && Number.isInteger(day) && day > 0 && day < 2_900_000 ? dateOf(day).toISOString().slice(0, 10) : String(day);
    }
    const plain = formula.replaceAll(/_xlfn\.(?:_xlws\.)?|_xlws\./g, "");
    if (plain !== "") {
      if (isKnownFormula(`=${plain}`)) v = `=${plain}`;
      else room.asValues++;
    }
    const looks = Object.keys(f).length > 0;
    if (v === "" && f.fill === undefined) return;
    if (room.cells <= 0) {
      room.cut = true;
      return;
    }
    room.cells--;
    cells[refOf(at)] = { v: v.slice(0, SHEET_TEXT_MAX), ...(looks ? { f } : {}) };
  };
  for (const t of tags(xml)) {
    if (t.name === "row" && t.kind !== "close") {
      row = t.attrs["r"] === undefined ? row + 1 : Number(t.attrs["r"]) - 1;
      col = -1;
    } else if (t.name === "c") {
      if (t.kind !== "close") {
        const at = t.attrs["r"] === undefined ? { row, col: col + 1 } : parseRef(t.attrs["r"]);
        col = at?.col ?? SHEET_MAX_COLS;
        cell = { ref: t.attrs["r"] ?? refOf({ row, col }), type: t.attrs["t"] ?? "n", style: Number(t.attrs["s"] ?? 0) };
        value = "";
        formula = "";
        share = null;
      }
      if (t.kind !== "open") done();
    } else if (cell !== null && t.name === "f") {
      if (t.kind !== "close" && t.attrs["t"] === "shared") share = { si: t.attrs["si"] ?? "" };
      if (t.kind === "close") formula = plainText(t.before);
    } else if (cell !== null && t.kind === "close" && t.name === "v") value = t.before;
    else if (cell !== null && t.kind === "close" && t.name === "t") value += t.before;
    else if (t.name === "col" && t.kind !== "close" && t.attrs["width"] !== undefined) {
      const px = Math.max(SHEET_WIDTH.min, Math.min(SHEET_WIDTH.max, Math.round(Number(t.attrs["width"]) * 7 + 5)));
      const [from, to] = [Number(t.attrs["min"]) - 1, Number(t.attrs["max"]) - 1];
      // One width over the whole sheet is its default, not a column's own.
      if (from >= 0 && to - from < 100 && Number.isFinite(px)) for (let c = from; c <= to && c < SHEET_MAX_COLS; c++) widths[colName(c)] = px;
    } else if (t.name === "pane" && t.kind !== "close" && (t.attrs["state"] ?? "").startsWith("frozen")) frozen = Math.max(0, Math.min(20, Number(t.attrs["ySplit"] ?? 0) || 0));
  }
  return { id, name, cells, ...(Object.keys(widths).length === 0 ? {} : { widths }), ...(frozen === 0 ? {} : { frozen }) };
};

/** An .xlsx file's tabs; throws `EditRefused` for one that is none. */
export const readXlsx = (bytes: Uint8Array): ReadWorkbook => {
  if (bytes.byteLength > SHEET_FILE_MAX_BYTES) throw new EditRefused(COPY.tooLarge);
  let left = ALL_MAX;
  let parts: Record<string, Uint8Array>;
  try {
    parts = unzipSync(bytes, {
      filter: (f) => {
        if (!/^\/?xl\/(?:workbook\.xml|styles\.xml|sharedStrings\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml)$/i.test(f.name)) return false;
        left -= f.originalSize;
        if (f.originalSize > PART_MAX || left < 0) throw new EditRefused(COPY.tooLarge);
        return true;
      },
    });
  } catch (e) {
    throw e instanceof EditRefused ? e : new EditRefused(COPY.unreadable);
  }
  const byName = new Map(Object.entries(parts).map(([n, b]) => [n.replace(/^\//, "").toLowerCase(), b] as const));
  const part = (name: string): string | undefined => {
    const b = byName.get(name.toLowerCase());
    return b === undefined ? undefined : strFromU8(b);
  };
  const main = part("xl/workbook.xml");
  if (main === undefined) throw new EditRefused(COPY.unreadable);
  const targets = new Map<string, string>();
  for (const t of tags(part("xl/_rels/workbook.xml.rels") ?? "")) if (t.name === "Relationship" && t.kind !== "close") targets.set(t.attrs["Id"] ?? "", (t.attrs["Target"] ?? "").replace(/^\/?(?:xl\/)?/, ""));
  const strings = stringsOf(part("xl/sharedStrings.xml") ?? "");
  const styles = stylesOf(part("xl/styles.xml") ?? "");
  const room = { cells: SHEET_MAX_CELLS, cut: false, asValues: 0 };
  let shift = 0;
  const tabs: SheetTab[] = [];
  const names = new Set<string>();
  for (const t of tags(main)) {
    if (t.kind === "close") continue;
    if (t.name === "workbookPr" && (t.attrs["date1904"] === "1" || t.attrs["date1904"] === "true")) shift = 1462;
    if (t.name !== "sheet") continue;
    const xml = part(`xl/${targets.get(t.attrs["r:id"] ?? t.attrs["id"] ?? "") ?? `worksheets/sheet${tabs.length + 1}.xml`}`);
    // A chart's own sheet has no cells.
    if (xml === undefined) continue;
    if (tabs.length >= SHEET_MAX_TABS) {
      room.cut = true;
      break;
    }
    const base = (t.attrs["name"] ?? "").trim().slice(0, SHEET_NAME_MAX) || `Sheet ${tabs.length + 1}`;
    let name = base;
    for (let n = 2; names.has(name.toLowerCase()); n++) name = `${base.slice(0, SHEET_NAME_MAX - 4)} ${n}`;
    names.add(name.toLowerCase());
    tabs.push(sheetOf(xml, `sheet-${tabs.length + 1}`, name, strings, styles, shift, room));
  }
  if (tabs.length === 0) throw new EditRefused(COPY.unreadable);
  return { book: { tabs }, asValues: room.asValues, cut: room.cut };
};

/** A file's tabs, by its name: Excel, or text with commas or tabs. */
export const readSheetFile = (name: string, bytes: Uint8Array): ReadWorkbook => {
  if (/\.xls[xm]$/i.test(name)) return readXlsx(bytes);
  if (bytes.byteLength > SHEET_FILE_MAX_BYTES) throw new EditRefused(COPY.tooLarge);
  const rows = parseDelimited(new TextDecoder().decode(bytes), /\.tsv$/i.test(name) ? "\t" : undefined);
  const cells: Record<string, SheetCell> = {};
  let left = SHEET_MAX_CELLS;
  let cut = rows.length > SHEET_MAX_ROWS;
  rows.slice(0, SHEET_MAX_ROWS).forEach((r, row) => {
    if (r.length > SHEET_MAX_COLS) cut = true;
    r.slice(0, SHEET_MAX_COLS).forEach((v, col) => {
      if (v === "") return;
      if (left-- <= 0) cut = true;
      else cells[refOf({ row, col })] = { v: fromFile(v).slice(0, SHEET_TEXT_MAX) };
    });
  });
  const title = (name.split("/").at(-1) ?? name).replace(/\.\w+$/, "").replace(/[[\]:*?/\\!]+/g, " ").trim().slice(0, SHEET_NAME_MAX);
  return { book: { tabs: [{ id: "sheet-1", name: title === "" ? "Sheet 1" : title, cells }] }, asValues: 0, cut };
};

// ------------------------------------------------------------ writing

const xmlText = (s: string): string =>
  // Characters XML cannot hold are dropped.
  // oxlint-disable-next-line no-control-regex
  s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const RELS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG = "http://schemas.openxmlformats.org/package/2006";
const TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml";

const codeOf = (f: CellFormat): string | null => {
  const digits = (n: number): string => (n === 0 ? "" : `.${"0".repeat(n)}`);
  if (f.kind === "text") return "@";
  if (f.kind === "date") return "yyyy-mm-dd";
  if (f.kind === "percent") return `0${digits(f.digits ?? 2)}%`;
  if (f.kind === "currency") return `"${(f.symbol ?? "$").replaceAll('"', "")}"#,##0${digits(f.digits ?? 2)}`;
  if (f.kind === "number") return `#,##0${digits(f.digits ?? 0)}`;
  return f.digits === undefined ? null : `0${digits(f.digits)}`;
};
/** The light colour a fill has on white: its ink at a fifth. */
const onWhite = (hex: string): string =>
  channels(hex.slice(1))
    .map((c) => Math.round(255 - (255 - c) * 0.2).toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();

export const writeXlsx = (book: Workbook, nowMs = Date.now()): Uint8Array => {
  const values = sheetValues(book, nowMs);
  const looks = new Map<string, number>([["", 0]]);
  const formats: CellFormat[] = [{}];
  const styleOf = (f: CellFormat | undefined): number => {
    if (f === undefined) return 0;
    const key = JSON.stringify(f);
    let n = looks.get(key);
    if (n === undefined) {
      n = formats.length;
      looks.set(key, n);
      formats.push(f);
    }
    return n;
  };
  const valueXml = (v: CellValue): readonly [type: string, xml: string] =>
    v === null ? ["", ""] : v instanceof CellError ? [' t="e"', `<v>${v.code === "#CYCLE!" || v.code === "#ERROR!" ? "#VALUE!" : v.code}</v>`] : typeof v === "boolean" ? [' t="b"', `<v>${v ? 1 : 0}</v>`] : typeof v === "number" ? ["", `<v>${v}</v>`] : [' t="str"', `<v>${xmlText(v)}</v>`];
  const sheets = book.tabs.map((tab) => {
    const rows = new Map<number, { readonly col: number; readonly ref: string; readonly cell: SheetCell }[]>();
    for (const [ref, cell] of Object.entries(tab.cells)) {
      const at = parseRef(ref);
      if (at === null) continue;
      const row = rows.get(at.row) ?? [];
      row.push({ col: at.col, ref, cell });
      rows.set(at.row, row);
    }
    const data = [...rows]
      .sort(([a], [b]) => a - b)
      .map(([row, list]) => {
        const cells = list
          .sort((a, b) => a.col - b.col)
          .map(({ col, ref, cell }) => {
            const isDate = cell.f?.kind === undefined && /^\d{4}-\d{1,2}-\d{1,2}$/.test(cell.v.trim());
            const isPercent = cell.f?.kind === undefined && !cell.v.startsWith("=") && cell.v.trim().endsWith("%");
            const v = cellValue(values, tab, { row, col });
            const s = styleOf(typeof v !== "number" ? cell.f : isDate ? { ...cell.f, kind: "date" } : isPercent ? { ...cell.f, kind: "percent" } : cell.f);
            const style = s === 0 ? "" : ` s="${s}"`;
            const [type, xml] = valueXml(v);
            if (cell.v.startsWith("=")) return `<c r="${ref}"${style}${type}><f>${xmlText(cell.v.slice(1))}</f>${xml}</c>`;
            return typeof v === "string" ? `<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${xmlText(v)}</t></is></c>` : `<c r="${ref}"${style}${type}>${xml}</c>`;
          })
          .join("");
        return `<row r="${row + 1}">${cells}</row>`;
      })
      .join("");
    const cols = Object.entries(tab.widths ?? {})
      .map(([c, w]) => [colOf(c) + 1, w] as const)
      .sort(([a], [b]) => a - b)
      .map(([n, w]) => `<col min="${n}" max="${n}" width="${((w - 5) / 7).toFixed(2)}" customWidth="1"/>`)
      .join("");
    const view = tab.frozen === undefined ? "" : `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${tab.frozen}" topLeftCell="A${tab.frozen + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`;
    return `${HEAD}<worksheet xmlns="${MAIN}">${view}${cols === "" ? "" : `<cols>${cols}</cols>`}<sheetData>${data}</sheetData></worksheet>`;
  });
  const names = new Set<string>();
  // Excel's own limit is 31 characters.
  const sheetNames = book.tabs.map((t) => {
    let name = t.name.slice(0, 31);
    for (let n = 2; names.has(name.toLowerCase()); n++) name = `${t.name.slice(0, 28)} ${n}`;
    names.add(name.toLowerCase());
    return name;
  });
  const codes = [...new Set(formats.map(codeOf).filter((c) => c !== null))];
  const fontXml = (f: CellFormat): string => `<font>${f.bold ? "<b/>" : ""}${f.italic ? "<i/>" : ""}<sz val="11"/>${f.color === undefined ? "" : `<color rgb="FF${SHEET_INK[f.color].text.slice(1).toUpperCase()}"/>`}<name val="Calibri"/></font>`;
  const fonts = [...new Set(formats.map(fontXml))];
  const xfs = formats
    .map((f) => {
      const code = codeOf(f);
      const align = f.align === undefined && f.wrap === undefined ? "" : `<alignment${f.align === undefined ? "" : ` horizontal="${f.align}"`}${f.wrap ? ' wrapText="1"' : ""}/>`;
      return `<xf numFmtId="${code === null ? 0 : 164 + codes.indexOf(code)}" fontId="${fonts.indexOf(fontXml(f))}" fillId="${f.fill === undefined ? 0 : 2 + SHEET_COLORS.indexOf(f.fill)}" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"${align === "" ? "/>" : ` applyAlignment="1">${align}</xf>`}`;
    })
    .join("");
  const fills = SHEET_COLORS.map((c) => `<fill><patternFill patternType="solid"><fgColor rgb="FF${onWhite(SHEET_INK[c].text)}"/></patternFill></fill>`).join("");
  const styles = `${HEAD}<styleSheet xmlns="${MAIN}">${codes.length === 0 ? "" : `<numFmts count="${codes.length}">${codes.map((c, i) => `<numFmt numFmtId="${164 + i}" formatCode="${xmlText(c)}"/>`).join("")}</numFmts>`}<fonts count="${fonts.length}">${fonts.join("")}</fonts><fills count="${2 + SHEET_COLORS.length}"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${fills}</fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${formats.length}">${xfs}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  const files: Record<string, string> = {
    "[Content_Types].xml": `${HEAD}<Types xmlns="${PKG}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${TYPE}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${TYPE}.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${TYPE}.worksheet+xml"/>`).join("")}</Types>`,
    "_rels/.rels": `${HEAD}<Relationships xmlns="${PKG}/relationships"><Relationship Id="rId1" Type="${RELS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    // Worked out again as it opens: a function may differ in a detail there.
    "xl/workbook.xml": `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${RELS}"><sheets>${sheetNames.map((n, i) => `<sheet name="${xmlText(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets><calcPr calcId="0" fullCalcOnLoad="1"/></workbook>`,
    "xl/_rels/workbook.xml.rels": `${HEAD}<Relationships xmlns="${PKG}/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${RELS}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${sheets.length + 1}" Type="${RELS}/styles" Target="styles.xml"/></Relationships>`,
    "xl/styles.xml": styles,
    ...Object.fromEntries(sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, s])),
  };
  return zipSync(Object.fromEntries(Object.entries(files).map(([n, t]) => [n, strToU8(t)])), { level: 6 });
};
