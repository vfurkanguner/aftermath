import { type Artifact, awaitsReply, DESIGN_LABEL_MAX, DESIGN_NAME_MAX, type DesignComments, type DesignTarget, type DesignTweak, type GrantedScreen, targetText } from "@aftermath/contracts";
import { type PointerEvent, type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { call } from "@/data/connection";
import { useThreadMeta } from "@/data/store";
import { cn } from "@/lib/utils";
import { frameSrc, SandboxedFrame } from "@/frames/sandboxed-frame";
import { type Box, boundsOf, type CanvasView, fitView, type Size, wheelScale, zoomAt, zoomStep } from "./canvas-view";
import type { DesignEdits } from "./design-edits";
import { FollowerHint, NOTE_COPY, NoteBox, Pin, useAgentLabel } from "./design-notes";
import { type Picked, pickAt, type Point, screenAt, sendHidden, sendTweaks, withTweaks } from "./design-pick";

/*
 * A design's canvas: its screens side by side, each its own page in a sandboxed frame that reaches
 * no network. Scroll or drag moves it, pinch or Command-scroll zooms, and it fits what is there
 * until the owner moves it. The frames take no input: the canvas has the pointer. With Select a click
 * picks an element to ask for a change of; with Comment it pins a comment there. With Move a click
 * takes a screen, and its name is the handle that drags it.
 */

export interface CanvasControls {
  /** Null until the canvas is measured. */
  readonly view: CanvasView | null;
  /** The viewport, once measured. */
  readonly size: Size | null;
  readonly viewportRef: (el: HTMLDivElement | null) => void;
  readonly zoom: (direction: 1 | -1) => void;
  readonly fit: () => void;
  /** All of `box` in the middle, at most at its own size. */
  readonly show: (box: Box) => void;
  readonly change: (next: (view: CanvasView) => CanvasView) => void;
}

/** The view of a design's canvas. It follows what is drawn (fitted) until the owner moves or zooms it. */
export const useCanvas = (screens: readonly GrantedScreen[] | null, page: string): CanvasControls => {
  const [size, setSize] = useState<Size | null>(null);
  // Each page keeps where the owner left it.
  const [views, setViews] = useState<Readonly<Record<string, CanvasView | null>>>({});
  const moved = views[page] ?? null;
  const setMoved = useCallback((next: CanvasView | null): void => setViews((all) => ({ ...all, [page]: next })), [page]);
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
  }, [setMoved]);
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
    show: (box) => size !== null && setMoved(fitView(box, size)),
    zoom: (direction) => size !== null && change((v) => zoomStep(v, direction, size)),
    fit: () => setMoved(null),
    change,
  };
};

/** How far the pointer may slip in a click, in pixels. */
const CLICK_SLOP = 4;
/** How near a line a carried screen falls onto it, in pixels. */
const SNAP = 6;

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
  /** The screen the owner took: what the keys and the menu act on. */
  readonly screen: string | null;
  readonly setScreen: (id: string | null) => void;
  /** The screen whose name is being written. */
  readonly naming: string | null;
  readonly setNaming: (id: string | null) => void;
}

export const useDesignTools = (): DesignTools => {
  const [mode, setModeState] = useState<DesignMode>("move");
  const [spot, setSpot] = useState<Spot | null>(null);
  const [comment, setComment] = useState<string | null>(null);
  const [screen, setScreen] = useState<string | null>(null);
  const [naming, setNaming] = useState<string | null>(null);
  return {
    screen,
    setScreen,
    naming,
    setNaming,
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

/** A drawn screen's frame. It keeps the URL it began with: later values are told to the page. */
function ScreenFrame({ src, name, tweaks, hidden, onFrame }: { src: string; name: string; tweaks: readonly DesignTweak[]; hidden: readonly string[]; onFrame: (el: HTMLIFrameElement | null) => void }) {
  const [first] = useState(() => withTweaks(src, tweaks));
  const frame = useRef<HTMLIFrameElement | null>(null);
  const tell = (): void => {
    sendTweaks(frame.current, tweaks);
    sendHidden(frame.current, hidden);
  };
  useEffect(() => sendTweaks(frame.current, tweaks), [tweaks]);
  useEffect(() => sendHidden(frame.current, hidden), [hidden]);
  return (
    <SandboxedFrame
      ref={(el) => {
        frame.current = el;
        onFrame(el);
      }}
      testId="design-frame"
      src={first}
      title={name}
      height="100%"
      eager
      inert
      onLoad={tell}
    />
  );
}

/** A screen's name as a box; Enter keeps it, Escape leaves the old one. */
export function NameBox({ name, label, className, onDone }: { name: string; label: string; className?: string; onDone: (name: string | null) => void }) {
  const over = useRef(false);
  const done = (next: string | null): void => {
    if (over.current) return;
    over.current = true;
    onDone(next === null || next.trim() === "" || next.trim() === name ? null : next.trim());
  };
  return (
    <input
      ref={(el) => el?.focus()}
      data-testid="design-name-box"
      aria-label={label}
      defaultValue={name}
      maxLength={DESIGN_NAME_MAX}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={(e) => done(e.currentTarget.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") done(e.currentTarget.value);
        else if (e.key === "Escape") done(null);
      }}
      className={cn("min-w-0 rounded-sm bg-surface px-1 text-ui-sm text-text ring-2 ring-ring outline-none select-text", className)}
    />
  );
}

/** The owner's own hand on a few words: written over, they change with no agent. */
function WordsBox({ target, onSave }: { target: DesignTarget | null; onSave: (to: string) => void }) {
  const [text, setText] = useState(target?.label ?? "");
  if (target === null || target.label === "" || target.kind === "image" || target.kind === "field" || target.label.length >= DESIGN_LABEL_MAX) return null;
  const changed = text.trim() !== "" && text.trim() !== target.label;
  return (
    <form
      className="mb-2 flex items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed) onSave(text.trim());
      }}
    >
      <Input data-testid="design-words" aria-label="Its text" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key !== "Escape" && e.stopPropagation()} className="h-8 text-ui-base" />
      {changed ? (
        <Button type="submit" size="xs" data-testid="design-words-save">
          Change text
        </Button>
      ) : null}
    </form>
  );
}

