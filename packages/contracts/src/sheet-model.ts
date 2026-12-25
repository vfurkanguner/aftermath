import { Schema } from "effect";
import { EditRefused, freshId } from "./doc-edit.js";
import { type CellAt, CellError, type CellRange, type CellValue, colName, colOf, dateSerial, dateOf, formatNumber, literal, makeEvaluator, mapRefs, parseRange, parseRef, refOf, SHEET_MAX_COLS, SHEET_MAX_ROWS, shiftFormula } from "./sheet-formula.js";

/*
 * A spreadsheet: tabs of cells, stored as `sheet.json`. A cell holds what was typed (a number, a
 * date, text or a formula) and how it is shown; values are worked out from that, on both sides, by
 * `sheet-formula.ts`. The owner and the agents change it with the same edits. Browser-safe and pure.
 */

export const SHEET_FILE = "sheet.json";
export const SHEET_EDITS_MAX = 100;
export const SHEET_MAX_TABS = 50;
export const SHEET_MAX_CELLS = 200_000;
export const SHEET_TEXT_MAX = 8000;
export const SHEET_NAME_MAX = 60;
export const SHEET_WIDTH = { min: 24, max: 800, default: 104 } as const;
/** The least a grid shows, whatever it holds. */
export const SHEET_ROOM = { rows: 100, cols: 26 } as const;

export const SHEET_KINDS = ["number", "currency", "percent", "date", "text"] as const;
export const SHEET_COLORS = ["gray", "red", "orange", "yellow", "green", "blue", "purple", "pink"] as const;
export type SheetColor = (typeof SHEET_COLORS)[number];
export const CellFormat = Schema.Struct({
  kind: Schema.optionalKey(Schema.Literals(SHEET_KINDS)),
  digits: Schema.optionalKey(Schema.Number),
  /** Before a currency's number. */
  symbol: Schema.optionalKey(Schema.String),
  bold: Schema.optionalKey(Schema.Boolean),
  italic: Schema.optionalKey(Schema.Boolean),
  align: Schema.optionalKey(Schema.Literals(["left", "center", "right"])),
  color: Schema.optionalKey(Schema.Literals(SHEET_COLORS)),
  fill: Schema.optionalKey(Schema.Literals(SHEET_COLORS)),
  wrap: Schema.optionalKey(Schema.Boolean),
});
export type CellFormat = typeof CellFormat.Type;
export const FORMAT_KEYS = ["kind", "digits", "symbol", "bold", "italic", "align", "color", "fill", "wrap"] as const;

/** `v`: as typed; empty when only its look is set. */
export const SheetCell = Schema.Struct({ v: Schema.String, f: Schema.optionalKey(CellFormat) });
export type SheetCell = typeof SheetCell.Type;
export const SheetTab = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** By reference: `B12`. */
  cells: Schema.Record(Schema.String, SheetCell),
  /** Columns' widths in pixels, by letter. */
  widths: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
  /** Rows at the top that stay in view. */
  frozen: Schema.optionalKey(Schema.Number),
});
export type SheetTab = typeof SheetTab.Type;
export const Workbook = Schema.Struct({ tabs: Schema.Array(SheetTab) });
export type Workbook = typeof Workbook.Type;
export const EMPTY_WORKBOOK: Workbook = { tabs: [{ id: "sheet-1", name: "Sheet 1", cells: {} }] };

/** A change to one cell: what is left out stays; null takes it away. */
const CellChange = Schema.Struct({ v: Schema.optionalKey(Schema.String), f: Schema.optionalKey(Schema.NullOr(CellFormat)) });
export type CellChange = typeof CellChange.Type;
export const SheetEdit = Schema.Union([
  Schema.Struct({ do: Schema.Literal("cells"), tab: Schema.String, cells: Schema.Record(Schema.String, CellChange) }),
  /** `count` rows or columns put in before `at` (from 0), or, below 0, taken out from there on. Formulas follow. */
  Schema.Struct({ do: Schema.Literals(["rows", "cols"]), tab: Schema.String, at: Schema.Number, count: Schema.Number }),
  Schema.Struct({ do: Schema.Literal("tab"), tab: Schema.String, name: Schema.optionalKey(Schema.String), widths: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.Number))), frozen: Schema.optionalKey(Schema.Number), at: Schema.optionalKey(Schema.Number) }),
  Schema.Struct({ do: Schema.Literal("add-tab"), tab: SheetTab, at: Schema.optionalKey(Schema.Number) }),
  Schema.Struct({ do: Schema.Literal("remove-tab"), tab: Schema.String }),
]);
export type SheetEdit = typeof SheetEdit.Type;

