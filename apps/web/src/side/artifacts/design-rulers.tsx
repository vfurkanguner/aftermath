import type { DesignEdit, DesignGuide } from "@aftermath/contracts";
import { type KeyboardEvent, type PointerEvent, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import type { CanvasView, Size } from "./canvas-view";
import { RULER, rulerMarks } from "./design-guides";

/*
 * Rulers along the canvas and the page's guides. A guide is drawn out of a ruler, dragged where it
 * should be, and dragged back onto the ruler to take it away. Screens fall in with it.
 */

type Axis = DesignGuide["axis"];
interface Held {
  readonly guide: string;
  readonly axis: Axis;
  readonly at: number;
  /** Over its ruler: let go there, it is taken away. */
  readonly off: boolean;
}

export function Rulers({ view, size, guides, page, onEdit }: { view: CanvasView; size: Size; guides: readonly DesignGuide[]; page: string; /** Null: only looked at. */ onEdit: ((edit: DesignEdit) => void) | null }) {
  const root = useRef<HTMLDivElement>(null);
  const [held, setHeld] = useState<Held | null>(null);
  const now = useRef<Held | null>(null);
  const hold = (next: Held | null): void => {
    now.current = next;
    setHeld(next);
  };
  const begin = (e: PointerEvent, guide: string, axis: Axis, at: number): void => {
    e.stopPropagation();
    if (onEdit === null || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    hold({ guide, axis, at, off: !guides.some((g) => g.id === guide) });
  };
  const move = (e: PointerEvent): void => {
    e.stopPropagation();
    const from = now.current;
    const box = root.current?.getBoundingClientRect();
    if (from === null || box === undefined) return;
    const along = from.axis === "x" ? e.clientX - box.left : e.clientY - box.top;
    hold({ ...from, at: Math.round((along - (from.axis === "x" ? view.x : view.y)) / view.scale), off: along < RULER });
  };
  const end = (e: PointerEvent): void => {
    e.stopPropagation();
    const last = now.current;
    hold(null);
    if (last === null || onEdit === null) return;
    const there = guides.find((g) => g.id === last.guide);
    if (last.off) {
      if (there !== undefined) onEdit({ do: "remove-guide", guide: last.guide });
    } else if (there?.at !== last.at) onEdit({ do: "guide", guide: last.guide, page, axis: last.axis, at: last.at });
  };
  const pointer = { onPointerMove: move, onPointerUp: end, onPointerCancel: () => hold(null) };
  const ruler = (axis: Axis) => {
    // The ruler along the top makes level guides, the one at the side upright ones.
    const makes: Axis = axis === "x" ? "y" : "x";
    return (
      <div
        data-testid={`design-ruler-${axis}`}
        title={onEdit === null ? undefined : "Drag a guide out of the ruler"}
        onPointerDown={(e) => begin(e, `g-${crypto.randomUUID().slice(0, 8)}`, makes, 0)}
        {...pointer}
        className={cn("pointer-events-auto absolute top-0 left-0 overflow-hidden border-border bg-surface text-ui-xs text-text-muted select-none", axis === "x" ? "right-0 cursor-ns-resize border-b" : "bottom-0 cursor-ew-resize border-r")}
        style={axis === "x" ? { height: RULER } : { width: RULER }}
      >
        {rulerMarks(axis === "x" ? view.x : view.y, view.scale, axis === "x" ? size.width : size.height).map((m) => (
          <span key={m.value} className={cn("absolute border-border tabular-nums", axis === "x" ? "inset-y-0 border-l pl-1" : "inset-x-0 border-t pt-1")} style={axis === "x" ? { left: m.at } : { top: m.at, writingMode: "vertical-rl" }}>
            {m.value}
          </span>
        ))}
      </div>
    );
  };
  const shown = [...guides.map((g) => (held?.guide === g.id ? { ...g, at: held.at } : g)), ...(held === null || guides.some((g) => g.id === held.guide) ? [] : [{ id: held.guide, axis: held.axis, at: held.at }])];
  return (
    <div ref={root} className="pointer-events-none absolute inset-0 overflow-hidden">
      {shown.map((g) => {
        const at = g.axis === "x" ? view.x + g.at * view.scale : view.y + g.at * view.scale;
        const upright = g.axis === "x";
        return (
          <div
            key={g.id}
            role="separator"
            aria-orientation={upright ? "vertical" : "horizontal"}
            aria-label={`Guide at ${g.at}`}
            aria-valuenow={g.at}
            tabIndex={onEdit === null ? -1 : 0}
            data-testid="design-guide"
            data-axis={g.axis}
            data-at={g.at}
            onPointerDown={(e) => begin(e, g.id, g.axis, g.at)}
            {...pointer}
            onKeyDown={(e: KeyboardEvent) => {
              if (onEdit === null) return;
              const by = ({ ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 } as Readonly<Record<string, number>>)[e.key];
              if (by !== undefined) onEdit({ do: "guide", guide: g.id, page, axis: g.axis, at: g.at + by * (e.shiftKey ? 10 : 1) });
              else if (e.key === "Backspace" || e.key === "Delete") onEdit({ do: "remove-guide", guide: g.id });
              else return;
              e.preventDefault();
              e.stopPropagation();
            }}
            className={cn("group pointer-events-auto absolute flex justify-center outline-none", upright ? "inset-y-0 w-2 -translate-x-1/2 cursor-ew-resize" : "inset-x-0 h-2 -translate-y-1/2 cursor-ns-resize flex-col", held?.guide === g.id && held.off && "opacity-40")}
            style={upright ? { left: at } : { top: at }}
          >
            <span className={cn("bg-tint group-focus-visible:ring-2 group-focus-visible:ring-ring", upright ? "h-full w-px" : "h-px w-full")} />
            {held?.guide === g.id ? <span className={cn("absolute rounded-sm bg-tint px-1 text-ui-xs text-bg tabular-nums", upright ? "top-7 left-2" : "top-2 left-7")}>{g.at}</span> : null}
          </div>
        );
      })}
      {ruler("x")}
      {ruler("y")}
    </div>
  );
}
