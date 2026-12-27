import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import type { Box, CanvasView } from "./canvas-view";
import { type Handle, HANDLES, type SnapLine } from "./design-geometry";

/* What is drawn over a design's canvas while a hand selects, carries or resizes. Places are the canvas's own. */

const placed = (view: CanvasView, b: Box) => ({ left: view.x + b.x * view.scale, top: view.y + b.y * view.scale, width: b.width * view.scale, height: b.height * view.scale });

export const Band = ({ view, box }: { view: CanvasView; box: Box }) => <div data-testid="design-band" className="pointer-events-none absolute border border-tint bg-tint/15" style={placed(view, box)} />;
/** Where a copy will stand, or what a selection of several takes up. */
export const Frame = ({ view, box, testId }: { view: CanvasView; box: Box; testId: string }) => <div data-testid={testId} className="pointer-events-none absolute border border-dashed border-tint" style={placed(view, box)} />;

/** Smaller than this on the screen, only the corner at its end is a handle. */
const ROOM = 28;
const PLACES: Readonly<Record<Handle, string>> = {
  nw: "-top-1.5 -left-1.5 size-3 cursor-nwse-resize",
  ne: "-top-1.5 -right-1.5 size-3 cursor-nesw-resize",
  se: "-right-1.5 -bottom-1.5 size-3 cursor-nwse-resize",
  sw: "-bottom-1.5 -left-1.5 size-3 cursor-nesw-resize",
  n: "inset-x-1.5 -top-1 h-2 cursor-ns-resize",
  s: "inset-x-1.5 -bottom-1 h-2 cursor-ns-resize",
  e: "inset-y-1.5 -right-1 w-2 cursor-ew-resize",
  w: "inset-y-1.5 -left-1 w-2 cursor-ew-resize",
};
/** The sides are taken along their whole length, the corners by their squares. */
export function Handles({ view, box, only }: { view: CanvasView; box: Box; /** An element in a row or a column grows at its end only. */ only?: readonly Handle[] }) {
  const at = placed(view, box);
  const small = at.width < ROOM || at.height < ROOM;
  return (
    <div className="pointer-events-none absolute" style={at}>
      {HANDLES.filter((h) => (small ? h === "se" : (only ?? HANDLES).includes(h))).map((h) => (
        <span key={h} data-design-handle={h} data-testid="design-handle" className={cn("pointer-events-auto absolute flex items-center justify-center", PLACES[h])}>
          {h.length === 2 ? <span className="size-2 rounded-xs border border-tint bg-surface" /> : null}
        </span>
      ))}
    </div>
  );
}

/** Lines carried things fell in with, or with `measured` the free space along them. */
export function Lines({ view, lines, measured = false }: { view: CanvasView; lines: readonly SnapLine[]; measured?: boolean }): ReactNode {
  return lines.map((l) => {
    const upright = l.axis === "x";
    const length = (l.to - l.from) * view.scale;
    const left = view.x + (upright ? l.at : l.from) * view.scale;
    const top = view.y + (upright ? l.from : l.at) * view.scale;
    return (
      <div key={`${l.axis} ${l.at} ${l.from}`} data-testid={measured ? "design-distance" : "design-snap-line"} className="pointer-events-none absolute flex items-center justify-center bg-status-danger" style={{ left, top, width: upright ? 1 : length, height: upright ? length : 1 }}>
        {measured ? <span className="shrink-0 rounded-sm bg-status-danger px-1 text-ui-sm text-surface tabular-nums">{Math.round(l.to - l.from)}</span> : null}
      </div>
    );
  });
}

export const SizeTag = ({ view, box }: { view: CanvasView; box: Box }) => {
  const at = placed(view, box);
  return (
    <span data-testid="design-size" className="pointer-events-none absolute -translate-x-1/2 rounded-sm bg-tint px-1.5 py-0.5 text-ui-sm whitespace-nowrap text-surface tabular-nums" style={{ left: at.left + at.width / 2, top: at.top + at.height + 8 }}>
      {Math.round(box.width)} × {Math.round(box.height)}
    </span>
  );
};