const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
/** A tab by its id or its name. */
export const tabOf = (book: Workbook, tab: string): SheetTab | undefined => book.tabs.find((t) => t.id === tab) ?? book.tabs.find((t) => sameName(t.name, tab));
const needTab = (book: Workbook, tab: string): SheetTab => {
  const t = tabOf(book, tab);
  if (t === undefined) throw new EditRefused(`There is no tab "${tab}". Tabs: ${book.tabs.map((x) => x.name).join(", ")}.`);
  return t;
};
const cleanName = (book: Workbook, name: string, own?: string): string => {
  const n = Array.from(name.replace(/[[\]:*?/\\!]+/g, " ").replace(/\s+/g, " ").trim()).slice(0, SHEET_NAME_MAX).join("");
  if (n === "") throw new EditRefused("A tab needs a name.");
  if (book.tabs.some((t) => t.id !== own && sameName(t.name, n))) throw new EditRefused(`There is a tab "${n}" already.`);
  return n;
};

/** How far the cells of a tab go. */
export const sizeOf = (tab: Pick<SheetTab, "cells">): { readonly rows: number; readonly cols: number } => {
  let rows = 0;
  let cols = 0;
  for (const ref of Object.keys(tab.cells)) {
    const at = parseRef(ref);
    if (at === null) continue;
    rows = Math.max(rows, at.row + 1);
    cols = Math.max(cols, at.col + 1);
  }
  return { rows, cols };
};

/** A look with only what says something; undefined for none. */
const cleanFormat = (f: CellFormat | null | undefined): CellFormat | undefined => {
  if (f === undefined || f === null) return undefined;
  const out = Object.fromEntries(FORMAT_KEYS.filter((k) => f[k] !== undefined && f[k] !== false && f[k] !== "").map((k) => [k, k === "digits" ? Math.max(0, Math.min(10, Math.trunc(f.digits!))) : k === "symbol" ? f.symbol!.slice(0, 4) : f[k]]));
  return Object.keys(out).length === 0 ? undefined : out;
};
const cleanCell = (v: string, f: CellFormat | undefined): SheetCell | null => {
  if (v.length > SHEET_TEXT_MAX) throw new EditRefused(`A cell holds at most ${SHEET_TEXT_MAX} characters.`);
  return v === "" && f === undefined ? null : { v, ...(f === undefined ? {} : { f }) };
};

