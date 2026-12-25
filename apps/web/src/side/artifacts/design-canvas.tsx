import type { Artifact, GrantedScreen } from "@aftermath/contracts";
import { type KeyboardEvent, type PointerEvent, useCallback, useEffect, useRef, useState } from "react";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { ToolbarButton } from "@/components/ui/toolbar";
import { call } from "@/data/connection";
import { useThreadMeta } from "@/data/store";
import { frameSrc, SandboxedFrame } from "@/frames/sandboxed-frame";
import { boundsOf, type CanvasView, fitView, type Size, wheelScale, zoomAt, zoomStep } from "./canvas-view";

/*
 * A design's canvas: its screens side by side, each its own page in a sandboxed frame that reaches
 * no network. Scroll or drag moves it, pinch or Command-scroll zooms, and it fits what is there
 * until the owner moves it. The frames take no input: the canvas has the pointer.
 */

export interface DesignState {
  /** Null while it loads. */
  readonly screens: readonly GrantedScreen[] | null;
  readonly failed: boolean;
}

/**
 * One version's screens, read again as an agent draws (`updatedMs`). A screen keeps its frame's URL
 * while its drawing stays the same, so drawing one never reloads the others.
 */
export const useDesign = (artifact: Artifact | undefined, version: number | undefined, attempt: number): DesignState => {
  const [state, setState] = useState<DesignState>({ screens: null, failed: false });
  const urls = useRef(new Map<string, string>());
  const id = artifact?.kind === "design" ? artifact.id : undefined;
  const updatedMs = artifact?.updatedMs;
  const lastAttempt = useRef(attempt);
  useEffect(() => {
    if (id === undefined || version === undefined) return;
    if (lastAttempt.current !== attempt) {
      lastAttempt.current = attempt;
      urls.current.clear();
    }
    let stale = false;
    void call((c) => c.GetDesign({ id, version })).then((r) => {
      if (stale) return;
      if (!r.ok) return setState({ screens: null, failed: true });
      const kept = urls.current;
      const next = new Map<string, string>();
      const screens = r.value.map((s) => {
        if (s.url === null) return s;
        const key = `${s.id}@${s.rev}`;
        const url = kept.get(key) ?? s.url;
        next.set(key, url);
        return { ...s, url };
      });
      urls.current = next;
      setState({ screens, failed: false });
    });
    return () => {
      stale = true;
    };
  }, [id, version, updatedMs, attempt]);
  return state;
};

export interface CanvasControls {
  /** Null until the canvas is measured. */
  readonly view: CanvasView | null;
  readonly viewportRef: (el: HTMLDivElement | null) => void;
  readonly zoom: (direction: 1 | -1) => void;
  readonly fit: () => void;
  readonly change: (next: (view: CanvasView) => CanvasView) => void;
}

/** The view of a design's canvas. It follows what is drawn (fitted) until the owner moves or zooms it. */
export const useCanvas = (screens: readonly GrantedScreen[] | null): CanvasControls => {
  const [size, setSize] = useState<Size | null>(null);
  const [moved, setMoved] = useState<CanvasView | null>(null);
  const box = screens === null ? null : boundsOf(screens);
  const fitted = box === null || size === null || size.width === 0 || size.height === 0 ? null : fitView(box, size);
  const view = fitted === null ? null : (moved ?? fitted);
  const current = useRef(view);
  current.current = view;
  const change = useCallback((next: (view: CanvasView) => CanvasView): void => {
    if (current.current === null) return;
    // Two events in one frame build on each other.
    current.current = next(current.current);
    setMoved(current.current);
  }, []);
  const element = useRef<HTMLDivElement | null>(null);
  const observer = useRef<ResizeObserver | null>(null);
  const viewportRef = useCallback(
    (el: HTMLDivElement | null): void => {
      observer.current?.disconnect();
      observer.current = null;
      element.current?.removeEventListener("wheel", onWheel);
      element.current = el;
      if (el === null) return;
      observer.current = new ResizeObserver(() => setSize({ width: el.clientWidth, height: el.clientHeight }));
      observer.current.observe(el);
      // Not React's: its wheel listener is passive, and the page must not zoom or scroll with it.
      el.addEventListener("wheel", onWheel, { passive: false });
      function onWheel(this: HTMLDivElement, e: WheelEvent): void {
        e.preventDefault();
        const at = this.getBoundingClientRect();
        change((v) =>
          e.ctrlKey || e.metaKey
            ? zoomAt(v, wheelScale(v.scale, e.deltaY), { x: e.clientX - at.left, y: e.clientY - at.top })
            : { ...v, x: v.x - e.deltaX, y: v.y - e.deltaY },
        );
      }
    },
    [change],
  );
  return {
    view,
    viewportRef,
    zoom: (direction) => size !== null && change((v) => zoomStep(v, direction, size)),
    fit: () => setMoved(null),
    change,
  };
};

