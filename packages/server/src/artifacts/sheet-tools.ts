import {
  type Artifact,
  ARTIFACT_TITLE_MAX,
  artifactChangedMarker,
  type ArtifactFailed,
  artifactMarker,
  applySheetEdits,
  type CellChange,
  CellError,
  type CellFormat,
  type CellRange,
  cellsFrom,
  cellValue,
  colName,
  colOf,
  EditRefused,
  eachIn,
  filledCells,
  formatted,
  newTab,
  parseDelimited,
  parseRange,
  parseRef,
  parseWorkbook,
  readSheetFile,
  refOf,
  SHEET_COLORS,
  SHEET_FUNCTIONS,
  SHEET_KINDS,
  SHEET_MAX_COLS,
  SHEET_MAX_ROWS,
  type SheetEdit,
  type SheetTab,
  sheetValues,
  showCell,
  sizeOf,
  sortedCells,
  tabOf,
  type TurnTool,
  type Workbook,
  workbookPage,
  workbookText,
} from "@aftermath/contracts";
import { Effect } from "effect";
import type { ArtifactsShape, DocChange } from "./service.js";
import { flagOf, namesOf, NOTE_PARAM, ok, refused, textOf, wholeOf } from "./tool-input.js";

/*
 * The agents' spreadsheet tools: start one (empty, from rows, or from an Excel or CSV file), read
 * its values or formulas, write cells, format, insert and delete rows, sort, fill and manage tabs.
 * Each change says which cells came out as errors, so a wrong formula is seen at once.
 */

/** Edits made of the book as it stands, stored with the page that shows it. */
export const sheetChange =
  (make: (book: Workbook) => ReadonlyArray<SheetEdit>, seen: (book: Workbook) => void = () => undefined): DocChange =>
  (text, title) => {
    const now = parseWorkbook(text);
    const book = applySheetEdits(now, make(now));
    seen(book);
    return { text: workbookText(book), page: workbookPage(book, title) };
  };

type Input = Readonly<Record<string, unknown>>;
/** The most cells one format or fill touches. */
const RANGE_CELLS_MAX = 50_000;
const READ_CELLS_MAX = 5_000;
const ERRORS_SHOWN = 12;