/** A tab's cells after rows or columns came or went, and its formulas (and others' that point there) with them. */
const shifted = (book: Workbook, tab: SheetTab, axis: "rows" | "cols", at: number, count: number): Workbook => {
  const move = (n: number): number | null => (n < at ? n : count >= 0 ? n + count : n < at - count ? null : n + count);
  const max = axis === "rows" ? SHEET_MAX_ROWS : SHEET_MAX_COLS;
  const cells: Record<string, SheetCell> = {};
  for (const [ref, cell] of Object.entries(tab.cells)) {
    const p = parseRef(ref)!;
    const n = move(axis === "rows" ? p.row : p.col);
    if (n === null) continue;
    if (n >= max) throw new EditRefused(`A tab holds at most ${SHEET_MAX_ROWS} rows and ${SHEET_MAX_COLS} columns.`);
    cells[refOf(axis === "rows" ? { row: n, col: p.col } : { row: p.row, col: n })] = cell;
  }
  const part = (text: string, how: (n: number) => number | null): string | null => {
    const m = /^(\$?[A-Za-z]{0,3})(\$?)(\d*)$/.exec(text)!;
    if (axis === "rows") {
      if (m[3] === "") return text;
      const n = how(Number(m[3]) - 1);
      return n === null ? null : `${m[1]}${m[2]}${n + 1}`;
    }
    const letters = m[1]!.replace("$", "");
    if (letters === "") return text;
    const n = how(colOf(letters));
    return n === null ? null : `${m[1]!.startsWith("$") ? "$" : ""}${colName(n)}${m[2]}${m[3]}`;
  };
  const moved = (ref: string): string | null => {
    const [a = "", b] = ref.split(":");
    if (b === undefined) return part(a, move);
    // A range that loses one end keeps what is left of it.
    const start = part(a, (n) => move(n) ?? at);
    const end = part(b, (n) => move(n) ?? at - 1);
    const both = start === null || end === null ? null : `${start}:${end}`;
    const has = both === null ? null : parseRange(both, { rows: SHEET_MAX_ROWS, cols: SHEET_MAX_COLS });
    const gone = part(a, move) === null && part(b, move) === null;
    return has === null || gone ? null : both;
  };
  const widths =
    axis === "rows" || tab.widths === undefined
      ? tab.widths
      : Object.fromEntries(
          Object.entries(tab.widths).flatMap(([c, w]) => {
            const n = move(colOf(c));
            return n === null ? [] : [[colName(n), w]];
          }),
        );
  const next: SheetTab = { ...tab, cells, ...(widths === undefined ? {} : { widths }) };
  return {
    tabs: book.tabs.map((t) => {
      const own = t.id === tab.id ? next : t;
      return withFormulas(own, (v) => mapRefs(v, (ref, sheet) => ((sheet === undefined ? t.id === tab.id : sameName(sheet, tab.name)) ? moved(ref) : ref)));
    }),
  };
};
const withFormulas = (tab: SheetTab, change: (v: string) => string): SheetTab => {
  let cells: Record<string, SheetCell> | null = null;
  for (const [ref, c] of Object.entries(tab.cells)) {
    if (!c.v.startsWith("=")) continue;
    const v = change(c.v);
    if (v !== c.v) (cells ??= { ...tab.cells })[ref] = { ...c, v };
  }
  return cells === null ? tab : { ...tab, cells };
};
/** A sheet's name as a formula writes it. */
export const sheetWord = (name: string): string => (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) && parseRef(name) === null ? name : `'${name.replaceAll("'", "''")}'`);
const renamedIn = (formula: string, from: string, to: string): string =>
  // Not inside text in quotes.
  formula.replace(/"(?:[^"]|"")*"|'((?:[^']|'')+)'!|([A-Za-z_][\w.]*)!/g, (whole, quoted?: string, bare?: string) => {
    const name = quoted?.replaceAll("''", "'") ?? bare;
    return name !== undefined && sameName(name, from) ? `${sheetWord(to)}!` : whole;
  });

const placed = <T>(all: ReadonlyArray<T>, one: T, at: number | undefined): T[] => {
  const out = [...all];
  out.splice(at === undefined ? out.length : Math.max(0, Math.min(out.length, Math.trunc(at))), 0, one);
  return out;
};