export function ZoomControls({ canvas }: { canvas: CanvasControls }) {
  if (canvas.view === null) return null;
  return (
    <>
      <ToolbarButton aria-label="Zoom out" data-testid="design-zoom-out" className="w-7 px-0" onClick={() => canvas.zoom(-1)}>
        <Icon name="minus" />
      </ToolbarButton>
      <ToolbarButton aria-label="Fit to the panel" title="Fit to the panel" data-testid="design-zoom" className="w-12 px-0 tabular-nums" onClick={canvas.fit}>
        {Math.round(canvas.view.scale * 100)}%
      </ToolbarButton>
      <ToolbarButton aria-label="Zoom in" data-testid="design-zoom-in" className="w-7 px-0" onClick={() => canvas.zoom(1)}>
        <Icon name="add" />
      </ToolbarButton>
    </>
  );
}

const ARROW_STEP = 60;
const ARROWS: Readonly<Record<string, readonly [number, number]>> = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };

export function DesignCanvas({ artifact, newest, screens, canvas }: { artifact: Artifact; newest: boolean; screens: readonly GrantedScreen[]; canvas: CanvasControls }) {
  const drag = useRef<{ readonly id: number; x: number; y: number } | null>(null);
  // Only the newest version is still being drawn, and only while its chat works.
  const drawing = useThreadMeta(artifact.threadId)?.status === "running" && newest;
  if (screens.length === 0) return <EmptyState className="flex-1" icon="design" title="No screens" description="This version of the design has none." />;
  const { view } = canvas;

  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0 && e.button !== 1) return;
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    const from = drag.current;
    if (from === null || from.id !== e.pointerId) return;
    const dx = e.clientX - from.x;
    const dy = e.clientY - from.y;
    from.x = e.clientX;
    from.y = e.clientY;
    canvas.change((v) => ({ ...v, x: v.x + dx, y: v.y + dy }));
  };
  const onPointerEnd = (): void => {
    drag.current = null;
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const arrow = ARROWS[e.key];
    if (arrow !== undefined) canvas.change((v) => ({ ...v, x: v.x + arrow[0] * ARROW_STEP, y: v.y + arrow[1] * ARROW_STEP }));
    else if (e.key === "+" || e.key === "=") canvas.zoom(1);
    else if (e.key === "-") canvas.zoom(-1);
    else if (e.key === "0") canvas.fit();
    else return;
    e.preventDefault();
  };

  return (
    <div
      ref={canvas.viewportRef}
      data-testid="design-canvas"
      role="group"
      aria-label={`${artifact.title}, design canvas`}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onKeyDown={onKeyDown}
      className="design-canvas relative min-h-0 flex-1 cursor-grab touch-none overflow-hidden outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:cursor-grabbing"
    >
      {view === null
        ? null
        : screens.map((s) => {
            const src = s.url === null ? null : frameSrc(s.url);
            return (
              <figure key={s.id} data-testid="design-screen" data-screen={s.id} data-drawn={s.rev !== null} className="absolute m-0" style={{ left: view.x + s.x * view.scale, top: view.y + s.y * view.scale }}>
                <figcaption className="absolute bottom-full left-0 truncate pb-2 text-ui-sm text-text-muted" style={{ maxWidth: s.width * view.scale }}>
                  {s.name}
                </figcaption>
                <div className="overflow-hidden rounded-lg border border-border bg-surface" style={{ width: s.width * view.scale, height: s.height * view.scale }}>
                  {src === null ? (
                    <div className="flex size-full items-center justify-center text-ui-sm text-text-muted">{s.rev === null ? (drawing ? "Drawing" : "Not drawn yet") : "Couldn't show it"}</div>
                  ) : (
                    <div className="pointer-events-none origin-top-left" style={{ width: s.width, height: s.height, transform: `scale(${view.scale})` }}>
                      <SandboxedFrame key={src} testId="design-frame" src={src} title={s.name} height="100%" eager inert />
                    </div>
                  )}
                </div>
              </figure>
            );
          })}
    </div>
  );
}
