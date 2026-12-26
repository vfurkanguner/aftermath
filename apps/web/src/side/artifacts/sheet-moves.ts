import { type CellAt, type CellChange, type CellRange, cellsFrom, delimited, eachIn, parseDelimited, rangeOf, refOf, type SheetCell, type SheetTab, shiftFormula, type SheetValues, shownRows, cellValue } from "@aftermath/contracts";

/* A spreadsheet's selection and clipboard. Pure. */

/** `anchor` stays while Shift or a drag moves `head`. */
export interface Selection {
  readonly anchor: CellAt;
  readonly head: CellAt;
}
export const oneCell = (at: CellAt): Selection => ({ anchor: at, head: at });
export const selected = (s: Selection): CellRange => rangeOf(s.anchor, s.head);
export const inRange = (r: CellRange, row: number, col: number): boolean => row >= r.from.row && row <= r.to.row && col >= r.from.col && col <= r.to.col;

export interface Room {
  readonly rows: number;
  readonly cols: number;
}
const DIRECTIONS: Readonly<Record<string, readonly [row: number, col: number]>> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
const clamp = (n: number, max: number): number => Math.max(0, Math.min(max - 1, n));

/** Where ⌘ and an arrow lead: the last filled cell of this run, or the first of the next one. */
const edge = (tab: SheetTab, at: CellAt, [dr, dc]: readonly [number, number], room: Room): CellAt => {
  const full = (p: CellAt): boolean => (tab.cells[refOf(p)]?.v ?? "") !== "";
  const next = (p: CellAt): CellAt | null => {
    const n = { row: p.row + dr, col: p.col + dc };
    return n.row < 0 || n.col < 0 || n.row >= room.rows || n.col >= room.cols ? null : n;
  };
  let here = at;
  let to = next(here);
  if (to === null) return here;
  const run = full(here) && full(to);
  while (to !== null) {
    if (run && !full(to)) return here;
    here = to;
    if (!run && full(here)) return here;
    to = next(here);
  }
  return here;
};
/** The selection after an arrow, Home, End, or a page; null when the key moves nothing. */
export const moved = (s: Selection, e: Pick<KeyboardEvent, "key" | "shiftKey" | "metaKey" | "ctrlKey">, tab: SheetTab, room: Room, page: number): Selection | null => {
  const from = e.shiftKey ? s.head : s.anchor;
  const mod = e.metaKey || e.ctrlKey;
  let to: CellAt;
  const direction = DIRECTIONS[e.key];
  if (direction !== undefined) to = mod ? edge(tab, from, direction, room) : { row: clamp(from.row + direction[0], room.rows), col: clamp(from.col + direction[1], room.cols) };
  else if (e.key === "Home") to = { row: mod ? 0 : from.row, col: 0 };
  else if (e.key === "End") to = { row: from.row, col: edge(tab, { row: from.row, col: room.cols }, [0, -1], { rows: room.rows, cols: room.cols + 1 }).col };
  else if (e.key === "PageDown" || e.key === "PageUp") to = { row: clamp(from.row + (e.key === "PageDown" ? page : -page), room.rows), col: from.col };
  else return null;
  return e.shiftKey ? { anchor: s.anchor, head: to } : oneCell(to);
};

/** What was copied here, to bring formulas and looks along; the clipboard itself has the text. */
export interface Copied {
  readonly text: string;
  readonly from: CellRange;
  readonly cells: ReadonlyMap<string, SheetCell | undefined>;
}
export const copyOf = (values: SheetValues, tab: SheetTab, range: CellRange): Copied => ({
  text: delimited(shownRows(values, tab, range), "\t"),
  from: range,
  cells: new Map(eachIn(range).map((at) => [refOf(at), tab.cells[refOf(at)]] as const)),
});
/** The cells a paste writes at the selection, and what it then covers; a single one fills the whole selection. */
export const pasted = (text: string, copied: Copied | null, into: CellRange): { readonly cells: Record<string, CellChange>; readonly range: CellRange } | null => {
  const same = copied !== null && copied.text === text;
  const rows = same ? [] : parseDelimited(text.replace(/\r?\n$/, ""), "\t");
  const h = same ? copied.from.to.row - copied.from.from.row + 1 : rows.length;
  const w = same ? copied.from.to.col - copied.from.from.col + 1 : Math.max(0, ...rows.map((r) => r.length));
  if (h === 0 || w === 0) return null;
  const [intoH, intoW] = [into.to.row - into.from.row + 1, into.to.col - into.from.col + 1];
  // A selection made of whole copies is filled with them.
  const [timesH, timesW] = [intoH % h === 0 ? intoH / h : 1, intoW % w === 0 ? intoW / w : 1];
  const range = rangeOf(into.from, { row: into.from.row + h * timesH - 1, col: into.from.col + w * timesW - 1 });
  if (!same && timesH === 1 && timesW === 1) return { cells: cellsFrom(into.from, rows), range };
  const cells: Record<string, CellChange> = {};
  for (const at of eachIn(range)) {
    const [r, c] = [(at.row - into.from.row) % h, (at.col - into.from.col) % w];
    if (!same) {
      cells[refOf(at)] = { v: rows[r]?.[c] ?? "" };
      continue;
    }
    const src = { row: copied.from.from.row + r, col: copied.from.from.col + c };
    const cell = copied.cells.get(refOf(src));
    cells[refOf(at)] = { v: cell === undefined ? "" : cell.v.startsWith("=") ? shiftFormula(cell.v, at.row - src.row, at.col - src.col) : cell.v, f: cell?.f ?? null };
  }
  return { cells, range };
};

/** Sum, average and count of the numbers selected; null for fewer than two filled cells. */
export const summed = (values: SheetValues, tab: SheetTab, range: CellRange): { readonly count: number; readonly numbers: number; readonly sum: number } | null => {
  let [count, numbers, sum] = [0, 0, 0];
  for (const at of eachIn(range)) {
    const v = cellValue(values, tab, at);
    if (v === null || v === "") continue;
    count++;
    if (typeof v !== "number") continue;
    numbers++;
    sum += v;
  }
  return count < 2 ? null : { count, numbers, sum: Number(sum.toPrecision(12)) };
};

/** The formula being written takes the cell pressed: after an operator, a bracket or a comma. */
export const takesRef = (text: string): boolean => /^=(?:.*[-+*/^&=<>(,;:])?\s*$/s.test(text);