/** The book after the edits, all of them or (thrown `EditRefused`) none. */
export const applySheetEdits = (start: Workbook, edits: ReadonlyArray<SheetEdit>): Workbook => {
  let book = start;
  const put = (tab: SheetTab): void => {
    book = { tabs: book.tabs.map((t) => (t.id === tab.id ? tab : t)) };
  };
  for (const e of edits) {
    if (e.do === "add-tab") {
      if (book.tabs.length >= SHEET_MAX_TABS) throw new EditRefused(`A spreadsheet has at most ${SHEET_MAX_TABS} tabs.`);
      if (book.tabs.some((t) => t.id === e.tab.id)) throw new EditRefused(`There is a tab with the id "${e.tab.id}" already.`);
      const bad = Object.keys(e.tab.cells).find((r) => parseRef(r) === null);
      if (bad !== undefined) throw new EditRefused(`"${bad}" is not a cell.`);
      book = { tabs: placed(book.tabs, { ...e.tab, name: cleanName(book, e.tab.name) }, e.at) };
      continue;
    }
    const tab = needTab(book, e.tab);
    if (e.do === "remove-tab") {
      if (book.tabs.length === 1) throw new EditRefused("The last tab stays.");
      book = { tabs: book.tabs.filter((t) => t.id !== tab.id) };
    } else if (e.do === "tab") {
      if (e.name !== undefined && e.name !== tab.name) {
        const name = cleanName(book, e.name, tab.id);
        book = { tabs: book.tabs.map((t) => withFormulas(t, (v) => renamedIn(v, tab.name, name))) };
        put({ ...needTab(book, tab.id), name });
      }
      const now = needTab(book, tab.id);
      const widths = Object.fromEntries(Object.entries({ ...now.widths, ...e.widths }).flatMap(([c, w]) => (w === null || !/^[A-Z]{1,3}$/.test(c) || colOf(c) >= SHEET_MAX_COLS ? [] : [[c, Math.max(SHEET_WIDTH.min, Math.min(SHEET_WIDTH.max, Math.round(w)))]])));
      const frozen = Math.max(0, Math.min(20, Math.trunc(e.frozen ?? now.frozen ?? 0)));
      const { widths: _, frozen: __, ...rest } = now;
      put({ ...rest, ...(Object.keys(widths).length === 0 ? {} : { widths }), ...(frozen === 0 ? {} : { frozen }) });
      if (e.at !== undefined) book = { tabs: placed(book.tabs.filter((t) => t.id !== tab.id), needTab(book, tab.id), e.at) };
    } else if (e.do === "cells") {
      const cells: Record<string, SheetCell> = { ...tab.cells };
      for (const [raw, change] of Object.entries(e.cells)) {
        const at = parseRef(raw);
        if (at === null) throw new EditRefused(`"${raw}" is not a cell of a sheet of ${SHEET_MAX_ROWS} rows and ${SHEET_MAX_COLS} columns.`);
        const ref = refOf(at);
        const old = cells[ref];
        const next = cleanCell(change.v ?? old?.v ?? "", change.f === undefined ? old?.f : cleanFormat(change.f));
        if (next === null) delete cells[ref];
        else cells[ref] = next;
      }
      put({ ...tab, cells });
    } else {
      if (!Number.isInteger(e.at) || !Number.isInteger(e.count) || e.at < 0 || e.count === 0) throw new EditRefused("at must be a row or column there is, and count not 0.");
      book = shifted(book, tab, e.do, e.at, e.count);
    }
  }
  if (book.tabs.reduce((n, t) => n + Object.keys(t.cells).length, 0) > SHEET_MAX_CELLS) throw new EditRefused(`A spreadsheet holds at most ${SHEET_MAX_CELLS} filled cells.`);
  return book;
};

const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);
/** The edits that make `to` of `from` (undo). */
export const sheetDiff = (from: Workbook, to: Workbook): SheetEdit[] => {
  const edits: SheetEdit[] = [];
  const kept = new Set(from.tabs.map((t) => t.id));
  const stays = new Set(to.tabs.map((t) => t.id));
  // Added before others go: one tab always stays.
  to.tabs.forEach((t, at) => {
    if (!kept.has(t.id)) edits.push({ do: "add-tab", tab: t, at });
  });
  for (const t of from.tabs) if (!stays.has(t.id)) edits.push({ do: "remove-tab", tab: t.id });
  to.tabs.forEach((t) => {
    const old = from.tabs.find((o) => o.id === t.id);
    if (old === undefined || old === t) return;
    if (old.name !== t.name || !same(old.widths, t.widths) || old.frozen !== t.frozen) {
      edits.push({ do: "tab", tab: t.id, name: t.name, frozen: t.frozen ?? 0, widths: { ...Object.fromEntries(Object.keys(old.widths ?? {}).map((c) => [c, null])), ...t.widths } });
    }
  });
  const order = (b: Workbook, ids: ReadonlySet<string>): string => b.tabs.filter((t) => ids.has(t.id)).map((t) => t.id).join(" ");
  if (order(from, stays) !== order(to, kept)) to.tabs.forEach((t, at) => edits.push({ do: "tab", tab: t.id, at }));
  const renamed = from.tabs.some((o) => to.tabs.find((n) => n.id === o.id)?.name !== o.name);
  // After the names: renaming a tab changes formulas, which are set here as they were.
  for (const t of to.tabs) {
    const old = from.tabs.find((o) => o.id === t.id);
    if (old === undefined || (old.cells === t.cells && !renamed)) continue;
    const cells: Record<string, CellChange> = {};
    for (const ref of new Set([...Object.keys(old.cells), ...Object.keys(t.cells)])) {
      const [a, b] = [old.cells[ref], t.cells[ref]];
      if (!same(a, b) || (renamed && b?.v.startsWith("=") === true)) cells[ref] = { v: b?.v ?? "", f: b?.f ?? null };
    }
    if (Object.keys(cells).length > 0) edits.push({ do: "cells", tab: t.id, cells });
  }
  return edits;
};

