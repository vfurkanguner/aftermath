import { type CellAt, type CellRange, colName, refOf, SHEET_INK, SHEET_WIDTH, type SheetTab, type SheetValues, showCell } from "@aftermath/contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import { type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { inRange, type Room, type Selection, selected } from "./sheet-moves";

/*
 * A spreadsheet's cells: only those on screen are made, the column letters, the row numbers and the
 * frozen rows stay in view. It draws and selects; what a key or a change does is `sheet-view.tsx`'s.
 */

const ROW = 24;
const HEAD = 24;
const GUTTER = 48;
const LINE = 17;

/** A row is as tall as its tallest wrapped cell needs, by the letters that fit its column. */
const heightsOf = (tab: SheetTab, widthOf: (col: number) => number): ReadonlyMap<number, number> => {
  const heights = new Map<number, number>();
  for (const [ref, cell] of Object.entries(tab.cells)) {
    if (cell.f?.wrap !== true) continue;
    const m = /^([A-Z]+)(\d+)$/.exec(ref)!;
    const fits = Math.max(4, Math.floor((widthOf([...m[1]!].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1) - 12) / 6.4));
    const lines = cell.v.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / fits)), 0);
    const row = Number(m[2]) - 1;
    heights.set(row, Math.max(heights.get(row) ?? ROW, Math.min(12, lines) * LINE + 7));
  }
  return heights;
};

export interface GridEditing {
  readonly at: CellAt;
  readonly box: ReactNode;
}

