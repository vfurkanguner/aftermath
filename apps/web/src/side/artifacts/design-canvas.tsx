import { type Artifact, awaitsReply, type DesignComments, type DesignTarget, type GrantedScreen, targetText } from "@aftermath/contracts";
import { type KeyboardEvent, type PointerEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { ToolbarButton } from "@/components/ui/toolbar";
import { call } from "@/data/connection";
import { useThreadMeta } from "@/data/store";
import { cn } from "@/lib/utils";
import { frameSrc, SandboxedFrame } from "@/frames/sandboxed-frame";
import { type Box, boundsOf, type CanvasView, fitView, type Size, wheelScale, zoomAt, zoomStep } from "./canvas-view";
import { FollowerHint, NOTE_COPY, NoteBox, Pin, useAgentLabel } from "./design-notes";
import { type Picked, pickAt, type Point, screenAt } from "./design-pick";

/*
 * A design's canvas: its screens side by side, each its own page in a sandboxed frame that reaches
 * no network. Scroll or drag moves it, pinch or Command-scroll zooms, and it fits what is there
 * until the owner moves it. The frames take no input: the canvas has the pointer. With Select a click
 * picks an element to ask for a change of; with Comment it pins a comment there.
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
  /** The viewport, once measured. */
  readonly size: Size | null;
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
    size,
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
      <ToolbarButton aria-label="Zoom out" data-testid="design-zoom-out" className="hidden w-7 px-0 @md/design:inline-flex" onClick={() => canvas.zoom(-1)}>
        <Icon name="minus" />
      </ToolbarButton>
      <ToolbarButton aria-label="Fit to the panel" title="Fit to the panel" data-testid="design-zoom" className="w-12 px-0 tabular-nums" onClick={canvas.fit}>
        {Math.round(canvas.view.scale * 100)}%
      </ToolbarButton>
      <ToolbarButton aria-label="Zoom in" data-testid="design-zoom-in" className="hidden w-7 px-0 @md/design:inline-flex" onClick={() => canvas.zoom(1)}>
        <Icon name="add" />
      </ToolbarButton>
    </>
  );
}

const ARROW_STEP = 60;
const ARROWS: Readonly<Record<string, readonly [number, number]>> = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };

/** How far the pointer may slip in a click, in pixels. */
const CLICK_SLOP = 4;

export type DesignMode = "move" | "select" | "comment";

/** A place the owner clicked with Select or Comment. */
export interface Spot {
  readonly screenId: string;
  readonly point: Point;
  readonly picked: Picked | null;
}

export interface DesignTools {
  readonly mode: DesignMode;
  readonly setMode: (mode: DesignMode) => void;
  readonly spot: Spot | null;
  readonly setSpot: (spot: Spot | null) => void;
  /** The comment open in the panel. */
  readonly comment: string | null;
  readonly openComment: (id: string) => void;
}

export const useDesignTools = (): DesignTools => {
  const [mode, setModeState] = useState<DesignMode>("move");
  const [spot, setSpot] = useState<Spot | null>(null);
  const [comment, setComment] = useState<string | null>(null);
  return {
    mode,
    setMode: (next) => {
      setModeState(next);
      setSpot(null);
    },
    spot,
    setSpot,
    comment,
    openComment: (id) => {
      setModeState("comment");
      setSpot(null);
      setComment(id);
    },
  };
};

export function ModeButtons({ tools }: { tools: DesignTools }) {
  const button = (mode: "select" | "comment", label: string, icon: "select" | "chatCircle"): ReactNode => (
    <ToolbarButton
      aria-label={label}
      aria-pressed={tools.mode === mode}
      data-state={tools.mode === mode ? "on" : "off"}
      title={mode === "select" ? "Pick something and say what to change" : "Comment on a screen"}
      data-testid={`design-mode-${mode}`}
      onClick={() => tools.setMode(tools.mode === mode ? "move" : mode)}
    >
      <Icon name={icon} />
      <span className="hidden @3xl/design:inline">{label}</span>
    </ToolbarButton>
  );
  return (
    <>
      {button("select", "Select", "select")}
      {button("comment", "Comment", "chatCircle")}
    </>
  );
}

const COMMENT_BOX = { width: 288, height: 128 } as const;