export const parseWorkbook = (text: string): Workbook => {
  if (text === "") return EMPTY_WORKBOOK;
  const book = Schema.decodeUnknownOption(Schema.fromJsonString(Workbook))(text);
  if (book._tag === "None" || book.value.tabs.length === 0) throw new EditRefused("sheet.json could not be read.");
  return book.value;
};
export const workbookText = (book: Workbook): string => `${JSON.stringify(book)}\n`;
export const newTab = (book: Workbook, name?: string): SheetTab => {
  let n = book.tabs.length + 1;
  while (book.tabs.some((t) => sameName(t.name, `Sheet ${n}`))) n++;
  const title = name ?? `Sheet ${n}`;
  return { id: freshId(title, new Set(book.tabs.map((t) => t.id))), name: title, cells: {} };
};

// ------------------------------------------------------------ values

export type SheetValues = (tab: string, at: CellAt) => CellValue;
/** The values of a book as it is; `nowMs`: the clock, for TODAY and NOW. */
export const sheetValues = (book: Workbook, nowMs = Date.now()): SheetValues => {
  const byId = new Map(book.tabs.map((t) => [t.id, t] as const));
  const sizes = new Map<string, ReturnType<typeof sizeOf>>();
  const d = new Date(nowMs);
  const now = dateNumber(d.getFullYear(), d.getMonth(), d.getDate()) + (d.getHours() * 60 + d.getMinutes()) / 1440;
  return makeEvaluator({
    sheet: (name) => book.tabs.find((t) => sameName(t.name, name))?.id,
    raw: (tab, at) => byId.get(tab)?.cells[refOf(at)]?.v ?? "",
    size: (tab) => {
      let s = sizes.get(tab);
      if (s === undefined) sizes.set(tab, (s = sizeOf(byId.get(tab) ?? { cells: {} })));
      return s;
    },
    now: () => now,
  });
};
const dateNumber = (y: number, m: number, d: number): number => dateSerial(`${String(y).padStart(4, "0")}-${m + 1}-${d}`) ?? 0;