export function SheetGrid({
  tab,
  values,
  room,
  sel,
  readOnly,
  editing,
  gridRef,
  label,
  onSelect,
  onPick,
  onOpen,
  onFill,
  onWidth,
  onKeyDown,
  scrollTo,
}: {
  tab: SheetTab;
  values: SheetValues;
  room: Room;
  sel: Selection;
  readOnly: boolean;
  editing: GridEditing | null;
  gridRef: RefObject<HTMLDivElement | null>;
  label: string;
  onSelect: (sel: Selection) => void;
  /** A press on a cell while a formula is written: true when the formula took it. */
  onPick: (at: CellAt) => boolean;
  onOpen: (at: CellAt) => void;
  onFill: (to: CellRange) => void;
  onWidth: (col: number, width: number) => void;
  onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
  /** Kept in view; another object is another ask. */
  scrollTo: { readonly at: CellAt } | null;
}) {
  const [dragWidth, setDragWidth] = useState<{ readonly col: number; readonly width: number } | null>(null);
  const [filling, setFilling] = useState<CellRange | null>(null);
  const drag = useRef<{ readonly kind: "cells" | "rows" | "cols" | "fill"; readonly anchor: CellAt } | null>(null);
  /** The formula being written took this press: it keeps the focus. */
  const taken = useRef(false);
  const { widths } = tab;
  const widthOf = (col: number): number => (dragWidth?.col === col ? dragWidth.width : (widths?.[colName(col)] ?? SHEET_WIDTH.default));
  const heights = useMemo(() => heightsOf(tab, (c) => tab.widths?.[colName(c)] ?? SHEET_WIDTH.default), [tab]);
  const heightOf = (row: number): number => heights.get(row) ?? ROW;
  const frozen = Math.min(tab.frozen ?? 0, room.rows);
  let frozenHeight = 0;
  for (let r = 0; r < frozen; r++) frozenHeight += heightOf(r);
  const top = HEAD + frozenHeight;

  const rows = useVirtualizer({ count: room.rows - frozen, getScrollElement: () => gridRef.current, estimateSize: (i) => heightOf(i + frozen), overscan: 8, paddingStart: top, scrollPaddingStart: top });
  const cols = useVirtualizer({ horizontal: true, count: room.cols, getScrollElement: () => gridRef.current, estimateSize: widthOf, overscan: 2, paddingStart: GUTTER, scrollPaddingStart: GUTTER });
  useEffect(() => rows.measure(), [rows, heights, frozen]);
  useEffect(() => cols.measure(), [cols, widths, dragWidth]);
  useEffect(() => {
    if (scrollTo === null) return;
    if (scrollTo.at.row >= frozen) rows.scrollToIndex(scrollTo.at.row - frozen, { align: "auto" });
    cols.scrollToIndex(scrollTo.at.col, { align: "auto" });
    // Only when asked: not as the rows change.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollTo]);

  const range = selected(sel);
  const shownCols = cols.getVirtualItems();
  const width = cols.getTotalSize();

  const cellAt = (e: PointerEvent): CellAt | null => {
    const el = (e.target as Element).closest?.("[data-cell], [data-row], [data-col]") ?? null;
    if (!(el instanceof HTMLElement)) return null;
    const { row = "0", col = "0" } = el.dataset;
    return { row: Number(row), col: Number(col) };
  };
  const spanned = (kind: "cells" | "rows" | "cols" | "fill", anchor: CellAt, at: CellAt): Selection =>
    kind === "rows" ? { anchor: { row: anchor.row, col: 0 }, head: { row: at.row, col: room.cols - 1 } } : kind === "cols" ? { anchor: { row: 0, col: anchor.col }, head: { row: room.rows - 1, col: at.col } } : { anchor, head: at };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement;
    if (target.closest("[data-own-press]") !== null) return;
    const at = cellAt(e);
    if (at === null) return;
    const kind = target.closest("[data-cell]") !== null ? "cells" : target.closest("[data-row]") !== null ? "rows" : "cols";
    if (kind === "cells" && onPick(at)) {
      taken.current = true;
      return;
    }
    const s = spanned(kind, e.shiftKey ? sel.anchor : at, at);
    // A right click on what is selected keeps it, for the menu.
    if (e.button === 2 && inRange(range, at.row, at.col) && kind === "cells") return;
    if (e.button === 0) drag.current = { kind, anchor: s.anchor };
    onSelect(s);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    if (d === null || e.buttons !== 1) return;
    const at = cellAt(e);
    if (at === null) return;
    if (d.kind !== "fill") {
      const next = spanned(d.kind, d.anchor, at);
      if (next.head.row !== sel.head.row || next.head.col !== sel.head.col) onSelect(next);
      return;
    }
    // Along the longer way out of what is filled from.
    const down = Math.max(at.row - range.to.row, range.from.row - at.row, 0);
    const across = Math.max(at.col - range.to.col, range.from.col - at.col, 0);
    setFilling(
      down >= across
        ? { from: { row: Math.min(range.from.row, at.row), col: range.from.col }, to: { row: Math.max(range.to.row, at.row), col: range.to.col } }
        : { from: { row: range.from.row, col: Math.min(range.from.col, at.col) }, to: { row: range.to.row, col: Math.max(range.to.col, at.col) } },
    );
  };
  const onPointerUp = (): void => {
    if (drag.current?.kind === "fill" && filling !== null) onFill(filling);
    drag.current = null;
    setFilling(null);
  };

  const line = (row: number, style: CSSProperties) => {
    const height = heightOf(row);
    return (
      <div key={row} role="row" aria-rowindex={row + 2} className="absolute left-0 flex" style={{ width, height, ...style }}>
        <div
          role="rowheader"
          data-row={row}
          className={cn("sticky left-0 z-10 flex shrink-0 items-center justify-center border-r border-b border-sidebar-line bg-surface text-ui-xs text-text-muted tabular-nums", row >= range.from.row && row <= range.to.row && "bg-surface-2 text-text")}
          style={{ width: GUTTER }}
        >
          {row + 1}
        </div>
        {shownCols.map((c) => {
          const at = { row, col: c.index };
          const ref = refOf(at);
          const f = tab.cells[ref]?.f;
          const shown = showCell(values, tab, at);
          const head = sel.anchor.row === row && sel.anchor.col === c.index;
          const corner = range.to.row === row && range.to.col === c.index;
          const isEdited = editing !== null && editing.at.row === row && editing.at.col === c.index;
          return (
            <div
              key={c.index}
              role="gridcell"
              aria-colindex={c.index + 2}
              aria-selected={inRange(range, row, c.index)}
              data-cell={ref}
              data-row={row}
              data-col={c.index}
              title={shown.error ? `${shown.text} in ${tab.cells[ref]?.v ?? ""}` : undefined}
              className={cn(
                "absolute top-0 border-r border-b border-sidebar-line px-1.5 text-ui-sm tabular-nums",
                f?.wrap === true ? "py-1 leading-tight break-words whitespace-pre-wrap" : "truncate leading-6 whitespace-pre",
                f?.bold === true && "font-semibold",
                f?.italic === true && "italic",
                shown.error && "text-status-danger",
              )}
              style={{ left: c.start, width: c.size, height, textAlign: shown.align, ...(f?.color === undefined || shown.error ? {} : { color: SHEET_INK[f.color].text }), ...(f?.fill === undefined ? {} : { backgroundColor: SHEET_INK[f.fill].fill }) }}
            >
              {isEdited ? null : shown.text}
              {inRange(range, row, c.index) && !head ? <span aria-hidden className="pointer-events-none absolute inset-0 bg-tint/12" /> : null}
              {filling !== null && inRange(filling, row, c.index) && !inRange(range, row, c.index) ? <span aria-hidden className="pointer-events-none absolute inset-0 border border-dashed border-tint/50" /> : null}
              {head ? <span aria-hidden className="pointer-events-none absolute inset-0 border-2 border-tint" /> : null}
              {corner && !readOnly && editing === null ? (
                <span
                  aria-hidden
                  data-own-press
                  data-testid="sheet-fill"
                  onPointerDown={(e) => {
                    e.preventDefault();
                    drag.current = { kind: "fill", anchor: sel.anchor };
                  }}
                  className="absolute right-0 bottom-0 z-10 size-2 cursor-crosshair border border-bg bg-tint"
                />
              ) : null}
              {isEdited ? editing.box : null}
            </div>
          );
        })}
      </div>
    );
  };

  let frozenTop = HEAD;
  return (
    <div
      ref={gridRef}
      role="grid"
      aria-label={label}
      aria-rowcount={room.rows + 1}
      aria-colcount={room.cols + 1}
      aria-multiselectable
      aria-readonly={readOnly}
      tabIndex={0}
      data-testid="sheet-grid"
      data-sheet-keys=""
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onMouseDown={(e) => {
        if (taken.current) e.preventDefault();
        taken.current = false;
      }}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={(e) => {
        const cell = (e.target as Element).closest<HTMLElement>("[data-cell]");
        if (cell !== null) onOpen({ row: Number(cell.dataset["row"]), col: Number(cell.dataset["col"]) });
      }}
      className="relative size-full overflow-auto bg-bg text-text outline-none select-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <div className="relative" style={{ width, height: rows.getTotalSize() }}>
        <div className="sticky top-0 z-20 bg-bg" style={{ width, height: top }}>
          <div role="row" aria-rowindex={1} className="absolute left-0 flex" style={{ width, height: HEAD }}>
            <button
              type="button"
              aria-label="Select everything"
              data-own-press
              tabIndex={-1}
              onClick={() => onSelect({ anchor: { row: 0, col: 0 }, head: { row: room.rows - 1, col: room.cols - 1 } })}
              className="sticky left-0 z-10 shrink-0 border-r border-b border-sidebar-line bg-surface outline-none"
              style={{ width: GUTTER }}
            />
            {shownCols.map((c) => (
              <div
                key={c.index}
                role="columnheader"
                aria-colindex={c.index + 2}
                data-col={c.index}
                className={cn("absolute top-0 flex h-full items-center justify-center border-r border-b border-sidebar-line bg-surface text-ui-xs text-text-muted", c.index >= range.from.col && c.index <= range.to.col && "bg-surface-2 text-text")}
                style={{ left: c.start, width: c.size }}
              >
                {colName(c.index)}
                {readOnly ? null : <Edge col={c.index} width={c.size} testId={`sheet-edge-${colName(c.index)}`} onDrag={setDragWidth} onDone={onWidth} />}
              </div>
            ))}
          </div>
          {Array.from({ length: frozen }, (_, row) => {
            const at = frozenTop;
            frozenTop += heightOf(row);
            return line(row, { top: at });
          })}
          {frozen === 0 ? null : <span aria-hidden className="absolute inset-x-0 bottom-0 h-px bg-text-muted/50" />}
        </div>
        {rows.getVirtualItems().map((r) => line(r.index + frozen, { top: r.start }))}
      </div>
    </div>
  );
}

/** A column's right edge, dragged to size it. */
function Edge({ col, width, testId, onDrag, onDone }: { col: number; width: number; testId: string; onDrag: (d: { readonly col: number; readonly width: number } | null) => void; onDone: (col: number, width: number) => void }) {
  const start = useRef<{ readonly x: number; readonly width: number } | null>(null);
  const at = (e: PointerEvent): number => Math.max(SHEET_WIDTH.min, Math.min(SHEET_WIDTH.max, Math.round((start.current?.width ?? width) + e.clientX - (start.current?.x ?? e.clientX))));
  return (
    <span
      aria-hidden
      data-own-press
      data-testid={testId}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = { x: e.clientX, width };
      }}
      onPointerMove={(e) => {
        if (start.current !== null) onDrag({ col, width: at(e) });
      }}
      onPointerUp={(e) => {
        if (start.current === null) return;
        const next = at(e);
        if (next !== start.current.width) onDone(col, next);
        start.current = null;
        onDrag(null);
      }}
      className="absolute inset-y-0 right-0 z-10 w-1.5 cursor-col-resize touch-none hover:bg-tint/50"
    />
  );
}