export function DesignCanvas({
  artifact,
  newest,
  screens,
  canvas,
  tools,
  notes,
}: {
  artifact: Artifact;
  newest: boolean;
  screens: readonly GrantedScreen[];
  canvas: CanvasControls;
  /** On the newest version only: an earlier one is only looked at. */
  tools: DesignTools | null;
  notes: DesignComments | null;
}) {
  const drag = useRef<{ readonly id: number; x: number; y: number; readonly from: Point; moved: boolean } | null>(null);
  const frames = useRef(new Map<string, HTMLIFrameElement>());
  const asking = useRef(false);
  const [hover, setHover] = useState<{ readonly screenId: string; readonly picked: Picked } | null>(null);
  const thread = useThreadMeta(artifact.threadId);
  const labelOf = useAgentLabel();
  // Only the newest version is still being drawn, and only while its chat works.
  const drawing = thread?.status === "running" && newest;
  if (screens.length === 0) return <EmptyState className="flex-1" icon="design" title="No screens" description="This version of the design has none." />;
  const { view, size } = canvas;
  const mode = tools?.mode ?? "move";
  const spot = tools?.spot ?? null;

  const at = (e: PointerEvent<HTMLDivElement>): Point => {
    const box = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0 && e.button !== 1) return;
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, from: { x: e.clientX, y: e.clientY }, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    const from = drag.current;
    if (from === null) {
      if (mode === "move" || view === null || asking.current) return;
      const found = screenAt(screens, view, at(e));
      if (found === null) return setHover(null);
      // One question at a time: the pointer's next move asks again.
      asking.current = true;
      void pickAt(frames.current.get(found.screen.id), found.screen, found.point).then((picked) => {
        asking.current = false;
        setHover(picked === null ? null : { screenId: found.screen.id, picked });
      });
      return;
    }
    if (from.id !== e.pointerId) return;
    if (!from.moved && Math.hypot(e.clientX - from.from.x, e.clientY - from.from.y) < CLICK_SLOP) return;
    from.moved = true;
    const dx = e.clientX - from.x;
    const dy = e.clientY - from.y;
    from.x = e.clientX;
    from.y = e.clientY;
    canvas.change((v) => ({ ...v, x: v.x + dx, y: v.y + dy }));
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>): void => {
    const from = drag.current;
    drag.current = null;
    if (from === null || from.moved || mode === "move" || tools === null || view === null) return;
    const found = screenAt(screens, view, at(e));
    if (found === null || found.screen.rev === null) return tools.setSpot(null);
    const { screen, point } = found;
    void pickAt(frames.current.get(screen.id), screen, point).then((picked) => tools.setSpot({ screenId: screen.id, point, picked }));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    // A key pressed in a pin or a box over the canvas is theirs.
    if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey) return;
    const arrow = ARROWS[e.key];
    if (arrow !== undefined) canvas.change((v) => ({ ...v, x: v.x + arrow[0] * ARROW_STEP, y: v.y + arrow[1] * ARROW_STEP }));
    else if (e.key === "+" || e.key === "=") canvas.zoom(1);
    else if (e.key === "-") canvas.zoom(-1);
    else if (e.key === "0") canvas.fit();
    else if (e.key === "Escape" && mode !== "move") tools?.setMode("move");
    else return;
    e.preventDefault();
  };
  const screenOf = (id: string): GrantedScreen | undefined => screens.find((s) => s.id === id);
  /** A place in a screen, in the viewport. */
  const placeOf = (screenId: string, point: Point): Point | null => {
    const s = screenOf(screenId);
    return s === undefined || view === null ? null : { x: view.x + (s.x + point.x) * view.scale, y: view.y + (s.y + point.y) * view.scale };
  };
  const outline = (screenId: string, box: Box, strong: boolean): ReactNode => {
    const place = placeOf(screenId, box);
    if (place === null || view === null) return null;
    return (
      <div
        data-testid={strong ? "design-picked" : "design-hover"}
        className={cn("pointer-events-none absolute rounded-sm border-tint", strong ? "border-2" : "border")}
        style={{ left: place.x - 2, top: place.y - 2, width: box.width * view.scale + 4, height: box.height * view.scale + 4 }}
      />
    );
  };
  const target: DesignTarget | null = spot?.picked?.target ?? null;
  const pin = spot === null ? null : placeOf(spot.screenId, spot.point);
  const clamp = (v: number, max: number): number => Math.max(8, Math.min(v, max - 8));
  // What sits over the canvas keeps its own pointer.
  const own = { onPointerDown: (e: PointerEvent) => e.stopPropagation(), onPointerMove: (e: PointerEvent) => e.stopPropagation(), onPointerUp: (e: PointerEvent) => e.stopPropagation() };

  return (
    <div
      ref={canvas.viewportRef}
      data-testid="design-canvas"
      data-mode={mode}
      role="group"
      aria-label={`${artifact.title}, design canvas`}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => (drag.current = null)}
      onPointerLeave={() => setHover(null)}
      onKeyDown={onKeyDown}
      className={cn(
        "design-canvas relative min-h-0 min-w-0 flex-1 touch-none overflow-hidden outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        mode === "move" ? "cursor-grab active:cursor-grabbing" : "cursor-crosshair",
      )}
    >
      {view === null
        ? null
        : screens.map((s) => {
            const src = s.url === null ? null : frameSrc(s.url);
            return (
              <figure key={s.id} data-testid="design-screen" data-screen={s.id} data-drawn={s.rev !== null} className="absolute m-0" style={{ left: view.x + s.x * view.scale, top: view.y + s.y * view.scale }}>
                <figcaption className={cn("absolute bottom-full left-0 truncate pb-2 text-ui-sm", spot?.screenId === s.id ? "text-tint" : "text-text-muted")} style={{ maxWidth: s.width * view.scale }}>
                  {s.name}
                </figcaption>
                <div className="overflow-hidden rounded-lg border border-border bg-surface" style={{ width: s.width * view.scale, height: s.height * view.scale }}>
                  {src === null ? (
                    <div className="flex size-full items-center justify-center text-ui-sm text-text-muted">{s.rev === null ? (drawing ? "Drawing" : "Not drawn yet") : "Couldn't show it"}</div>
                  ) : (
                    <div className="pointer-events-none origin-top-left" style={{ width: s.width, height: s.height, transform: `scale(${view.scale})` }}>
                      <SandboxedFrame
                        key={src}
                        ref={(el) => {
                          if (el === null) frames.current.delete(s.id);
                          else frames.current.set(s.id, el);
                        }}
                        testId="design-frame"
                        src={src}
                        title={s.name}
                        height="100%"
                        eager
                        inert
                      />
                    </div>
                  )}
                </div>
              </figure>
            );
          })}
      {mode === "move" || hover === null ? null : outline(hover.screenId, hover.picked.box, false)}
      {spot?.picked == null ? null : outline(spot.screenId, spot.picked.box, true)}
      {tools === null
        ? null
        : notes?.comments
            .filter((c) => !c.resolved)
            .map((c) => {
              const place = placeOf(c.screenId, c);
              return place === null ? null : (
                <button
                  key={c.id}
                  type="button"
                  data-testid="design-pin"
                  aria-label={`Comment ${c.number} on ${c.screenName}`}
                  {...own}
                  onClick={() => tools.openComment(c.id)}
                  className={cn("absolute -translate-y-full cursor-pointer rounded-full rounded-bl-sm outline-none focus-visible:ring-2 focus-visible:ring-ring", tools.comment === c.id && mode === "comment" && "ring-2 ring-tint")}
                  style={{ left: place.x, top: place.y }}
                >
                  <Pin comment={{ number: c.number, open: awaitsReply(c) }} />
                </button>
              );
            })}
      {mode === "comment" && spot !== null && pin !== null && size !== null && notes !== null && tools !== null ? (
        <div
          {...own}
          data-testid="design-comment-draft"
          className="absolute cursor-auto rounded-xl border border-menu-border bg-menu-bg p-3 shadow-menu select-text"
          style={{ width: Math.min(COMMENT_BOX.width, size.width - 16), left: clamp(pin.x + 12, size.width - COMMENT_BOX.width), top: clamp(pin.y + 12, size.height - COMMENT_BOX.height) }}
        >
          <NoteBox
            key={`${spot.screenId} ${spot.point.x} ${spot.point.y}`}
            testId="design-comment-box"
            label={`Comment on ${screenOf(spot.screenId)?.name ?? "the screen"}`}
            placeholder={target === null || target.label === "" ? "Comment" : `Comment on ${targetText(target)}`}
            submit="Comment"
            hint={<FollowerHint follower={notes.follower} />}
            failure={NOTE_COPY.saveFailed}
            autoFocus
            onCancel={() => tools.setSpot(null)}
            onSend={async (text) => {
              const r = await call((c) => c.AddDesignComment({ id: artifact.id, screenId: spot.screenId, x: spot.point.x, y: spot.point.y, target, text }));
              if (r.ok) tools.openComment(r.value);
              return r.ok;
            }}
          />
        </div>
      ) : null}
      {mode === "select" && spot !== null && tools !== null ? (
        <div {...own} data-testid="design-request" className="absolute inset-x-2 bottom-3 mx-auto max-w-150 cursor-auto rounded-xl border border-menu-border bg-menu-bg p-3 shadow-menu select-text">
          <div className="mb-2 flex w-fit max-w-full items-center gap-1.5 rounded-md border border-tint px-2 py-1 text-ui-sm">
            <Icon name="select" size="sm" aria-hidden />
            <span data-testid="design-request-target" className="truncate text-text">
              {target === null || target.label === "" ? (screenOf(spot.screenId)?.name ?? "") : target.label}
              {target === null || target.label === "" ? null : (
                <span className="text-text-muted">
                  {" "}
                  {target.kind} in {screenOf(spot.screenId)?.name}
                </span>
              )}
            </span>
            <button type="button" aria-label="Clear the selection" onClick={() => tools.setSpot(null)} className="rounded-sm text-text-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring">
              <Icon name="close" size="sm" />
            </button>
          </div>
          <NoteBox
            key={`${spot.screenId} ${spot.point.x} ${spot.point.y}`}
            testId="design-request-box"
            label="What to change"
            placeholder="What should change?"
            submit="Send"
            hint={
              thread === undefined ? (
                "This design's chat was deleted"
              ) : (
                <>
                  <AgentLogoMark agent={thread.agent} size="sm" />
                  {labelOf(thread.agent)}
                </>
              )
            }
            failure={NOTE_COPY.sendFailed}
            autoFocus
            onCancel={() => tools.setSpot(null)}
            onSend={async (text) => {
              const r = await call((c) => c.SendDesignRequest({ id: artifact.id, screenId: spot.screenId, target, text }));
              if (r.ok) tools.setSpot(null);
              return r.ok;
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