/** A number without the noise of its last digits: 0.1 + 0.2 is 0.3. */
const plain = (n: number): string => {
  const s = String(Number(n.toPrecision(12)));
  return s;
};
export interface ShownCell {
  readonly text: string;
  /** Numbers and dates stand at the right, TRUE and FALSE in the middle, unless the cell says otherwise. */
  readonly align: "left" | "center" | "right";
  readonly error: boolean;
}
export const showValue = (value: CellValue, cell: SheetCell | undefined): ShownCell => {
  const f = cell?.f;
  const shown = (text: string, align: ShownCell["align"], error = false): ShownCell => ({ text, align: f?.align ?? align, error });
  if (value instanceof CellError) return shown(value.code, "center", true);
  if (value === null) return shown("", "left");
  if (typeof value === "boolean") return shown(value ? "TRUE" : "FALSE", "center");
  if (typeof value === "string") return shown(value, "left");
  const raw = cell?.v ?? "";
  if (f?.kind === "text") return shown(raw.startsWith("=") ? plain(value) : raw, "left");
  if (f?.kind === "date" || (f?.kind === undefined && dateSerial(raw) !== null)) return shown(Math.abs(value) > 3_000_000 ? plain(value) : dateOf(value).toISOString().slice(0, 10), "right");
  if (f?.kind === "percent" || (f?.kind === undefined && raw.trim().endsWith("%") && !raw.startsWith("="))) return shown(`${formatNumber(value * 100, f?.digits ?? (Number.isInteger(Number((value * 100).toPrecision(12))) ? 0 : 2), false)}%`, "right");
  if (f?.kind === "currency") {
    const n = formatNumber(value, f.digits ?? 2, true);
    return shown(n.startsWith("-") ? `-${f.symbol ?? "$"}${n.slice(1)}` : `${f.symbol ?? "$"}${n}`, "right");
  }
  if (f?.kind === "number") return shown(formatNumber(value, f.digits ?? (Number.isInteger(value) ? 0 : 2), true), "right");
  return shown(f?.digits === undefined ? plain(value) : formatNumber(value, f.digits, false), "right");
};
/** The cell as text formats keep it: numbers stay numbers unless the cell says text. */
export const cellValue = (values: SheetValues, tab: SheetTab, at: CellAt): CellValue => {
  const cell = tab.cells[refOf(at)];
  return cell === undefined ? null : cell.f?.kind === "text" && !cell.v.startsWith("=") ? cell.v : values(tab.id, at);
};
export const showCell = (values: SheetValues, tab: SheetTab, at: CellAt): ShownCell => showValue(cellValue(values, tab, at), tab.cells[refOf(at)]);

// ------------------------------------------------------------ whole ranges

export const eachIn = (r: CellRange): CellAt[] => {
  const out: CellAt[] = [];
  for (let row = r.from.row; row <= r.to.row; row++) for (let col = r.from.col; col <= r.to.col; col++) out.push({ row, col });
  return out;
};
/** Rows of values from a corner; `null` leaves a cell as it is. */
export const cellsFrom = (corner: CellAt, rows: ReadonlyArray<ReadonlyArray<string | null>>): Record<string, CellChange> => {
  const cells: Record<string, CellChange> = {};
  rows.forEach((r, i) =>
    r.forEach((v, j) => {
      if (v !== null) cells[refOf({ row: corner.row + i, col: corner.col + j })] = { v };
    }),
  );
  return cells;
};
/** A look put over the cells of a range; a key set to null goes. */
export const formatted = (tab: SheetTab, range: CellRange, change: { readonly [K in keyof CellFormat]?: CellFormat[K] | null }): Record<string, CellChange> =>
  Object.fromEntries(
    eachIn(range).map((at) => {
      const ref = refOf(at);
      return [ref, { f: Object.fromEntries(Object.entries({ ...tab.cells[ref]?.f, ...change }).filter(([, v]) => v !== null)) as CellFormat }];
    }),
  );