const NOTHING_HIDDEN: readonly string[] = [];

const COMMENT_BOX = { width: 288, height: 128 } as const;

export function DesignCanvas({
  artifact,
  newest,
  screens,
  tweaks,
  canvas,
  tools,
  edits,
  notes,
  frames,
  hidden,
  pointed,
  children,
}: {
  artifact: Artifact;
  newest: boolean;
  /** The open page's, without the hidden ones. */
  screens: readonly GrantedScreen[];
  tweaks: readonly DesignTweak[];
  canvas: CanvasControls;
  /** On the newest version only: an earlier one is only looked at. */
  tools: DesignTools | null;
  edits: DesignEdits;
  notes: DesignComments | null;
  frames: RefObject<Map<string, HTMLIFrameElement>>;
  /** Elements hidden while looking, by screen. */
  hidden: Readonly<Record<string, readonly string[]>>;
  /** What the Layers panel points at. */
  pointed: { readonly screenId: string; readonly box: Box } | null;
  /** What floats over the canvas. */
  children?: ReactNode;
}) {
  const drag = useRef<{ readonly id: number; x: number; y: number; readonly from: Point; moved: boolean; /** Its name was taken: it moves, not the canvas. */ readonly screen: GrantedScreen | null } | null>(null);
  const [carried, setCarried] = useState<{ readonly id: string; readonly x: number; readonly y: number } | null>(null);
  const landed = useRef<{ readonly id: string; readonly x: number; readonly y: number } | null>(null);
  const asking = useRef(false);
  const [hover, setHover] = useState<{ readonly screenId: string; readonly picked: Picked } | null>(null);
  const thread = useThreadMeta(artifact.threadId);
  const labelOf = useAgentLabel();
  // Only the newest version is still being drawn, and only while its chat works.
  const drawing = thread?.status === "running" && newest;
  const { view, size } = canvas;
  const mode = tools?.mode ?? "move";
  const spot = tools?.spot ?? null;

  const at = (e: PointerEvent<HTMLDivElement>): Point => {
    const box = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - box.left, y: e.clientY - box.top };
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0 && e.button !== 1) return;
    const handle = e.target instanceof Element ? e.target.closest("[data-screen-handle]") : null;
    const screen = tools === null || e.button !== 0 ? undefined : screens.find((s) => s.id === handle?.getAttribute("data-screen-handle"));
    if (screen !== undefined) {
      tools?.setScreen(screen.id);
      // What is fitted would move as the screen does.
      canvas.change((v) => v);
    }
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, from: { x: e.clientX, y: e.clientY }, moved: false, screen: screen ?? null };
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
    if (from.screen !== null) {
      if (view === null) return;
      const { screen } = from;
      const to = { id: screen.id, x: Math.round(screen.x + (e.clientX - from.from.x) / view.scale), y: Math.round(screen.y + (e.clientY - from.from.y) / view.scale) };
      // In line with the others when it is close to it.
      const near = (at: number, lines: readonly number[]): number => lines.find((l) => Math.abs(l - at) * view.scale < SNAP) ?? at;
      const others = screens.filter((s) => s.id !== screen.id);
      landed.current = { ...to, x: near(to.x, others.map((s) => s.x)), y: near(to.y, others.map((s) => s.y)) };
      return setCarried(landed.current);
    }
    const dx = e.clientX - from.x;
    const dy = e.clientY - from.y;
    from.x = e.clientX;
    from.y = e.clientY;
    canvas.change((v) => ({ ...v, x: v.x + dx, y: v.y + dy }));
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>): void => {
    const from = drag.current;
    drag.current = null;
    const to = landed.current;
    landed.current = null;
    setCarried(null);
    if (from !== null && from.screen !== null && from.moved && to !== null) return void edits.edit([{ do: "screen", screen: to.id, x: to.x, y: to.y }]);
    if (from === null || from.moved || from.screen !== null || tools === null || view === null) return;
    const found = screenAt(screens, view, at(e));
    if (mode === "move") return tools.setScreen(found?.screen.id ?? null);
    if (found === null || found.screen.rev === null) return tools.setSpot(null);
    const { screen, point } = found;
    void pickAt(frames.current.get(screen.id), screen, point).then((picked) => tools.setSpot({ screenId: screen.id, point, picked }));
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
      onPointerCancel={() => {
        drag.current = null;
        landed.current = null;
        setCarried(null);
      }}
      onPointerLeave={() => setHover(null)}
      onContextMenu={(e) => {
        // The menu is about the screen under the pointer.
        if (tools === null || view === null) return;
        const box = e.currentTarget.getBoundingClientRect();
        const name = e.target instanceof Element ? e.target.closest("[data-screen-handle]")?.getAttribute("data-screen-handle") : undefined;
        tools.setScreen(name ?? screenAt(screens, view, { x: e.clientX - box.left, y: e.clientY - box.top })?.screen.id ?? null);
      }}
      className={cn(
        "design-canvas relative min-h-0 min-w-0 flex-1 touch-none overflow-hidden outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        mode === "move" ? "cursor-grab active:cursor-grabbing" : "cursor-crosshair",
      )}
    >
      {screens.length === 0 ? <EmptyState className="pointer-events-none absolute inset-0" icon="design" title="No screens on this page" description="Ask the agent for one, or show a hidden one in Layers." /> : null}
      {view === null
        ? null
        : screens.map((stored) => {
            const s = carried?.id === stored.id ? { ...stored, ...carried } : stored;
            const src = s.url === null ? null : frameSrc(s.url);
            const taken = tools?.screen === s.id;
            return (
              <figure key={s.id} data-testid="design-screen" data-screen={s.id} data-drawn={s.rev !== null} className="absolute m-0" style={{ left: view.x + s.x * view.scale, top: view.y + s.y * view.scale }}>
                <figcaption className="absolute bottom-full left-0 flex w-full pb-1">
                  {tools?.naming === s.id ? (
                    <span {...own} className="flex w-full min-w-24">
                      <NameBox
                        name={s.name}
                        label="Screen name"
                        className="h-6 w-full"
                        onDone={(name) => {
                          tools.setNaming(null);
                          if (name !== null) void edits.edit([{ do: "screen", screen: s.id, name }]);
                        }}
                      />
                    </span>
                  ) : (
                    <span
                      data-testid="design-screen-name"
                      {...(tools === null ? {} : { "data-screen-handle": s.id })}
                      title={tools === null ? undefined : "Drag to move, double-click to rename"}
                      onDoubleClick={() => tools?.setNaming(s.id)}
                      className={cn("max-w-full truncate rounded-sm px-1 py-0.5 text-ui-sm", taken || spot?.screenId === s.id ? "text-tint" : "text-text-muted", tools !== null && "cursor-move hover:text-text")}
                    >
                      {s.name}
                    </span>
                  )}
                </figcaption>
                <div className={cn("overflow-hidden rounded-lg border bg-surface", taken ? "border-tint ring-1 ring-tint" : "border-border")} style={{ width: s.width * view.scale, height: s.height * view.scale }}>
                  {src === null ? (
                    <div className="flex size-full items-center justify-center text-ui-sm text-text-muted">{s.rev === null ? (drawing ? "Drawing" : "Not drawn yet") : "Couldn't show it"}</div>
                  ) : (
                    <div className="pointer-events-none origin-top-left" style={{ width: s.width, height: s.height, transform: `scale(${view.scale})` }}>
                      <ScreenFrame
                        key={src}
                        src={src}
                        name={s.name}
                        tweaks={tweaks}
                        hidden={hidden[s.id] ?? NOTHING_HIDDEN}
                        onFrame={(el) => {
                          if (el === null) frames.current.delete(s.id);
                          else frames.current.set(s.id, el);
                        }}
                      />
                    </div>
                  )}
                </div>
              </figure>
            );
          })}
      {mode === "move" || hover === null ? null : outline(hover.screenId, hover.picked.box, false)}
      {pointed === null ? null : outline(pointed.screenId, pointed.box, false)}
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
        <div {...own} data-testid="design-request" className="absolute inset-x-2 bottom-16 mx-auto max-w-150 cursor-auto rounded-xl border border-menu-border bg-menu-bg p-3 shadow-menu select-text">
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
          <WordsBox key={`${spot.screenId} ${target?.selector} words`} target={target} onSave={(to) => edits.edit([{ do: "words", screen: spot.screenId, from: target?.label ?? "", to }]).then((ok) => ok && tools.setSpot(null))} />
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
      <div {...own} onContextMenu={(e) => e.stopPropagation()} className="contents cursor-auto">{children}</div>
    </div>
  );
}
