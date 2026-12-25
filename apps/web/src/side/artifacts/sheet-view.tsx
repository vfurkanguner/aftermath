import {
  applySheetEdits,
  type Artifact,
  type CellAt,
  type CellFormat,
  type CellRange,
  colName,
  delimited,
  filledCells,
  formatted,
  newTab,
  parseRange,
  refOf,
  SHEET_COLORS,
  SHEET_EDITS_MAX,
  SHEET_INK,
  SHEET_MAX_COLS,
  SHEET_MAX_ROWS,
  SHEET_NAME_MAX,
  SHEET_ROOM,
  type SheetColor,
  sheetDiff,
  type SheetEdit,
  type SheetTab,
  sheetValues,
  shownRows,
  sizeOf,
  sortedCells,
  type Workbook,
  writeXlsx,
} from "@aftermath/contracts";
import { type ClipboardEvent, type KeyboardEvent, type ReactNode, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { openKeyboardShortcuts } from "@/shell/keyboard-shortcuts-open";
import { type DocIo, useDoc } from "./doc-edits";
import { DocFrame } from "./doc-frame";
import { SheetGrid } from "./sheet-grid";
import { sheetAction, sheetKeyOf, writes } from "./sheet-keys";
import { type Copied, copyOf, moved, oneCell, pasted, type Room, type Selection, selected, summed, takesRef } from "./sheet-moves";

/*
 * A spreadsheet in the side panel: the formula bar, the looks, the cells and the tabs. The owner
 * edits it by hand and the agents with their tools, both with the same edits. A file of the project
 * is shown by the same view, without the means to change it.
 */

const IO: DocIo<Workbook, SheetEdit> = {
  read: (id, version) => call((c) => c.GetSheet({ id, version })),
  store: (id, edits) => call((c) => c.EditSheet({ id, edits: [...edits] })),
  apply: applySheetEdits,
  diff: sheetDiff,
  asGiven: true,
  max: SHEET_EDITS_MAX,
};

export function SheetView({ artifact, version, old, attempt }: { artifact: Artifact; version: number; old: boolean; attempt: number }) {
  const { doc, failed, saving, edit, undo, redo } = useDoc(artifact, version, attempt, IO);
  return (
    <DocFrame loaded={doc !== null} failed={failed}>
      {doc === null ? null : <SheetBody title={artifact.title} book={doc} saving={saving} edits={old ? null : { edit, undo, redo }} />}
    </DocFrame>
  );
}

const KIND_NAMES: ReadonlyArray<readonly [kind: NonNullable<CellFormat["kind"]> | null, name: string, sample: string]> = [
  [null, "Plain", "1234.5"],
  ["number", "Number", "1,234.50"],
  ["currency", "Currency", "$1,234.50"],
  ["percent", "Percent", "12%"],
  ["date", "Date", "2026-01-31"],
  ["text", "Text", "as typed"],
];
const ALIGNS = [[null, "Automatic"], ["left", "Left"], ["center", "Centre"], ["right", "Right"]] as const;

const download = (name: string, bytes: Uint8Array | string, type: string): void => {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.dataset["testid"] = "sheet-download-link";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
};
const fileNameOf = (title: string): string => title.replace(/[/\\:*?"<>|]+/g, " ").trim() || "Spreadsheet";

type Change = { readonly [K in keyof CellFormat]?: CellFormat[K] | null };
/** Written in the cell or in the bar over the grid; both show it. */
interface Writing {
  readonly at: CellAt;
  readonly text: string;
  readonly where: "cell" | "bar";
}
let copiedHere: Copied | null = null;

export function SheetBody({
  title,
  book,
  saving = false,
  edits,
}: {
  title: string;
  book: Workbook;
  saving?: boolean;
  /** Null: only looked at. */
  edits: { readonly edit: (e: readonly SheetEdit[]) => void; readonly undo: () => void; readonly redo: () => void } | null;
}) {
  const [tabId, setTabId] = useState(book.tabs[0]!.id);
  const tab = book.tabs.find((t) => t.id === tabId) ?? book.tabs[0]!;
  const [sel, setSel] = useState<Selection>(() => oneCell({ row: 0, col: 0 }));
  const [scrollTo, setScrollTo] = useState<{ readonly at: CellAt } | null>(null);
  const [writing, setWriting] = useState<Writing | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLInputElement>(null);
  const values = useMemo(() => sheetValues(book), [book]);
  const size = useMemo(() => sizeOf(tab), [tab]);
  const room: Room = { rows: Math.min(SHEET_MAX_ROWS, Math.max(SHEET_ROOM.rows, size.rows + 40)), cols: Math.min(SHEET_MAX_COLS, Math.max(SHEET_ROOM.cols, size.cols + 4)) };
  const range = selected(sel);
  const cell = tab.cells[refOf(sel.anchor)];
  const look = cell?.f ?? {};
  const readOnly = edits === null;

  const select = (next: Selection, show = true): void => {
    setSel(next);
    if (show) setScrollTo({ at: next.head });
  };
  const store = (list: readonly SheetEdit[]): void => edits?.edit(list);
  /** The selection as far as there is something in it: a whole column is not a hundred empty cells. */
  const filled = (r: CellRange): CellRange | null => {
    const to = { row: Math.min(r.to.row, size.rows - 1), col: Math.min(r.to.col, size.cols - 1) };
    return to.row < r.from.row || to.col < r.from.col ? null : { from: r.from, to };
  };
  const isWide = (range.to.row - range.from.row + 1) * (range.to.col - range.from.col + 1) > 5000;
  const touched = (): CellRange | null => (isWide ? filled(range) : range);
  const format = (change: Change): void => {
    const r = touched();
    if (r !== null) store([{ do: "cells", tab: tab.id, cells: formatted(tab, r, change) }]);
  };
  const clear = (): void => {
    const r = filled(range);
    if (r === null) return;
    const cells = Object.fromEntries(Object.keys(formatted(tab, r, {})).filter((ref) => (tab.cells[ref]?.v ?? "") !== "").map((ref) => [ref, { v: "" }]));
    if (Object.keys(cells).length > 0) store([{ do: "cells", tab: tab.id, cells }]);
  };
  const open = (at: CellAt, text?: string, where: Writing["where"] = "cell"): void => {
    if (!readOnly) setWriting({ at, text: text ?? tab.cells[refOf(at)]?.v ?? "", where });
  };
  const finish = (move: readonly [row: number, col: number] | null, keep = true): void => {
    if (writing === null) return;
    const { at, text } = writing;
    setWriting(null);
    grid.current?.focus({ preventScroll: true });
    // A bracket left open is closed, as every spreadsheet does.
    const missing = text.startsWith("=") ? (text.replace(/"[^"]*"/g, "").match(/\(/g)?.length ?? 0) - (text.replace(/"[^"]*"/g, "").match(/\)/g)?.length ?? 0) : 0;
    const v = missing > 0 && missing < 20 ? text + ")".repeat(missing) : text;
    if (keep && v !== (tab.cells[refOf(at)]?.v ?? "")) store([{ do: "cells", tab: tab.id, cells: { [refOf(at)]: { v } } }]);
    if (move !== null) select(oneCell({ row: Math.max(0, Math.min(room.rows - 1, at.row + move[0])), col: Math.max(0, Math.min(room.cols - 1, at.col + move[1])) }));
  };
  const fillTo = (to: CellRange): void => {
    store([{ do: "cells", tab: tab.id, cells: filledCells(tab, range, to) }]);
    select({ anchor: to.from, head: to.to }, false);
  };
  const sort = (desc: boolean): void => {
    // One cell sorts all the rows under the first by its column; more sorts what is selected.
    const one = range.from.row === range.to.row;
    const rows = one ? { from: { row: Math.max(1, tab.frozen ?? 1), col: 0 }, to: { row: size.rows - 1, col: size.cols - 1 } } : filled(range);
    if (rows === null || rows.from.row >= rows.to.row) return;
    store([{ do: "cells", tab: tab.id, cells: sortedCells(values, tab, rows, [{ col: sel.anchor.col, desc }]) }]);
  };
  const lines = (axis: "rows" | "cols", action: "before" | "after" | "delete"): void => {
    const [from, to] = axis === "rows" ? [range.from.row, range.to.row] : [range.from.col, range.to.col];
    const count = Math.min(to - from + 1, axis === "rows" ? 1000 : 50);
    store([{ do: axis, tab: tab.id, at: action === "after" ? to + 1 : from, count: action === "delete" ? -(to - from + 1) : count }]);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.target !== e.currentTarget || e.nativeEvent.isComposing) return;
    const go = moved(sel, e, tab, room, 20);
    const action = sheetAction(e);
    if (go !== null) select(go);
    else if (e.key === "Enter" || e.key === "Tab") {
      if (e.key === "Enter" && !e.shiftKey && !readOnly && range.from.row === range.to.row && range.from.col === range.to.col && cell !== undefined) open(sel.anchor);
      else {
        const by = e.shiftKey ? -1 : 1;
        const { row, col } = sel.anchor;
        // At the first and the last column Tab leaves the grid.
        if (e.key === "Tab" && (col + by < 0 || col + by >= room.cols)) return;
        select(oneCell(e.key === "Enter" ? { row: Math.max(0, Math.min(room.rows - 1, row + by)), col } : { row, col: col + by }));
      }
    } else if (action === "help") openKeyboardShortcuts("spreadsheet");
    else if (action === "all") select({ anchor: { row: 0, col: 0 }, head: { row: Math.max(0, size.rows - 1), col: Math.max(0, size.cols - 1) } }, false);
    else if (action === "leave") {
      if (range.from.row === range.to.row && range.from.col === range.to.col) return;
      setSel(oneCell(sel.anchor));
    } else if (readOnly) return;
    else if (action === "edit") open(sel.anchor);
    else if (action === "clear") clear();
    else if (action === "undo") edits.undo();
    else if (action === "redo") edits.redo();
    else if (action === "bold") format({ bold: look.bold === true ? null : true });
    else if (action === "italic") format({ italic: look.italic === true ? null : true });
    else if (action === "fill-down") {
      const from = { from: range.from, to: { row: range.from.row, col: range.to.col } };
      store([{ do: "cells", tab: tab.id, cells: filledCells(tab, from, range) }]);
    } else if (writes(e)) open(sel.anchor, e.key);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const onWriteKey = (e: KeyboardEvent<HTMLInputElement>): void => {
    e.stopPropagation();
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") finish([e.shiftKey ? -1 : 1, 0]);
    else if (e.key === "Tab") finish([0, e.shiftKey ? -1 : 1]);
    else if (e.key === "Escape") finish(null, false);
    else return;
    e.preventDefault();
  };
  const onCopy = (e: ClipboardEvent, cut: boolean): void => {
    if (writing !== null || renaming !== null || (e.target as Element).closest("input") !== null) return;
    const r = filled(range);
    if (r === null) return;
    copiedHere = copyOf(values, tab, r);
    e.clipboardData.setData("text/plain", copiedHere.text);
    e.preventDefault();
    if (cut && !readOnly) store([{ do: "cells", tab: tab.id, cells: Object.fromEntries([...copiedHere.cells.keys()].map((ref) => [ref, { v: "", f: null }])) }]);
  };
  const onPaste = (e: ClipboardEvent): void => {
    if (writing !== null || renaming !== null || readOnly || (e.target as Element).closest("input") !== null) return;
    const text = e.clipboardData.getData("text/plain");
    const p = text === "" ? null : pasted(text, copiedHere, isWide ? { from: range.from, to: range.from } : range);
    if (p === null) return;
    e.preventDefault();
    store([{ do: "cells", tab: tab.id, cells: p.cells }]);
    select({ anchor: p.range.from, head: p.range.to }, false);
  };

  const input = (where: Writing["where"]): ReactNode => (
    <input
      ref={(el) => {
        if (where === "bar") bar.current = el;
        else if (el !== null && document.activeElement !== el && writing?.where === "cell") {
          el.focus({ preventScroll: true });
          el.setSelectionRange(el.value.length, el.value.length);
        }
      }}
      type="text"
      data-own-press={where === "cell" ? "" : undefined}
      data-testid={where === "cell" ? "sheet-cell-input" : "sheet-bar"}
      aria-label={where === "cell" ? `Cell ${refOf(sel.anchor)}` : "Formula bar"}
      spellCheck={false}
      autoComplete="off"
      readOnly={readOnly}
      value={writing?.text ?? cell?.v ?? ""}
      onFocus={() => {
        if (where === "bar" && writing === null) open(sel.anchor, undefined, "bar");
      }}
      onChange={(e) => {
        if (writing !== null) setWriting({ ...writing, text: e.target.value });
        else open(sel.anchor, e.target.value, "bar");
      }}
      onKeyDown={onWriteKey}
      onBlur={() => {
        if (writing !== null && writing.where === where) finish(null);
      }}
      className={where === "cell" ? "absolute inset-0 z-20 min-w-full bg-surface px-1.5 font-mono text-ui-sm text-text outline-2 outline-tint select-text" : "h-full min-w-0 flex-1 bg-transparent px-2 font-mono text-ui-sm text-text outline-none"}
    />
  );
  const total = summed(values, tab, filled(range) ?? { from: sel.anchor, to: sel.anchor });
  const setTab = (id: string): void => {
    if (id === tab.id) return;
    setTabId(id);
    setSel(oneCell({ row: 0, col: 0 }));
    setWriting(null);
  };
  const manyRows = range.to.row - range.from.row + 1;
  const manyCols = range.to.col - range.from.col + 1;
  const rowsName = manyRows === 1 ? "row" : `${manyRows} rows`;
  const colsName = manyCols === 1 ? "column" : `${manyCols} columns`;
  const freeze = (tab.frozen ?? 0) > 0 ? { name: "Unfreeze rows", to: 0 } : { name: sel.anchor.row === 0 ? "Freeze the first row" : `Freeze rows to ${sel.anchor.row + 1}`, to: sel.anchor.row + 1 };

  return (
    <div data-testid="sheet" data-tab={tab.name} data-saving={saving} className="flex min-h-0 flex-1 flex-col" onCopy={(e) => onCopy(e, false)} onCut={(e) => onCopy(e, true)} onPaste={onPaste}>
      {readOnly ? null : (
        <div role="toolbar" aria-label="How the cells look" className="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-border px-2 py-1">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="ghost" size="xs" data-testid="sheet-kind">
                {KIND_NAMES.find(([k]) => k === (look.kind ?? null))![1]}
                <Icon name="chevronDown" size="sm" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-52">
              {KIND_NAMES.map(([kind, name, sample]) => (
                <DropdownMenuItem key={name} meta={sample} data-testid={`sheet-kind-${name.toLowerCase()}`} onSelect={() => format({ kind, digits: null, symbol: null })}>
                  {name}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <Look label="Fewer digits" onClick={() => format({ digits: Math.max(0, (look.digits ?? 2) - 1) })}>
            .0
          </Look>
          <Look label="More digits" onClick={() => format({ digits: Math.min(10, (look.digits ?? 0) + 1) })}>
            .00
          </Look>
          <Look label={`Bold (${sheetKeyOf("bold")})`} on={look.bold === true} testId="sheet-bold" onClick={() => format({ bold: look.bold === true ? null : true })}>
            <b>B</b>
          </Look>
          <Look label={`Italic (${sheetKeyOf("italic")})`} on={look.italic === true} onClick={() => format({ italic: look.italic === true ? null : true })}>
            <i>I</i>
          </Look>
          <ColorMenu label="Text colour" now={look.color} testId="sheet-color" onPick={(color) => format({ color })} sample={(c) => <span className="text-ui-sm font-semibold" style={c === undefined ? undefined : { color: SHEET_INK[c].text }}>A</span>} />
          <ColorMenu label="Cell colour" now={look.fill} testId="sheet-fill-color" onPick={(fill) => format({ fill })} sample={(c) => <span className="size-3.5 rounded-xs border border-text-muted" style={c === undefined ? undefined : { backgroundColor: SHEET_INK[c].fill, borderColor: SHEET_INK[c].text }} />} />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="ghost" size="xs" data-testid="sheet-more">
                More
                <Icon name="chevronDown" size="sm" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-60">
              {ALIGNS.map(([align, name]) => (
                <DropdownMenuCheckboxItem key={name} checked={(look.align ?? null) === align} onCheckedChange={() => format({ align })}>
                  Align: {name.toLowerCase()}
                </DropdownMenuCheckboxItem>
              ))}
              <DropdownMenuCheckboxItem checked={look.wrap === true} onCheckedChange={(on) => format({ wrap: on ? true : null })}>
                Wrap text
              </DropdownMenuCheckboxItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem data-testid="sheet-sort-asc" onSelect={() => sort(false)}>
                Sort by column {colName(sel.anchor.col)}, A to Z
              </DropdownMenuItem>
              <DropdownMenuItem data-testid="sheet-sort-desc" onSelect={() => sort(true)}>
                Sort by column {colName(sel.anchor.col)}, Z to A
              </DropdownMenuItem>
              <DropdownMenuItem data-testid="sheet-freeze" onSelect={() => store([{ do: "tab", tab: tab.id, frozen: freeze.to }])}>
                {freeze.name}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => openKeyboardShortcuts("spreadsheet")}>Keyboard shortcuts</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
      <div className="flex h-8 shrink-0 items-center border-b border-border">
        <NameBox
          key={`${refOf(range.from)}:${refOf(range.to)}`}
          value={range.from.row === range.to.row && range.from.col === range.to.col ? refOf(range.from) : `${refOf(range.from)}:${refOf(range.to)}`}
          onGo={(text) => {
            const r = parseRange(text, room);
            if (r !== null) select({ anchor: r.from, head: { row: Math.min(r.to.row, room.rows - 1), col: Math.min(r.to.col, room.cols - 1) } });
            grid.current?.focus({ preventScroll: true });
          }}
        />
        {input("bar")}
      </div>
      <ContextMenu>
        <ContextMenuTrigger asChild disabled={readOnly || writing !== null}>
          <div className="min-h-0 flex-1">
            <SheetGrid
              key={tab.id}
              tab={tab}
              values={values}
              room={room}
              sel={sel}
              readOnly={readOnly}
              editing={writing?.where === "cell" ? { at: writing.at, box: input("cell") } : null}
              gridRef={grid}
              label={`${title}, ${tab.name}`}
              onSelect={(s) => {
                if (writing !== null) finish(null);
                select(s, false);
              }}
              onPick={(at) => {
                if (writing === null || !takesRef(writing.text)) return false;
                setWriting({ ...writing, text: writing.text + refOf(at) });
                return true;
              }}
              onOpen={(at) => open(at)}
              onFill={fillTo}
              onWidth={(col, width) => {
                const cols = col >= range.from.col && col <= range.to.col && manyRows >= room.rows ? Array.from({ length: manyCols }, (_, i) => range.from.col + i) : [col];
                store([{ do: "tab", tab: tab.id, widths: Object.fromEntries(cols.map((c) => [colName(c), width])) }]);
              }}
              onKeyDown={onKeyDown}
              scrollTo={scrollTo}
            />
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-56">
          <ContextMenuItem onSelect={() => lines("rows", "before")}>Insert {rowsName} above</ContextMenuItem>
          <ContextMenuItem onSelect={() => lines("rows", "after")}>Insert {rowsName} below</ContextMenuItem>
          <ContextMenuItem onSelect={() => lines("cols", "before")}>Insert {colsName} before</ContextMenuItem>
          <ContextMenuItem onSelect={() => lines("cols", "after")}>Insert {colsName} after</ContextMenuItem>
          <ContextMenuSeparator />
          {manyRows < room.rows ? <ContextMenuItem onSelect={() => lines("rows", "delete")}>Delete {rowsName}</ContextMenuItem> : null}
          {manyCols < room.cols ? <ContextMenuItem onSelect={() => lines("cols", "delete")}>Delete {colsName}</ContextMenuItem> : null}
          <ContextMenuItem shortcut={["⌫"]} onSelect={clear}>
            Clear the cells
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      <div className="flex h-9 shrink-0 items-center gap-1 border-t border-border px-2">
        <div role="tablist" aria-label="Tabs" className="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
          {book.tabs.map((t, at) =>
            renaming === t.id ? (
              <input
                key={t.id}
                ref={(el) => {
                  if (el !== null && document.activeElement !== el) {
                    el.focus();
                    el.select();
                  }
                }}
                aria-label="Tab name"
                data-testid="sheet-tab-name"
                defaultValue={t.name}
                maxLength={SHEET_NAME_MAX}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Escape") setRenaming(null);
                  if (e.key === "Enter") e.currentTarget.blur();
                }}
                onBlur={(e) => {
                  const name = e.target.value.trim();
                  setRenaming(null);
                  if (name !== "" && name !== t.name) store([{ do: "tab", tab: t.id, name }]);
                }}
                className="h-6 w-28 rounded-md border border-border bg-transparent px-2 text-ui-sm text-text outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            ) : (
              <TabButton
                key={t.id}
                tab={t}
                on={t.id === tab.id}
                first={at === 0}
                last={at === book.tabs.length - 1}
                alone={book.tabs.length === 1}
                readOnly={readOnly}
                onOpen={() => setTab(t.id)}
                onRename={() => setRenaming(t.id)}
                onMove={(by) => store([{ do: "tab", tab: t.id, at: at + by }])}
                onCopy={() => {
                  let n = 2;
                  while (book.tabs.some((x) => x.name === `${t.name} ${n}`)) n++;
                  const fresh = newTab(book, `${t.name} ${n}`);
                  store([{ do: "add-tab", tab: { ...t, id: fresh.id, name: fresh.name }, at: at + 1 }]);
                  setTab(fresh.id);
                }}
                onRemove={() => store([{ do: "remove-tab", tab: t.id }])}
              />
            ),
          )}
        </div>
        {readOnly ? null : (
          <Button
            type="button"
            variant="quiet"
            size="icon-xs"
            aria-label="Add a tab"
            data-testid="sheet-add-tab"
            onClick={() => {
              const fresh = newTab(book);
              store([{ do: "add-tab", tab: fresh }]);
              setTab(fresh.id);
            }}
          >
            <Icon name="add" size="sm" />
          </Button>
        )}
        <span className="flex-1" />
        {total === null ? null : (
          <span data-testid="sheet-sum" className="hidden shrink-0 text-ui-sm whitespace-nowrap text-text-muted tabular-nums @sm/design:inline">
            {total.numbers === 0 ? `Count ${total.count}` : `Sum ${total.sum} · Avg ${Number((total.sum / total.numbers).toPrecision(6))} · Count ${total.count}`}
          </span>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="quiet" size="icon-xs" aria-label="Download" title="Download" data-testid="sheet-download">
              <Icon name="download" size="sm" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuItem data-testid="sheet-download-xlsx" onSelect={() => download(`${fileNameOf(title)}.xlsx`, writeXlsx(book), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")}>
              Excel (.xlsx)
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => download(`${fileNameOf(book.tabs.length === 1 ? title : `${title} ${tab.name}`)}.csv`, delimited(shownRows(values, tab), ","), "text/csv")}>This tab as CSV</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

function Look({ label, on, testId, onClick, children }: { label: string; on?: boolean; testId?: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      {...(on === undefined ? {} : { "aria-pressed": on })}
      data-testid={testId}
      onClick={onClick}
      className="flex h-6 min-w-6 items-center justify-center rounded-md px-1 text-ui-sm text-text-muted outline-none hover:bg-surface-2 hover:text-text focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-surface-2 aria-pressed:text-text"
    >
      {children}
    </button>
  );
}

function ColorMenu({ label, now, testId, onPick, sample }: { label: string; now: SheetColor | undefined; testId: string; onPick: (c: SheetColor | null) => void; sample: (c: SheetColor | undefined) => ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={label} title={label} data-testid={testId} className="flex h-6 min-w-6 items-center justify-center rounded-md px-1 text-text-muted outline-none hover:bg-surface-2 hover:text-text focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-surface-2">
          {sample(now)}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-40">
        <DropdownMenuItem onSelect={() => onPick(null)}>None</DropdownMenuItem>
        {SHEET_COLORS.map((c) => (
          <DropdownMenuItem key={c} data-testid={`${testId}-${c}`} onSelect={() => onPick(c)}>
            <span className="flex w-5 justify-center">{sample(c)}</span>
            {c.replace(/^./, (l) => l.toUpperCase())}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Where the selection is; a reference written here goes there. */
function NameBox({ value, onGo }: { value: string; onGo: (text: string) => void }) {
  return (
    <input
      type="text"
      aria-label="Selection"
      data-testid="sheet-name-box"
      defaultValue={value}
      spellCheck={false}
      onFocus={(e) => e.target.select()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") onGo(e.currentTarget.value);
      }}
      className="h-full w-20 shrink-0 border-r border-border bg-transparent px-2 text-center text-ui-sm text-text-muted outline-none focus-visible:text-text"
    />
  );
}

function TabButton({ tab, on, first, last, alone, readOnly, onOpen, onRename, onMove, onCopy, onRemove }: { tab: SheetTab; on: boolean; first: boolean; last: boolean; alone: boolean; readOnly: boolean; onOpen: () => void; onRename: () => void; onMove: (by: -1 | 1) => void; onCopy: () => void; onRemove: () => void }) {
  const button = (
    <button
      type="button"
      role="tab"
      aria-selected={on}
      data-testid="sheet-tab"
      onClick={onOpen}
      onDoubleClick={readOnly ? undefined : onRename}
      className={cn("h-6 max-w-40 shrink-0 truncate rounded-md px-2 text-ui-sm outline-none focus-visible:ring-2 focus-visible:ring-ring", on ? "bg-surface-2 text-text" : "text-text-muted hover:text-text")}
    >
      {tab.name}
    </button>
  );
  if (readOnly) return button;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{button}</ContextMenuTrigger>
      <ContextMenuContent className="w-44">
        <ContextMenuItem onSelect={() => setTimeout(onRename)}>Rename</ContextMenuItem>
        <ContextMenuItem onSelect={onCopy}>Duplicate</ContextMenuItem>
        <ContextMenuItem disabled={first} onSelect={() => onMove(-1)}>
          Move left
        </ContextMenuItem>
        <ContextMenuItem disabled={last} onSelect={() => onMove(1)}>
          Move right
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" disabled={alone} onSelect={onRemove}>
          Delete
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