/** The rows of a range in another order: numbers, then text, then empty ones, whichever way; formulas move with their rows. */
export const sortedCells = (values: SheetValues, tab: SheetTab, range: CellRange, by: ReadonlyArray<{ readonly col: number; readonly desc: boolean }>): Record<string, CellChange> => {
  const rows = Array.from({ length: range.to.row - range.from.row + 1 }, (_, i) => range.from.row + i);
  const rank = (v: CellValue): number => (typeof v === "number" ? 0 : typeof v === "string" && v !== "" ? 1 : typeof v === "boolean" ? 2 : v instanceof CellError ? 3 : 4);
  const order = [...rows].sort((a, b) => {
    for (const { col, desc } of by) {
      const [x, y] = [values(tab.id, { row: a, col }), values(tab.id, { row: b, col })];
      const [p, q] = [rank(x), rank(y)];
      if (p !== q) return p >= 3 || q >= 3 ? p - q : desc ? q - p : p - q;
      const c = typeof x === "number" && typeof y === "number" ? x - y : typeof x === "string" && typeof y === "string" ? x.localeCompare(y, "en", { sensitivity: "base", numeric: true }) : Number(x === true) - Number(y === true);
      if (c !== 0) return desc ? -c : c;
    }
    return a - b;
  });
  const cells: Record<string, CellChange> = {};
  order.forEach((from, i) => {
    const row = rows[i]!;
    if (row === from) return;
    for (let col = range.from.col; col <= range.to.col; col++) {
      const cell = tab.cells[refOf({ row: from, col })];
      cells[refOf({ row, col })] = { v: cell === undefined ? "" : cell.v.startsWith("=") ? shiftFormula(cell.v, row - from, 0) : cell.v, f: cell?.f ?? null };
    }
  });
  return cells;
};
/** The cells of `from` repeated over `to`, as dragging the corner does: formulas move along, 1 and 2 go on as 3. */
export const filledCells = (tab: SheetTab, from: CellRange, to: CellRange): Record<string, CellChange> => {
  const cells: Record<string, CellChange> = {};
  const h = from.to.row - from.from.row + 1;
  const w = from.to.col - from.from.col + 1;
  const down = to.from.row < from.from.row || to.to.row > from.to.row;
  const cellAt = (row: number, col: number): SheetCell | undefined => tab.cells[refOf({ row, col })];
  /** The step of a run of two or more numbers or dates in the line a cell is in; null: it repeats. */
  const stepOf = (at: CellAt): { readonly start: number; readonly step: number; readonly date: boolean } | null => {
    const n = down ? h : w;
    if (n < 2) return null;
    const line = Array.from({ length: n }, (_, i) => (down ? cellAt(from.from.row + i, at.col) : cellAt(at.row, from.from.col + i))?.v ?? "");
    const nums = line.map(literal);
    if (nums.some((v, i) => typeof v !== "number" || line[i]!.startsWith("="))) return null;
    const step = (nums[1] as number) - (nums[0] as number);
    return nums.every((v, i) => Math.abs((v as number) - (nums[0] as number) - step * i) < 1e-9) ? { start: nums[0] as number, step, date: dateSerial(line[0]!) !== null } : null;
  };
  for (const at of eachIn(to)) {
    if (at.row >= from.from.row && at.row <= from.to.row && at.col >= from.from.col && at.col <= from.to.col) continue;
    const mod = (n: number, m: number): number => ((n % m) + m) % m;
    const src = { row: from.from.row + mod(at.row - from.from.row, h), col: from.from.col + mod(at.col - from.from.col, w) };
    const cell = cellAt(src.row, src.col);
    const run = stepOf(down ? { row: src.row, col: src.col } : src);
    const n = down ? at.row - from.from.row : at.col - from.from.col;
    const v = cell === undefined ? "" : run !== null ? (run.date ? dateOf(run.start + run.step * n).toISOString().slice(0, 10) : plain(run.start + run.step * n)) : cell.v.startsWith("=") ? shiftFormula(cell.v, at.row - src.row, at.col - src.col) : cell.v;
    cells[refOf(at)] = { v, f: cell?.f ?? null };
  }
  return cells;
};

// ------------------------------------------------------------ text formats