const jsonOf = (v: unknown, what: string): unknown => {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    throw new EditRefused(`${what} is not valid JSON.`);
  }
};
const cellText = (v: unknown): string => {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "number" || typeof v === "string") return String(v);
  throw new EditRefused("A cell takes a text, a number, true, false or null.");
};
/** Rows as an agent writes them: a JSON list of lists, or text with commas or tabs. */
export const rowsOf = (given: unknown): string[][] => {
  const text = typeof given === "string" ? given : undefined;
  if (text !== undefined && !/^\s*\[\s*(?:\[|\])/.test(text)) return parseDelimited(text);
  const rows = jsonOf(given, "rows");
  if (!Array.isArray(rows) || rows.some((r) => !Array.isArray(r))) throw new EditRefused('rows must be CSV text or a JSON list of rows, such as [["Item","Cost"],["Bottle",3]].');
  return rows.map((r) => (r as ReadonlyArray<unknown>).map(cellText));
};

const tabFor = (book: Workbook, input: Input): SheetTab => {
  const name = textOf(input, "tab")?.trim();
  const tab = name === undefined ? book.tabs[0] : tabOf(book, name);
  if (tab === undefined) throw new EditRefused(`There is no tab "${name}". Tabs: ${book.tabs.map((t) => t.name).join(", ")}.`);
  return tab;
};
const roomOf = (tab: SheetTab): { readonly rows: number; readonly cols: number } => {
  const s = sizeOf(tab);
  return { rows: Math.max(1, s.rows), cols: Math.max(1, s.cols) };
};
const rangeIn = (tab: SheetTab, text: string | undefined, key = "range"): CellRange => {
  const r = text === undefined ? null : parseRange(text, roomOf(tab));
  if (r === null) throw new EditRefused(`${key} must be a range such as A1:C9, B2, B:D or 2:5.`);
  if ((r.to.row - r.from.row + 1) * (r.to.col - r.from.col + 1) > RANGE_CELLS_MAX) throw new EditRefused(`${key} is too large: at most ${RANGE_CELLS_MAX} cells.`);
  return r;
};
const rangeName = (r: CellRange): string => `${refOf(r.from)}:${refOf(r.to)}`;

/** A range as lines, its columns and rows named: what `sheet_read` answers. */
export const describeRange = (book: Workbook, tab: SheetTab, range: CellRange, formulas: boolean): string => {
  const values = sheetValues(book);
  const quote = (t: string): string => (/[\t\n\r"]/.test(t) ? JSON.stringify(t) : t);
  const cols = Array.from({ length: range.to.col - range.from.col + 1 }, (_, i) => range.from.col + i);
  const lines = [["", ...cols.map(colName)].join("\t")];
  for (let row = range.from.row; row <= range.to.row; row++) {
    lines.push([String(row + 1), ...cols.map((col) => quote(formulas ? (tab.cells[refOf({ row, col })]?.v ?? "") : showCell(values, tab, { row, col }).text))].join("\t"));
  }
  return lines.join("\n");
};

/** The cells that are errors now and were none before the change, or all that are. */
const errorsIn = (book: Workbook): string => {
  const values = sheetValues(book);
  const bad: string[] = [];
  for (const tab of book.tabs) {
    for (const [ref, cell] of Object.entries(tab.cells)) {
      if (!cell.v.startsWith("=")) continue;
      const v = cellValue(values, tab, parseRef(ref)!);
      if (v instanceof CellError) bad.push(`${book.tabs.length > 1 ? `${tab.name}!` : ""}${ref} ${v.code}`);
    }
  }
  return bad.length === 0 ? "" : ` Cells with errors: ${bad.slice(0, ERRORS_SHOWN).join(", ")}${bad.length > ERRORS_SHOWN ? ` and ${bad.length - ERRORS_SHOWN} more` : ""}.`;
};

const COPY = {
  notFound: "There is no spreadsheet with that id in this project. artifact_list lists them.",
  failed: "Aftermath could not read the spreadsheet; try again.",
  changed: (a: Artifact, opened: boolean, done: string, book: Workbook | null) =>
    `${opened ? artifactMarker({ id: a.id, version: a.version }) : artifactChangedMarker(a.id)} ${done} Spreadsheet "${a.title}" (id ${a.id}), version ${a.version}.${book === null ? "" : errorsIn(book)}`,
} as const;

const oneOf = <T extends string>(all: ReadonlyArray<T>, input: Input, key: string): T | undefined => {
  const v = textOf(input, key)?.trim();
  if (v === undefined) return undefined;
  const found = all.find((a) => a === v.toLowerCase());
  if (found === undefined) throw new EditRefused(`${key} must be one of ${all.join(", ")}.`);
  return found;
};
const NONE = "none";
const formatFrom = (input: Input): { [K in keyof CellFormat]?: CellFormat[K] | null } => {
  const out: Record<string, unknown> = {};
  const kind = oneOf([...SHEET_KINDS, "plain"], input, "kind");
  if (kind !== undefined) {
    out["kind"] = kind === "plain" ? null : kind;
    // Another kind starts with its own digits and sign.
    out["digits"] = null;
    out["symbol"] = null;
  }
  const digits = wholeOf(input, "digits", 0);
  if (digits !== undefined) out["digits"] = digits;
  const symbol = textOf(input, "symbol");
  if (symbol !== undefined) out["symbol"] = symbol.trim();
  for (const key of ["bold", "italic", "wrap"] as const) {
    const on = flagOf(input, key);
    if (on !== undefined) out[key] = on ? true : null;
  }
  for (const key of ["color", "fill"] as const) {
    const c = oneOf([...SHEET_COLORS, NONE], input, key);
    if (c !== undefined) out[key] = c === NONE ? null : c;
  }
  const align = oneOf(["left", "center", "right", "auto"], input, "align");
  if (align !== undefined) out["align"] = align === "auto" ? null : align;
  return out as { [K in keyof CellFormat]?: CellFormat[K] | null };
};
const widthsFrom = (input: Input): Record<string, number> | undefined => {
  const given = input["widths"];
  if (given === undefined || given === null || given === "") return undefined;
  const all = jsonOf(given, "widths");
  if (typeof all !== "object" || all === null || Array.isArray(all)) throw new EditRefused('widths must be a JSON object, such as {"A": 220}.');
  return Object.fromEntries(
    Object.entries(all).map(([c, w]) => {
      const n = Number(w);
      if (!/^[A-Za-z]{1,3}$/.test(c) || !Number.isFinite(n)) throw new EditRefused(`widths: "${c}" must be a column's letters, with a number of pixels.`);
      return [c.toUpperCase(), n];
    }),
  );
};

export const sheetTools = (artifacts: Pick<ArtifactsShape, "doc" | "docText" | "projectFile">, turn: { readonly threadId: string; readonly turnId: string; readonly projectId: string }): ReadonlyArray<TurnTool> => {
  const change = (id: string | undefined, input: Input, make: (book: Workbook) => { readonly edits: ReadonlyArray<SheetEdit>; readonly done: string }) => {
    let done = "";
    let after: Workbook | null = null;
    const title = textOf(input, "title");
    const note = textOf(input, "note");
    return artifacts
      .doc({
        ...turn,
        kind: "sheet",
        ...(id === undefined ? {} : { artifactId: id }),
        ...(title === undefined ? {} : { title }),
        ...(note === undefined ? {} : { note }),
        apply: sheetChange(
          (book) => {
            const made = make(book);
            done = made.done;
            return made.edits;
          },
          (book) => {
            after = book;
          },
        ),
      })
      .pipe(
        Effect.map((r) => ok(COPY.changed(r.artifact, r.opened, done, after))),
        Effect.catch((e) => Effect.succeed(refused(e.message))),
      );
  };
  const idOf = (input: Input): string => textOf(input, "sheet")?.trim() ?? "";
  const SHEET = { name: "sheet", description: "The spreadsheet's id.", required: true } as const;
  const TAB = { name: "tab", description: "The tab, by its name (default the first).", required: false } as const;
  const ROWS = 'CSV text, or a JSON list of rows ([["Item","Cost"],["Bottle",3],["Total","=SUM(B2:B2)"]]). A value that begins with = is a formula; null in JSON or nothing in CSV leaves the cell empty';
  const PATH = "A file in this chat's folder to take in: .xlsx, .csv or .tsv.";

  /** Every tab of a file in place of the tabs there are. */
  const fromFile = (path: string) =>
    artifacts.projectFile(turn.projectId, turn.threadId, path, /\.(xlsx|xlsm|csv|tsv)$/i, "path must be an .xlsx, .csv or .tsv file.").pipe(
      Effect.flatMap((bytes) => Effect.try({ try: () => readSheetFile(path, bytes), catch: (e) => ({ message: e instanceof EditRefused ? e.message : "The file could not be read." }) })),
    );
  const said = (read: { readonly asValues: number; readonly cut: boolean }): string =>
    `${read.asValues === 0 ? "" : ` ${read.asValues} formulas use what is not known here and are kept as their last values.`}${read.cut ? " Part of the file was past the most a spreadsheet holds and is left out." : ""}`;
  /** A tab that comes in under an id of its own. */
  const incoming = (book: Workbook, tabs: ReadonlyArray<SheetTab>): SheetEdit[] => {
    let now = book;
    return tabs.map((tab) => {
      const taken = now.tabs.some((t) => t.name.toLowerCase() === tab.name.toLowerCase());
      let name = tab.name;
      for (let n = 2; taken && now.tabs.some((t) => t.name.toLowerCase() === name.toLowerCase()); n++) name = `${tab.name.slice(0, 50)} (${n})`;
      const edit = { do: "add-tab", tab: { ...tab, id: newTab(now, name).id, name } } as const;
      now = applySheetEdits(now, [edit]);
      return edit;
    });
  };

  return [
    {
      name: "sheet_create",
      description:
        "Start a spreadsheet the owner sees in Aftermath's side panel, edits with you and downloads as Excel: a budget, a comparison, a plan, data to sort through. Give rows, a file in the project, or neither. Write totals as formulas, not as numbers you worked out.",
      params: [
        { name: "title", description: `Its name, at most ${ARTIFACT_TITLE_MAX} characters.`, required: true },
        { name: "rows", description: `What the first tab holds from A1: ${ROWS}.`, required: false },
        { name: "path", description: `In place of rows: ${PATH}`, required: false },
        { name: "tab", description: "The first tab's name (default Sheet 1).", required: false },
        { name: "header", description: "true when the first row names the columns: it is bold and stays in view.", required: false, values: ["true", "false"] },
      ],
      call: (input) => {
        const path = textOf(input, "path")?.trim();
        if (path !== undefined) {
          return fromFile(path).pipe(
            Effect.flatMap((read) =>
              change(undefined, input, (book) => {
                // The empty tab a new book has gives way to the file's.
                const [own] = book.tabs;
                const edits: SheetEdit[] = [{ do: "tab", tab: own!.id, name: "(empty)" }, ...read.book.tabs.map((tab, i): SheetEdit => ({ do: "add-tab", tab: { ...tab, id: `tab-${i + 1}` } })), { do: "remove-tab", tab: own!.id }];
                return { edits, done: `Took in ${path}: ${read.book.tabs.map((t) => `${t.name} (${sizeOf(t).rows} rows)`).join(", ")}.${said(read)}` };
              }),
            ),
            Effect.catch((e) => Effect.succeed(refused(e.message))),
          );
        }
        return change(undefined, input, (book) => {
          const tab = book.tabs[0]!;
          const edits: SheetEdit[] = [];
          const name = textOf(input, "tab");
          if (name !== undefined) edits.push({ do: "tab", tab: tab.id, name });
          const given = input["rows"];
          const rows = given === undefined || given === null || given === "" ? [] : rowsOf(given);
          if (rows.length > 0) edits.push({ do: "cells", tab: tab.id, cells: cellsFrom({ row: 0, col: 0 }, rows) });
          if (flagOf(input, "header") === true && rows.length > 0) {
            edits.push({ do: "tab", tab: tab.id, frozen: 1 }, { do: "cells", tab: tab.id, cells: Object.fromEntries(rows[0]!.map((_, col) => [refOf({ row: 0, col }), { f: { bold: true } }])) });
          }
          return { edits, done: rows.length === 0 ? "Started an empty one." : `Started, with ${rows.length} rows.` };
        });
      },
    },
    {
      name: "sheet_read",
      description: "Read a spreadsheet: its tabs and their sizes, and the cells of a range as they show, or as formulas. The owner edits it by hand: read it before you change it.",
      params: [
        SHEET,
        TAB,
        { name: "range", description: "What to read, such as A1:F40, B:D or 2:5 (default all of the tab).", required: false },
        { name: "show", description: "values as they show (default), or what was typed, formulas included.", required: false, values: ["values", "formulas"] },
        { name: "version", description: "The version to read (default the newest).", required: false },
      ],
      call: (input) =>
        artifacts.docText(idOf(input), "sheet", wholeOf(input, "version", 1), turn.projectId).pipe(
          Effect.mapError((e: ArtifactFailed) => (e.reason === "not-found" ? COPY.notFound : COPY.failed)),
          Effect.flatMap((d) =>
            Effect.try({
              try: () => {
                const book = parseWorkbook(d.text);
                const tab = tabFor(book, input);
                const tabs = book.tabs.map((t) => {
                  const s = sizeOf(t);
                  return `${t.name} (${s.rows === 0 ? "empty" : `A1:${refOf({ row: s.rows - 1, col: s.cols - 1 })}`}${t.frozen === undefined ? "" : `, ${t.frozen} rows frozen`})`;
                });
                const head = `"${d.artifact.title}", version ${d.version}. Tabs: ${tabs.join(", ")}.`;
                const size = sizeOf(tab);
                if (size.rows === 0) return `${head}\n\n${tab.name} is empty.`;
                const asked = textOf(input, "range");
                const r = asked === undefined ? { from: { row: 0, col: 0 }, to: { row: size.rows - 1, col: size.cols - 1 } } : rangeIn(tab, asked);
                const width = r.to.col - r.from.col + 1;
                const last = Math.min(r.to.row, r.from.row + Math.max(1, Math.floor(READ_CELLS_MAX / width)) - 1);
                const more = last < r.to.row ? ` Shown to row ${last + 1}; read on with range ${colName(r.from.col)}${last + 2}:${refOf(r.to)}.` : "";
                return `${head}${more}\n\n${tab.name}, ${rangeName({ from: r.from, to: { row: last, col: r.to.col } })}:\n${describeRange(book, tab, { from: r.from, to: { row: last, col: r.to.col } }, input["show"] === "formulas")}`;
              },
              catch: (e) => (e instanceof EditRefused ? e.message : COPY.failed),
            }),
          ),
          Effect.map(ok),
          Effect.catch((message) => Effect.succeed(refused(message))),
        ),
    },
    {
      name: "sheet_write",
      description: `Write cells of a spreadsheet: rows from a corner, or single cells. Formulas use Excel's names and A1 references, 'Other tab'!A1 for another tab. Functions: ${SHEET_FUNCTIONS.join(", ")}. The answer names the cells that came out as errors. The changes of one turn are one version.`,
      params: [
        SHEET,
        TAB,
        { name: "at", description: "The top left cell the rows go to (default A1).", required: false },
        { name: "rows", description: `${ROWS} (it clears what is there).`, required: false },
        { name: "cells", description: 'Single cells, as a JSON object: {"B2": 12, "B9": "=SUM(B2:B8)", "C1": ""}. An empty text clears a cell.', required: false },
        NOTE_PARAM,
      ],
      call: (input) =>
        change(idOf(input), input, (book) => {
          const tab = tabFor(book, input);
          const cells: Record<string, CellChange> = {};
          const given = input["rows"];
          if (given !== undefined && given !== null && given !== "") {
            const corner = parseRef(textOf(input, "at") ?? "A1");
            if (corner === null) throw new EditRefused("at must be a cell, such as B2.");
            Object.assign(cells, cellsFrom(corner, rowsOf(given)));
          }
          const single = input["cells"];
          if (single !== undefined && single !== null && single !== "") {
            const all = jsonOf(single, "cells");
            if (typeof all !== "object" || all === null || Array.isArray(all)) throw new EditRefused('cells must be a JSON object, such as {"B2": 12}.');
            for (const [ref, v] of Object.entries(all)) cells[ref] = { v: cellText(v) };
          }
          const count = Object.keys(cells).length;
          if (count === 0) throw new EditRefused("Give rows or cells.");
          return { edits: [{ do: "cells", tab: tab.id, cells }], done: `Wrote ${count} cells in ${tab.name}.` };
        }),
    },
    {
      name: "sheet_format",
      description: "Set how cells of a spreadsheet look, and how wide columns are. What you leave out stays.",
      params: [
        SHEET,
        TAB,
        { name: "range", description: "The cells, such as A1:D1 or C:C; several, one per line.", required: false },
        { name: "kind", description: "How numbers show: number (1,234), currency, percent (0.25 as 25%), date, text (as typed), plain.", required: false, values: [...SHEET_KINDS, "plain"] },
        { name: "digits", description: "Digits after the point.", required: false },
        { name: "symbol", description: "A currency's sign (default $).", required: false },
        { name: "bold", description: "true or false.", required: false, values: ["true", "false"] },
        { name: "italic", description: "true or false.", required: false, values: ["true", "false"] },
        { name: "align", description: "Where the text stands; auto: by what the cell holds.", required: false, values: ["left", "center", "right", "auto"] },
        { name: "color", description: "The text's colour.", required: false, values: [...SHEET_COLORS, NONE] },
        { name: "fill", description: "The cell's colour.", required: false, values: [...SHEET_COLORS, NONE] },
        { name: "wrap", description: "true lets long text run over several lines.", required: false, values: ["true", "false"] },
        { name: "widths", description: 'Columns\' widths in pixels, as a JSON object: {"A": 220, "B": 90}.', required: false },
        NOTE_PARAM,
      ],
      call: (input) =>
        change(idOf(input), input, (book) => {
          const tab = tabFor(book, input);
          const look = formatFrom(input);
          const widths = widthsFrom(input);
          const ranges = namesOf(input["range"]).flatMap((l) => l.split(",")).map((r) => r.trim()).filter((r) => r !== "");
          const edits: SheetEdit[] = [];
          if (Object.keys(look).length > 0) {
            if (ranges.length === 0) throw new EditRefused("range is required to format cells.");
            const cells: Record<string, CellChange> = {};
            for (const r of ranges) Object.assign(cells, formatted(tab, rangeIn(tab, r), look));
            edits.push({ do: "cells", tab: tab.id, cells });
          }
          if (widths !== undefined) edits.push({ do: "tab", tab: tab.id, widths });
          if (edits.length === 0) throw new EditRefused("Say what to change: a look for a range, or widths.");
          return { edits, done: `Formatted ${ranges.length === 0 ? "the columns" : ranges.join(", ")} in ${tab.name}.` };
        }),
    },
    {
      name: "sheet_rows",
      description: "Insert or delete whole rows or columns of a spreadsheet. Formulas that point past them follow.",
      params: [
        SHEET,
        TAB,
        { name: "action", description: "insert or delete.", required: true, values: ["insert", "delete"] },
        { name: "at", description: "The first one: a row's number (5) or a column's letters (C). New ones go before it.", required: true },
        { name: "count", description: "How many (default 1).", required: false },
        NOTE_PARAM,
      ],
      call: (input) =>
        change(idOf(input), input, (book) => {
          const tab = tabFor(book, input);
          const raw = input["at"];
          const at = typeof raw === "number" ? String(raw) : (textOf(input, "at")?.trim() ?? "");
          const byRow = /^\d{1,6}$/.test(at);
          const n = byRow ? Number(at) - 1 : /^[A-Za-z]{1,3}$/.test(at) ? colOf(at) : -1;
          const count = wholeOf(input, "count", 1) ?? 1;
          const most = byRow ? SHEET_MAX_ROWS : SHEET_MAX_COLS;
          if (n < 0 || n >= most) throw new EditRefused("at must be a row's number or a column's letters.");
          if (count > most) throw new EditRefused(`count is at most ${most}.`);
          const remove = input["action"] === "delete";
          if (!remove && input["action"] !== "insert") throw new EditRefused("action must be insert or delete.");
          return { edits: [{ do: byRow ? "rows" : "cols", tab: tab.id, at: n, count: remove ? -count : count }], done: `${remove ? "Deleted" : "Inserted"} ${count} ${byRow ? "rows" : "columns"} at ${at} in ${tab.name}.` };
        }),
    },
    {
      name: "sheet_sort",
      description: "Sort the rows of a range of a spreadsheet by one or more columns.",
      params: [
        SHEET,
        TAB,
        { name: "by", description: 'The columns, the first counts most: "C desc, A".', required: true },
        { name: "range", description: "The rows to sort, such as A2:F40 (default the whole tab).", required: false },
        { name: "header", description: "true (the default without range) leaves the first row in its place.", required: false, values: ["true", "false"] },
        NOTE_PARAM,
      ],
      call: (input) =>
        change(idOf(input), input, (book) => {
          const tab = tabFor(book, input);
          const asked = textOf(input, "range");
          const size = roomOf(tab);
          const whole = asked === undefined ? { from: { row: 0, col: 0 }, to: { row: size.rows - 1, col: size.cols - 1 } } : rangeIn(tab, asked);
          const header = flagOf(input, "header") ?? asked === undefined;
          const range = header ? { from: { row: whole.from.row + 1, col: whole.from.col }, to: whole.to } : whole;
          const by = (textOf(input, "by") ?? "").split(",").map((part) => {
            const m = /^\s*([A-Za-z]{1,3})(?:\s+(asc|desc))?\s*$/i.exec(part);
            const col = m === null ? -1 : colOf(m[1]!);
            if (m === null || col < range.from.col || col > range.to.col) throw new EditRefused('by must name columns of the range: "C desc, A".');
            return { col, desc: m[2]?.toLowerCase() === "desc" };
          });
          if (range.from.row > range.to.row) throw new EditRefused("There are no rows to sort.");
          return { edits: [{ do: "cells", tab: tab.id, cells: sortedCells(sheetValues(book), tab, range, by) }], done: `Sorted ${rangeName(range)} in ${tab.name}.` };
        }),
    },
    {
      name: "sheet_fill",
      description: "Fill a range of a spreadsheet from the cells it begins with, as dragging a cell's corner does: a formula moves along, 1 and 2 go on as 3, dates go on by their step, anything else repeats.",
      params: [SHEET, TAB, { name: "from", description: "The cells to go on from, such as C2 or A2:A3.", required: true }, { name: "to", description: "The whole range to fill, those cells included, such as C2:C40.", required: true }, NOTE_PARAM],
      call: (input) =>
        change(idOf(input), input, (book) => {
          const tab = tabFor(book, input);
          const from = rangeIn(tab, textOf(input, "from"), "from");
          const to = rangeIn(tab, textOf(input, "to"), "to");
          if (to.from.row > from.from.row || to.from.col > from.from.col || to.to.row < from.to.row || to.to.col < from.to.col) throw new EditRefused("to must hold the cells of from.");
          const cells = filledCells(tab, from, to);
          return { edits: [{ do: "cells", tab: tab.id, cells }], done: `Filled ${eachIn(to).length - eachIn(from).length} cells in ${tab.name}.` };
        }),
    },
    {
      name: "sheet_tabs",
      description: "Work on a spreadsheet's tabs: add one (empty, with rows, or every tab of a file), rename, remove or move one, or keep its first rows in view (freeze).",
      params: [
        SHEET,
        { name: "action", description: "What to do.", required: true, values: ["add", "rename", "remove", "move", "freeze"] },
        { name: "tab", description: "The tab, by its name; for add, the new one's.", required: false },
        { name: "name", description: "rename: the new name.", required: false },
        { name: "to", description: "move: its place, from 1. freeze: how many rows (0 for none).", required: false },
        { name: "rows", description: `add: what it holds. ${ROWS}.`, required: false },
        { name: "path", description: `add: ${PATH}`, required: false },
        NOTE_PARAM,
      ],
      call: (input) => {
        const path = textOf(input, "path")?.trim();
        const action = input["action"];
        if (action === "add" && path !== undefined) {
          return fromFile(path).pipe(
            Effect.flatMap((read) => change(idOf(input), input, (book) => ({ edits: incoming(book, read.book.tabs), done: `Added ${read.book.tabs.length} tabs from ${path}.${said(read)}` }))),
            Effect.catch((e) => Effect.succeed(refused(e.message))),
          );
        }
        return change(idOf(input), input, (book) => {
          if (action === "add") {
            const given = input["rows"];
            const tab = newTab(book, textOf(input, "tab")?.trim());
            const rows = given === undefined || given === null || given === "" ? [] : rowsOf(given);
            return { edits: [{ do: "add-tab", tab }, ...(rows.length === 0 ? [] : [{ do: "cells", tab: tab.id, cells: cellsFrom({ row: 0, col: 0 }, rows) } as const])], done: `Added ${tab.name}.` };
          }
          if (textOf(input, "tab") === undefined) throw new EditRefused("tab is required.");
          const tab = tabFor(book, input);
          if (action === "remove") return { edits: [{ do: "remove-tab", tab: tab.id }], done: `Removed ${tab.name}.` };
          if (action === "rename") {
            const name = textOf(input, "name");
            if (name === undefined) throw new EditRefused("name is required.");
            return { edits: [{ do: "tab", tab: tab.id, name }], done: `Renamed ${tab.name}.` };
          }
          const to = wholeOf(input, "to", action === "move" ? 1 : 0);
          if (to === undefined) throw new EditRefused("to must be a whole number.");
          if (action === "move") return { edits: [{ do: "tab", tab: tab.id, at: to - 1 }], done: `Moved ${tab.name}.` };
          if (action === "freeze") return { edits: [{ do: "tab", tab: tab.id, frozen: to }], done: to === 0 ? `No rows of ${tab.name} are frozen now.` : `The first ${to} rows of ${tab.name} stay in view.` };
          throw new EditRefused("action must be add, rename, remove, move or freeze.");
        });
      },
    },
  ];
};