/** Rows of a CSV or TSV text, with quotes and line breaks in them. */
export const parseDelimited = (source: string, delimiter?: string): string[][] => {
  const text = source.replace(/^\uFEFF/, "");
  const first = text.split(/\r?\n/, 1)[0] ?? "";
  const by = delimiter ?? [",", "\t", ";"].map((d) => [d, first.split(d).length] as const).reduce((a, b) => (b[1] > a[1] ? b : a))[0];
  const rows: string[][] = [[]];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === by) {
      rows.at(-1)!.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      rows.at(-1)!.push(cell);
      rows.push([]);
      cell = "";
    } else cell += c;
  }
  if (cell !== "" || rows.at(-1)!.length > 0) rows.at(-1)!.push(cell);
  else rows.pop();
  return rows;
};
export const delimited = (rows: ReadonlyArray<ReadonlyArray<string>>, by: "," | "\t"): string => rows.map((r) => r.map((c) => (c.includes(by) || /["\n\r]/.test(c) ? `"${c.replaceAll('"', '""')}"` : c)).join(by)).join("\n");
/** Text from a file, as it is: a line that begins with `=` in a CSV is text, not a formula to run. */
export const fromFile = (v: string): string => (v.startsWith("=") || v.startsWith("'") ? `'${v}` : v);
/** A text that stays the text it is: one that would be read as a number, a date or a formula gets a `'`. */
export const asText = (v: string): string => (v !== "" && (v.startsWith("=") || literal(v) !== v) ? `'${v}` : v);
/** What a tab shows, row by row. */
export const shownRows = (values: SheetValues, tab: SheetTab, range?: CellRange): string[][] => {
  const { rows, cols } = sizeOf(tab);
  const r = range ?? { from: { row: 0, col: 0 }, to: { row: rows - 1, col: cols - 1 } };
  return Array.from({ length: r.to.row - r.from.row + 1 }, (_, i) => Array.from({ length: r.to.col - r.from.col + 1 }, (__, j) => showCell(values, tab, { row: r.from.row + i, col: r.from.col + j }).text));
};

// ------------------------------------------------------------ the page a share shows

export const SHEET_INK: Readonly<Record<SheetColor, { readonly text: string; readonly fill: string }>> = {
  gray: { text: "#8a9199", fill: "#8a919933" },
  red: { text: "#e5544a", fill: "#e5544a33" },
  orange: { text: "#e8842c", fill: "#e8842c33" },
  yellow: { text: "#c79a0c", fill: "#d1a41038" },
  green: { text: "#46a35b", fill: "#46a35b33" },
  blue: { text: "#3f86e8", fill: "#3f86e833" },
  purple: { text: "#8a66e4", fill: "#8a66e433" },
  pink: { text: "#db5a98", fill: "#db5a9833" },
};
const PAGE_ROWS = 2000;
const escaped = (text: string): string => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
export const workbookPage = (book: Workbook, title: string): string => {
  const values = sheetValues(book);
  const tables = book.tabs
    .map((tab) => {
      const size = sizeOf(tab);
      const rows = Math.min(size.rows, PAGE_ROWS);
      const head = Array.from({ length: size.cols }, (_, c) => `<th style="min-width:${(tab.widths?.[colName(c)] ?? SHEET_WIDTH.default) - 17}px">${colName(c)}</th>`).join("");
      const body = Array.from({ length: rows }, (_, row) => {
        const tds = Array.from({ length: size.cols }, (__, col) => {
          const f = tab.cells[refOf({ row, col })]?.f;
          const s = showCell(values, tab, { row, col });
          const style = [`text-align:${s.align}`, f?.bold ? "font-weight:600" : "", f?.italic ? "font-style:italic" : "", f?.color ? `color:${SHEET_INK[f.color].text}` : "", f?.fill ? `background:${SHEET_INK[f.fill].fill}` : "", f?.wrap ? "white-space:normal" : ""].filter((x) => x !== "").join(";");
          return `<td style="${style}">${escaped(s.text)}</td>`;
        }).join("");
        return `<tr><th>${row + 1}</th>${tds}</tr>`;
      }).join("\n");
      const more = size.rows > rows ? `<p>The first ${rows} of ${size.rows} rows.</p>` : "";
      return `<section><h2>${escaped(tab.name)}</h2>${size.rows === 0 ? "<p>Empty</p>" : `<div><table><thead><tr><th></th>${head}</tr></thead><tbody>${body}</tbody></table></div>${more}`}</section>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escaped(title)}</title>
<style>:root{color-scheme:light dark}body{margin:0;padding:24px;background:light-dark(#fff,#141414);color:light-dark(#1b1e21,#e8e8e8);font:13px/1.4 system-ui,sans-serif}h1{font-size:18px;margin:0 0 16px}h2{font-size:14px;margin:0 0 8px}section{margin-bottom:28px}div{overflow:auto}table{border-collapse:collapse;font-variant-numeric:tabular-nums}td,th{border:1px solid light-dark(#e2e4e7,#2e2e2e);padding:4px 8px;white-space:nowrap}th{font-weight:400;color:#8a9199;background:light-dark(#f6f7f8,#1c1c1c)}</style></head>
<body><h1>${escaped(title)}</h1>
${tables}
</body></html>
`;
};
