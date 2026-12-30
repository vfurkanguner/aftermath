import { IS_MAC, modHeld } from "@/lib/os";
import { type Artifact, awaitsReply, DESIGN_LABEL_MAX, DESIGN_NAME_MAX, DESIGN_SIZE, type DesignComments, type DesignEdit, type DesignGrid, type DesignGuide, type DesignTarget, type DesignTweak, gridColumns, type GrantedScreen, pageOfPlace, placeOnPage, targetText, withGroups } from "@aftermath/contracts";
import { type CSSProperties, Fragment, type MouseEvent, type PointerEvent, type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { call } from "@/data/connection";
import { useThreadMeta } from "@/data/store";
import { cn } from "@/lib/utils";
import { screenSrc, SandboxedFrame } from "@/frames/sandboxed-frame";
import { type Box, boundsOf, type CanvasView, fitView, type Size, wheelScale, zoomAt, zoomStep } from "./canvas-view";
import { isRemoteWindow } from "@/remote/remote-config";
import type { DesignEdits } from "./design-edits";
import { FollowerHint, NOTE_COPY, NoteBox, Pin, useAgentLabel } from "./design-notes";
import { boxOf, distances, type Handle, hasPoint, layersIn, resizedAll, type SnapLine, snapped, touches, translated } from "./design-geometry";
import { passesBox } from "./design-keys";
import { pathsCopied } from "./design-paths";
import { pushNoticeToast } from "@/board/toast-store";
import { Rulers } from "./design-rulers";
import type { ElementStyles } from "./design-properties-panel";
import { Band, Frame, Handles, Lines, SizeTag } from "./design-selection";
import { askDrop, askLayers, askNear, askWords, type Inspected, type Layer, type Picked, pickAt, type Point, screenAt, sendHidden, sendTweaks, tellWords, type WordsAt, withTweaks } from "./design-pick";

/*
 * A design's canvas: its screens side by side, each its own page in a sandboxed frame that reaches
 * no network. Scroll or drag moves it, pinch or Command-scroll zooms, and it fits what is there
 * until the owner moves it. The frames take no input: the canvas has the pointer. With Select a click
 * picks an element to ask for a change of; with Comment it pins a comment there, or on the empty canvas. With Move a click
 * takes a screen and a drag moves it. A drag from an empty place takes what it goes over; Shift takes
 * more, or keeps a drag to one line; Command goes inside, or leaves the snapping out; Option copies,
 * or shows distances. Space and the middle button move the canvas in every mode. A group is taken and
 * moved together; a locked screen stays where it is.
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
  /** The view as it is by now, before it is drawn. */
  readonly now: () => CanvasView | null;
}

/** The view of a canvas of boxes. It follows what is drawn (fitted) until the owner moves or zooms it. */
export const useCanvas = (screens: readonly Box[] | null, page: string): CanvasControls => {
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
            : e.shiftKey && e.deltaX === 0
              ? { ...v, x: v.x - e.deltaY }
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
    now: () => current.current,
  };
};

/** What a page without screens shows. */
export const EMPTY_PAGE: Box = { x: 0, y: 0, width: 1200, height: 800 };

/** How far the pointer may slip in a click, in pixels. */
const CLICK_SLOP = 4;
/** How near a line a carried screen falls onto it, in pixels. */
const SNAP = 6;

/** So near the edge of the canvas a drag moves it, in pixels, and at most this much a frame. */
const EDGE = { room: 28, step: 14 } as const;

export type DesignMode = "move" | "select" | "hand" | "comment" | "note";

/** An element, and the screen it is in. */
export interface Taken extends Picked {
  readonly screenId: string;
}

/** A place the owner clicked with Select or Comment. */
export interface Spot {
  readonly screenId: string;
  readonly point: Point;
  readonly picked: Picked | null;
  /** The others taken with it, of any screen. */
  readonly more?: readonly Taken[];
}
/** Every element of a spot, the first one first. */
export const pickedIn = (spot: Spot | null): readonly Taken[] => (spot?.picked == null ? [] : [{ ...spot.picked, screenId: spot.screenId }, ...(spot.more ?? [])]);
export const sameElement = (a: Taken, b: Taken): boolean => a.screenId === b.screenId && a.target.selector === b.target.selector;
/** These elements as a spot; null without any. */
export const spotOf = (all: readonly Taken[]): Spot | null => {
  const [first, ...more] = all.slice(0, TAKEN_MAX);
  if (first === undefined) return null;
  const { screenId, target, box } = first;
  return { screenId, point: { x: box.x + box.width / 2, y: box.y + box.height / 2 }, picked: { target, box }, ...(more.length === 0 ? {} : { more }) };
};
/** Where these and their copies stand once all are copied, each screen by itself. */
export const pathsIn = (all: readonly Taken[]): { readonly own: string; readonly copy: string }[] => {
  const of = new Map([...new Set(all.map((t) => t.screenId))].map((id) => [id, pathsCopied(all.filter((t) => t.screenId === id).map((t) => t.target.selector)).values()]));
  return all.map((t) => of.get(t.screenId)!.next().value!);
};
/** Whether its words can be written over by hand. */
export const hasWords = (target: DesignTarget | null): target is DesignTarget => target !== null && target.label !== "" && target.kind !== "image" && target.kind !== "field" && target.kind !== "area";

export interface DesignTools {
  readonly mode: DesignMode;
  readonly setMode: (mode: DesignMode) => void;
  readonly spot: Spot | null;
  readonly setSpot: (spot: Spot | null) => void;
  /** The comment open in the panel. */
  readonly comment: string | null;
  readonly openComment: (id: string) => void;
  /** The owner's note that is taken: nothing else is then. */
  readonly sticky: string | null;
  readonly setSticky: (id: string | null) => void;
  /** The screens the owner took: what the keys and the menu act on. */
  readonly taken: readonly string[];
  readonly setTaken: (ids: readonly string[]) => void;
  /** The first of them. */
  readonly screen: string | null;
  readonly setScreen: (id: string | null) => void;
  /** The screen whose name is being written. */
  readonly naming: string | null;
  readonly setNaming: (id: string | null) => void;
  /** The element whose words are being written, as `<screen> <path>`. */
  readonly writing: string | null;
  /** Null: no more. */
  readonly write: (what: Taken | null) => void;
}

export const useDesignTools = (): DesignTools => {
  const [mode, setModeState] = useState<DesignMode>("move");
  const [spot, setSpot] = useState<Spot | null>(null);
  const [comment, setComment] = useState<string | null>(null);
  const [taken, setTakenState] = useState<readonly string[]>([]);
  const [sticky, setStickyState] = useState<string | null>(null);
  const setTaken = (ids: readonly string[]): void => {
    setTakenState(ids);
    setStickyState(null);
  };
  const [naming, setNaming] = useState<string | null>(null);
  const [writing, setWriting] = useState<string | null>(null);
  return {
    writing,
    write: (what) => setWriting(what === null ? null : `${what.screenId} ${what.target.selector}`),
    taken,
    setTaken,
    screen: taken[0] ?? null,
    setScreen: (id) => setTaken(id === null ? [] : [id]),
    naming,
    setNaming,
    mode,
    sticky,
    setSticky: (id) => {
      setStickyState(id);
      if (id === null) return;
      setTakenState([]);
      setSpot(null);
      setWriting(null);
    },
    setMode: (next) => {
      setStickyState(null);
      setModeState(next);
      setSpot(null);
    },
    spot,
    setSpot: (next) => {
      setStickyState(null);
      setSpot(next);
      // Another element is not written because the one before it was.
      const picked = next?.picked;
      setWriting((what) => (picked != null && what === `${next!.screenId} ${picked.target.selector}` ? what : null));
    },
    comment,
    openComment: (id) => {
      setStickyState(null);
      setModeState("comment");
      setSpot(null);
      setComment(id);
    },
  };
};

/** A drawn screen's frame. It keeps the URL it began with: later values are told to the page. */
function ScreenFrame({ testId, src, name, tweaks, hidden, onFrame, onReady }: { testId: string; onReady: () => void; src: string; name: string; tweaks: readonly DesignTweak[]; hidden: readonly string[]; onFrame: (el: HTMLIFrameElement | null) => void }) {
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
      testId={testId}
      src={first}
      title={name}
      height="100%"
      eager
      inert
      onLoad={() => {
        tell();
        onReady();
      }}
    />
  );
}

/** A screen as it is drawn now: another drawing takes its place once it has loaded, so nothing blinks. */
function DrawnScreen({ src, onFrame, onReady, ...rest }: { src: string; name: string; tweaks: readonly DesignTweak[]; hidden: readonly string[]; onFrame: (el: HTMLIFrameElement | null) => void; onReady: () => void }) {
  const [ready, setReady] = useState(src);
  return (
    <>
      <ScreenFrame key={ready} testId="design-frame" src={ready} onFrame={onFrame} onReady={onReady} {...rest} />
      {src === ready ? null : (
        <div key={src} className="absolute inset-0 opacity-0">
          <ScreenFrame testId="design-frame-next" src={src} onFrame={NOTHING} onReady={() => setReady(src)} {...rest} />
        </div>
      )}
    </>
  );
}
const NOTHING = (): void => undefined;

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

/** An element's words, written over right where they stand on its screen: Enter or a click elsewhere keeps them, Escape does not. */
function WordsOver({ frame, path, drawn, view, origin, onSave, onLeave }: { /** Goes up as the screen is drawn again. */ drawn: number; frame: () => HTMLIFrameElement | undefined; path: string; view: CanvasView; /** The screen's corner, in the viewport. */ origin: Point; onSave: (from: string, to: string) => void; /** `byKey`: the canvas gets the keys back. */ onLeave: (byKey: boolean) => void }) {
  const [at, setAt] = useState<WordsAt | null>(null);
  const [text, setText] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  const over = useRef(false);
  useEffect(() => {
    let stale = false;
    void askWords(frame(), path).then((found) => {
      if (stale) return;
      if (found !== null && (at === null || found.words === at.words)) {
        setAt(found);
        if (at === null) setText(found.words);
        return;
      }
      tellWords(frame(), null);
      pushNoticeToast(at === null ? "That text is in several parts. Command-click the part to change." : "That text was changed meanwhile.");
      over.current = true;
      onLeave(true);
    });
    return () => {
      stale = true;
    };
  }, [drawn]);
  useEffect(() => () => void (over.current || tellWords(frame(), null)), []);
  useEffect(() => {
    if (at === null) return;
    box.current?.focus();
    box.current?.select();
  }, [at === null]);
  if (at === null) return null;
  // Where the page keeps line breaks, so does the box: Shift-Enter makes one.
  const kept = /^(?:pre|break-spaces)/.test(at.style["white-space"] ?? "");
  const done = (to: string | null, byKey: boolean): void => {
    if (over.current) return;
    over.current = true;
    const next = (kept ? to : to?.replace(/[ \t\r\n\f]+/g, " "))?.trim() ?? "";
    const changed = next !== "" && next !== at.words;
    tellWords(frame(), changed ? next : null);
    if (changed) onSave(at.words, next);
    onLeave(byKey);
  };
  const { style } = at;
  const high = Number.parseFloat(style["line-height"] ?? "") || at.line;
  const single = at.box.height < at.line + high / 2;
  const align = /^(?:center|right|end)$/.exec(style["text-align"] ?? "")?.[0];
  const part = align === undefined ? 0 : align === "center" ? 0.5 : 1;
  const looks = { fontFamily: style["font-family"], fontSize: style["font-size"], fontWeight: style["font-weight"], fontStyle: style["font-style"], letterSpacing: style["letter-spacing"], textTransform: style["text-transform"], textAlign: style["text-align"], color: style["color"], caretColor: style["color"], lineHeight: `${high}px` } as CSSProperties;
  return (
    <textarea
      ref={box}
      data-testid="design-words"
      aria-label="Its text"
      rows={1}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => done(text, false)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing || (e.key !== "Escape" && e.key !== "Enter") || (kept && e.shiftKey)) return;
        e.preventDefault();
        done(e.key === "Enter" ? text : null, true);
      }}
      className="absolute m-0 block origin-top-left cursor-text resize-none overflow-hidden border-0 bg-transparent p-0 outline-none select-text"
      style={{
        ...looks,
        ...({ fieldSizing: "content" } as CSSProperties),
        left: origin.x + (at.box.x + at.box.width * part) * view.scale,
        // A line's words stand in its middle.
        top: origin.y + (at.box.y - (high - at.line) / 2) * view.scale,
        transform: `scale(${view.scale}) translateX(${-100 * part}%)`,
        ...(kept && at.style["white-space"] !== "pre" ? { whiteSpace: at.style["white-space"], width: Math.max(at.room, at.box.width) } : single || kept ? { whiteSpace: "pre" } : { width: Math.max(at.room, at.box.width) }),
      }}
    />
  );
}

const NOTHING_HIDDEN: readonly string[] = [];

/** Several elements are changed at once, not a whole page of them: one change of a design holds as many. */
export const TAKEN_MAX = 60;
const ELEMENT_SIZE = { min: 1, max: 4000 } as const;
interface Carried {
  readonly ids: readonly string[];
  readonly x: number;
  readonly y: number;
  /** Copies are carried, the screens stay. */
  readonly copy: boolean;
  readonly lines: readonly SnapLine[];
  /** Free spaces that are the same. */
  readonly gaps: readonly SnapLine[];
}
/** What a drag does, from what was under the pointer as it began. */
type Act =
  | { readonly kind: "pan" }
  | { readonly kind: "carry"; readonly screens: readonly GrantedScreen[] }
  | { readonly kind: "band"; readonly screens: boolean; readonly had: readonly string[]; readonly read: Map<string, Promise<readonly Layer[] | null>> }
  | { readonly kind: "size-screens"; readonly screens: readonly GrantedScreen[]; readonly handle: Handle }
  | { readonly kind: "size-elements"; readonly seen: readonly Inspected[]; /** On the canvas, as `seen`. */ readonly boxes: readonly Box[]; readonly handle: Handle }
  | { readonly kind: "place"; readonly seen: readonly Inspected[]; readonly box: Box; readonly others: Box[]; sets: readonly Readonly<Record<string, string>>[] }
  | { readonly kind: "order"; readonly element: Taken; asking: boolean; /** The pointer went on while the page was asked. */ missed: boolean; by: number };
interface Held {
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
}
interface Gesture {
  readonly id: number;
  /** The pointer as it went down, and where that is on the canvas. */
  readonly down: Point;
  readonly from: Point;
  last: Point;
  held: Held;
  moved: boolean;
  /** The screen whose name was pressed, or whose body with Move. */
  readonly screen: GrantedScreen | null;
  readonly act: Act;
}
/** Placed by itself: it moves anywhere. Any other stands in line, and moves among its siblings. */
export const isFree = (s: Inspected): boolean => /^(?:absolute|fixed)$/.test(s.shown["position"] ?? "");
/** What keeps an element where the hand has it as it grows, whatever side it is placed by. */
export const placedAt = (s: Inspected, to: Box): Record<string, string> =>
  isFree(s) ? { translate: translated(s.shown["translate"] ?? "", to.x - s.full.x - s.pull.x * (to.width - s.full.width), to.y - s.full.y - s.pull.y * (to.height - s.full.height)) } : {};
/** The last in the page first, so a change leaves the paths before it right; none inside another, as their pages tell (`seen`) where a path by id does not. */
export const fromTheEnd = (all: readonly Taken[], seen: readonly Inspected[] | null = null): Taken[] =>
  all.filter((t, i) => seen?.[i]?.inside !== true && !all.some((o) => o.screenId === t.screenId && t.target.selector.startsWith(`${o.target.selector} > `))).sort((a, b) => a.screenId.localeCompare(b.screenId) || b.target.selector.localeCompare(a.target.selector, "en", { numeric: true }));

const COMMENT_BOX = { width: 288, height: 128 } as const;

/** Where an element in a row or a column can be resized. */
const GROWS: readonly Handle[] = ["e", "s", "se"];
const NOWHERE: Box = { x: 0, y: 0, width: -1, height: -1 };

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
  styles,
  canStyle,
  onDuplicate,
  onOrder,
  guides,
  grid,
  rulers,
  page,
  onDrawn,
  stickies,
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
  /** The taken elements as their pages have them now. */
  styles: ElementStyles;
  /** None of them is in a locked screen. */
  canStyle: boolean;
  /** Copies screens, and takes the copies. */
  onDuplicate: (edits: readonly DesignEdit[]) => void;
  /** Moves an element among its siblings, or a copy of it. */
  onOrder: (element: Taken, by: number, copy: boolean) => void;
  /** The open page's. */
  guides: readonly DesignGuide[];
  /** Drawn over the screens; null: not shown. */
  grid: DesignGrid | null;
  rulers: boolean;
  page: string;
  /** A screen's page has loaded. */
  onDrawn: () => void;
  /** What floats over the canvas. */
  /** The owner's notes, over the screens and under everything else; `through`: a press on them is the canvas's (it is moved, or commented on). */
  stickies: (through: boolean) => ReactNode;
  children?: ReactNode;
}) {
  const gesture = useRef<Gesture | null>(null);
  const root = useRef<HTMLDivElement | null>(null);
  /** The screens on their way, and how far. */
  const [carried, setCarried] = useState<Carried | null>(null);
  const [band, setBand] = useState<{ readonly box: Box; readonly taken: readonly Taken[] } | null>(null);
  /** The screens being resized, as they are now. */
  const [sizing, setSizing] = useState<ReadonlyMap<string, Box> | null>(null);
  /** Over the elements being carried or resized: lines they fell in with, where one will stand, a size. */
  const [over, setOver] = useState<{ readonly lines?: readonly SnapLine[]; readonly gaps?: readonly SnapLine[]; readonly drop?: { readonly screenId: string; readonly line: Box }; readonly size?: true } | null>(null);
  /** How often a screen was drawn. */
  const [drawn, setDrawn] = useState(0);
  /** Space is held: the pointer moves the canvas. */
  const [space, setSpace] = useState(false);
  /** Option is held: the screen under the pointer, to tell the distance to; null: not held. */
  const [measuring, setMeasuring] = useState<{ readonly screenId: string | null } | null>(null);
  const asking = useRef(false);
  /** A host's window: its agents are asked on that Mac. */
  const remote = isRemoteWindow();
  const [hover, setHover] = useState<{ readonly screenId: string; readonly picked: Picked } | null>(null);
  const thread = useThreadMeta(artifact.threadId);
  const labelOf = useAgentLabel();
  // Only the newest version is still being drawn, and only while its chat works.
  const drawing = thread?.status === "running" && newest;
  const { view, size } = canvas;
  const mode = tools?.mode ?? "move";
  const spot = tools?.spot ?? null;

  const { viewportRef } = canvas;
  const attach = useCallback(
    (el: HTMLDivElement | null): void => {
      root.current = el;
      viewportRef(el);
    },
    [viewportRef],
  );
  const elements = pickedIn(spot);
  /** What is taken, known before it is drawn: a quick Shift-click adds to the click before it. */
  const spotNow = useRef(spot);
  spotNow.current = spot;
  /** The taken screens a hand can change, with Move. */
  const sizable = mode === "move" && tools !== null ? screens.filter((s) => tools.taken.includes(s.id) && s.locked !== true) : [];
  const around = boundsOf(sizable.map((s) => sizing?.get(s.id) ?? s));
  const boxAt = (i: number): Box => styles.seen?.[i]?.box ?? elements[i]!.box;
  /** A box of a screen, on the canvas. */
  const onCanvas = (screenId: string, b: Box): Box | null => {
    const s = screens.find((one) => one.id === screenId);
    return s === undefined ? null : { ...b, x: b.x + s.x, y: b.y + s.y };
  };
  const inViewport = (p: Point): Point => {
    const box = root.current?.getBoundingClientRect();
    return { x: p.x - (box?.left ?? 0), y: p.y - (box?.top ?? 0) };
  };
  const toCanvas = (p: Point): Point => {
    const v = canvas.now();
    const at = inViewport(p);
    return v === null ? at : { x: (at.x - v.x) / v.scale, y: (at.y - v.y) / v.scale };
  };
  const at = (e: PointerEvent<HTMLDivElement> | MouseEvent<HTMLDivElement>): Point => inViewport({ x: e.clientX, y: e.clientY });

  /** What a drag from here will do. */
  const actOf = (e: PointerEvent<HTMLDivElement>, screen: GrantedScreen | null, named: boolean): Act => {
    const pan: Act = { kind: "pan" };
    if (tools === null || e.button === 1 || space || mode === "hand") return pan;
    const handle = e.target instanceof Element ? (e.target.closest("[data-design-handle]")?.getAttribute("data-design-handle") as Handle | null | undefined) : null;
    if (handle != null) {
      const { seen } = styles;
      if (mode === "select" && spot !== null) return seen === null || seen.length !== elements.length ? pan : { kind: "size-elements", seen, boxes: elements.map((t, i) => onCanvas(t.screenId, seen[i]!.full) ?? seen[i]!.full), handle };
      return { kind: "size-screens", screens: sizable, handle };
    }
    if (screen !== null && (named || screen.locked !== true)) {
      const ids = tools.taken.includes(screen.id) ? tools.taken : modHeld(e) ? [screen.id] : withGroups(screens, [screen.id]);
      if (!e.shiftKey) tools.setTaken(ids);
      return { kind: "carry", screens: screen.locked === true ? [] : screens.filter((s) => ids.includes(s.id) && s.locked !== true) };
    }
    if (mode === "comment") return pan;
    const p = toCanvas({ x: e.clientX, y: e.clientY });
    const { seen } = styles;
    if (mode === "select" && canStyle && seen !== null && !e.shiftKey && !modHeld(e) && seen.length === elements.length && elements.some((t, i) => hasPoint(onCanvas(t.screenId, boxAt(i)) ?? NOWHERE, p))) {
      const boxes = elements.map((t, i) => onCanvas(t.screenId, seen[i]!.full) ?? NOWHERE);
      if (seen.every(isFree)) {
        const act: Act = { kind: "place", seen, box: boundsOf(boxes)!, others: [], sets: [] };
        for (const s of screens.filter((one) => elements.some((t) => t.screenId === one.id))) {
          act.others.push(s);
          const mine = elements.filter((t) => t.screenId === s.id);
          void askNear(frames.current.get(s.id), s, mine[0]!.target.selector, "siblings").then((all) => act.others.push(...(all ?? []).filter((l) => !mine.some((t) => t.target.selector === l.target.selector)).map((l) => ({ ...l.box, x: l.box.x + s.x, y: l.box.y + s.y }))));
        }
        return act;
      }
      if (elements.length === 1) return { kind: "order", element: elements[0]!, asking: false, missed: false, by: 0 };
    }
    return { kind: "band", screens: mode === "move", had: e.shiftKey ? tools.taken : [], read: new Map() };
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    // Control-click is the menu's.
    if ((e.button !== 0 && e.button !== 1) || (IS_MAC && e.button === 0 && e.ctrlKey) || gesture.current !== null) return;
    const name = e.target instanceof Element ? e.target.closest("[data-screen-handle]")?.getAttribute("data-screen-handle") : undefined;
    const named = name == null ? undefined : screens.find((s) => s.id === name);
    const under = mode === "move" && view !== null ? screenAt(screens, view, at(e))?.screen : undefined;
    const screen = tools === null || e.button !== 0 || space || mode === "hand" ? null : (named ?? under ?? null);
    const down = { x: e.clientX, y: e.clientY };
    gesture.current = { id: e.pointerId, down, from: toCanvas(down), last: down, held: { shiftKey: e.shiftKey, metaKey: modHeld(e), altKey: e.altKey }, moved: false, screen, act: actOf(e, screen, named !== undefined) };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  /** What an area over the screens takes; with Shift, on top of what is taken. */
  const inBand = async (act: Extract<Act, { kind: "band" }>, box: Box, held: Held): Promise<readonly Taken[]> => {
    const over = screens.filter((s) => s.rev !== null && touches(box, s));
    const found = await Promise.all(
      over.map(async (s) => {
        // Each page is read once for a drag.
        let layers = act.read.get(s.id);
        if (layers === undefined) act.read.set(s.id, (layers = askLayers(frames.current.get(s.id), s)));
        return layersIn((await layers) ?? [], { ...box, x: box.x - s.x, y: box.y - s.y }, held.metaKey).map(({ target, box: b }): Taken => ({ target, box: b, screenId: s.id }));
      }),
    );
    const all = found.flat();
    if (!held.shiftKey) return all.slice(0, TAKEN_MAX);
    return [...elements.filter((t) => !all.some((o) => sameElement(o, t))), ...all.filter((t) => !elements.some((o) => sameElement(o, t)))].slice(0, TAKEN_MAX);
  };
  /** The drag as the pointer and the keys are now. */
  const follow = (): void => {
    const g = gesture.current;
    const v = canvas.now();
    if (g === null || !g.moved || v === null) return;
    const { act, held } = g;
    const p = toCanvas(g.last);
    let [dx, dy] = [p.x - g.from.x, p.y - g.from.y];
    if (act.kind === "carry" || act.kind === "place") {
      // Shift: along one line only.
      if (held.shiftKey) [dx, dy] = Math.abs(dx) >= Math.abs(dy) ? [dx, 0] : [0, dy];
      const box = act.kind === "place" ? act.box : boundsOf(act.screens);
      if (box === null) return;
      const ids = act.kind === "carry" ? act.screens.map((s) => s.id) : [];
      const others = act.kind === "place" ? act.others : held.altKey ? screens : screens.filter((s) => !ids.includes(s.id));
      const moved = { ...box, x: box.x + dx, y: box.y + dy };
      const to = held.metaKey ? { x: Math.round(moved.x), y: Math.round(moved.y), lines: [], gaps: [] } : snapped(moved, others, rulers ? guides : [], SNAP / v.scale);
      const by = { x: held.shiftKey && dx === 0 ? 0 : Math.round(to.x - box.x), y: held.shiftKey && dy === 0 ? 0 : Math.round(to.y - box.y) };
      if (act.kind === "carry") return setCarried({ ids, ...by, copy: held.altKey, lines: to.lines, gaps: to.gaps });
      act.sets = act.seen.map((s): Readonly<Record<string, string>> => (s.inside ? {} : { translate: translated(s.shown["translate"] ?? "", by.x, by.y) }));
      styles.set(act.sets, "held");
      return setOver({ lines: to.lines, gaps: to.gaps });
    }
    if (act.kind === "band") {
      const box = boxOf(g.from, p);
      if (act.screens) {
        const ids = withGroups(screens, screens.filter((s) => s.locked !== true && touches(box, s)).map((s) => s.id));
        tools?.setTaken([...act.had.filter((id) => !ids.includes(id)), ...ids.filter((id) => !act.had.includes(id))]);
        return setBand({ box, taken: [] });
      }
      setBand((b) => ({ box, taken: b?.taken ?? [] }));
      return void inBand(act, box, held).then((taken) => gesture.current === g && setBand((b) => (b === null ? b : { ...b, taken })));
    }
    const how = { keep: held.shiftKey, centre: held.altKey };
    if (act.kind === "size-screens") {
      const boxes = resizedAll(act.screens, act.handle, dx, dy, how, DESIGN_SIZE);
      return setSizing(new Map(act.screens.map((s, i) => [s.id, boxes[i]!])));
    }
    if (act.kind === "size-elements") {
      const { seen, boxes, handle } = act;
      const [wide, high] = [how.keep || /[ew]/.test(handle), how.keep || /[ns]/.test(handle)];
      const all = resizedAll(boxes, handle, dx, dy, { ...how, centre: how.centre && seen.every(isFree) }, ELEMENT_SIZE);
      styles.set(
        seen.map((s, i): Readonly<Record<string, string>> => {
          // What is in another of them goes with it.
          if (s.inside) return {};
          const [was, to] = [boxes[i]!, all[i]!];
          return {
            "box-sizing": "border-box",
            ...(s.shown["display"] === "inline" ? { display: "inline-block" } : {}),
            ...(wide ? { width: `${to.width}px` } : {}),
            ...(high ? { height: `${to.height}px` } : {}),
            ...placedAt(s, { x: s.full.x + to.x - was.x, y: s.full.y + to.y - was.y, width: wide ? to.width : was.width, height: high ? to.height : was.height }),
          };
        }),
        "held",
      );
      return setOver({ size: true });
    }
    if (act.kind === "order") {
      if (act.asking) return void (act.missed = true);
      const { screenId, target: el } = act.element;
      const s = screens.find((one) => one.id === screenId);
      if (s === undefined) return;
      act.asking = true;
      act.missed = false;
      void askDrop(frames.current.get(screenId), el.selector, { x: p.x - s.x, y: p.y - s.y }).then((found) => {
        act.asking = false;
        if (gesture.current !== g) return;
        if (found !== null) {
          act.by = found.by;
          setOver(found.by === 0 && !g.held.altKey ? null : { drop: { screenId, line: found.line } });
        }
        if (act.missed) latest.current();
      });
    }
  };
  const latest = useRef(follow);
  latest.current = follow;
  /** Drops what a drag shows; `undo`: also what it changed. */
  const letGo = (undo: boolean): void => {
    const g = gesture.current;
    gesture.current = null;
    setCarried(null);
    setBand(null);
    setSizing(null);
    setOver(null);
    if (!undo || g === null || !g.moved) return;
    if (g.act.kind === "place" || g.act.kind === "size-elements") styles.cancel();
    if (g.act.kind === "band" && g.act.screens) tools?.setTaken(g.act.had);
  };
  const abandon = useRef(letGo);
  abandon.current = letGo;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      const g = gesture.current;
      if (e.type === "keyup" && e.key === " ") setSpace(false);
      if (g === null) {
        if (e.type === "keyup" && e.key === "Alt") setMeasuring(null);
        return;
      }
      if (e.type === "keydown" && e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        return abandon.current(true);
      }
      g.held = { shiftKey: e.shiftKey, metaKey: modHeld(e), altKey: e.altKey };
      latest.current();
    };
    const onBlur = (): void => {
      setSpace(false);
      setMeasuring(null);
    };
    window.addEventListener("keydown", onKey, { capture: true });
    window.addEventListener("keyup", onKey, { capture: true });
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey, { capture: true });
      window.removeEventListener("keyup", onKey, { capture: true });
      window.removeEventListener("blur", onBlur);
    };
  }, []);
  /** Near an edge the canvas comes along, as long as the drag is there. */
  const scroll = (g: Gesture): void => {
    const box = root.current?.getBoundingClientRect();
    if (gesture.current !== g || box === undefined) return;
    const near = (v: number, low: number, high: number): number => (v < low + EDGE.room ? Math.min(1, (low + EDGE.room - v) / EDGE.room) : v > high - EDGE.room ? -Math.min(1, (v - high + EDGE.room) / EDGE.room) : 0) * EDGE.step;
    const [x, y] = [near(g.last.x, box.left, box.right), near(g.last.y, box.top, box.bottom)];
    if (x !== 0 || y !== 0) {
      canvas.change((v) => ({ ...v, x: v.x + x, y: v.y + y }));
      latest.current();
    }
    window.requestAnimationFrame(() => scroll(g));
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    const g = gesture.current;
    if (g === null) {
      if (view === null) return;
      const found = screenAt(screens, view, at(e));
      if (e.altKey && tools !== null) setMeasuring((m) => (m?.screenId === (found?.screen.id ?? null) && m !== null ? m : { screenId: found?.screen.id ?? null }));
      else if (measuring !== null) setMeasuring(null);
      if (mode === "move" || mode === "hand" || space || asking.current) return;
      if (found === null) return setHover(null);
      // One question at a time: the pointer's next move asks again.
      asking.current = true;
      void pickAt(frames.current.get(found.screen.id), found.screen, found.point, modHeld(e)).then((picked) => {
        asking.current = false;
        setHover(picked === null ? null : { screenId: found.screen.id, picked });
      });
      return;
    }
    if (g.id !== e.pointerId) return;
    const before = g.last;
    if (!g.moved) {
      if (Math.hypot(e.clientX - g.down.x, e.clientY - g.down.y) < CLICK_SLOP) return;
      g.moved = true;
      setHover(null);
      setMeasuring(null);
      if (g.act.kind !== "pan") {
        // What is fitted would move as the drag changes it.
        canvas.change((v) => v);
        window.requestAnimationFrame(() => scroll(g));
      }
    }
    g.last = { x: e.clientX, y: e.clientY };
    g.held = { shiftKey: e.shiftKey, metaKey: modHeld(e), altKey: e.altKey };
    if (g.act.kind !== "pan") return follow();
    canvas.change((v) => ({ ...v, x: v.x + g.last.x - before.x, y: v.y + g.last.y - before.y }));
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>): void => {
    const g = gesture.current;
    if (g === null || g.id !== e.pointerId) return;
    if (!g.moved) {
      letGo(false);
      return onClickAt(e, g);
    }
    const { act, held } = g;
    const to = carried;
    const size = sizing;
    letGo(false);
    if (tools === null) return;
    if (act.kind === "carry" && to !== null) {
      if (to.x === 0 && to.y === 0) return;
      if (to.copy) return onDuplicate(act.screens.map((s) => ({ do: "duplicate", screen: s.id, x: s.x + to.x, y: s.y + to.y })));
      return void edits.edit(act.screens.map((s) => ({ do: "screen", screen: s.id, x: s.x + to.x, y: s.y + to.y })));
    }
    if (act.kind === "band" && !act.screens) return void inBand(act, boxOf(g.from, toCanvas(g.last)), held).then((all) => tools.setSpot(spotOf(all)));
    if (act.kind === "size-screens" && size !== null) return void edits.edit([...size].map(([screen, { x, y, width, height }]) => ({ do: "screen", screen, x, y, width, height })));
    if (act.kind === "size-elements") return styles.set({}, true);
    if (act.kind === "place") {
      if (!held.altKey) return styles.set({}, true);
      // The copies stay, what was carried goes on.
      const { sets } = act;
      styles.take();
      const all = fromTheEnd(elements, act.seen);
      if (all.length > TAKEN_MAX / 2) {
        styles.set(sets, "held");
        styles.cancel();
        return pushNoticeToast(`Copy at most ${TAKEN_MAX / 2} elements at once.`);
      }
      const paths = pathsIn(all).map((p) => p.own);
      const after = all.map((t, i) => ({ ...t, target: { ...t.target, selector: paths[i]! } }));
      tools.setSpot(spotOf(after));
      const copies = all.map((t): DesignEdit => ({ do: "duplicate-element", screen: t.screenId, selector: t.target.selector }));
      const places = all.map((t, i): DesignEdit => ({ do: "style", screen: t.screenId, selectors: [paths[i]!], set: sets[elements.findIndex((o) => sameElement(o, t))] ?? {} }));
      return void edits.edit([...copies, ...places], undefined, { before: () => tools.setSpot(spotOf(all)), after: () => tools.setSpot(spotOf(after)) });
    }
    if (act.kind === "order") {
      const { screenId, target: el } = act.element;
      const s = screens.find((one) => one.id === screenId);
      const p = toCanvas(g.last);
      // Asked once more: the last answer is of a place it has left by now.
      if (s !== undefined) void askDrop(frames.current.get(screenId), el.selector, { x: p.x - s.x, y: p.y - s.y }).then((found) => onOrder(act.element, found?.by ?? act.by, held.altKey));
    }
  };
  const onClickAt = (e: PointerEvent<HTMLDivElement>, g: Gesture): void => {
    if (tools === null || view === null || space || mode === "hand" || e.button !== 0) return;
    const found = screenAt(screens, view, at(e));
    if (mode === "comment" && (found === null || found.screen.rev === null)) {
      tools.setTaken([]);
      // By its name, at its top; else on the screen that is not drawn yet, or on the page itself.
      const p = toCanvas({ x: e.clientX, y: e.clientY });
      if (found === null && g.screen !== null) return tools.setSpot({ screenId: g.screen.id, point: { x: Math.max(0, p.x - g.screen.x), y: 0 }, picked: null });
      return tools.setSpot(found === null ? { screenId: placeOnPage(page), point: { x: Math.round(p.x), y: Math.round(p.y) }, picked: null } : { screenId: found.screen.id, point: found.point, picked: null });
    }
    if (g.screen !== null) {
      if (e.shiftKey) toggle(g.screen.id);
      // One of several, pressed and not moved: that one alone. Command leaves its group out.
      else tools.setTaken(modHeld(e) ? [g.screen.id] : withGroups(screens, [g.screen.id]));
      return;
    }
    if (mode === "move") return e.shiftKey ? undefined : tools.setTaken([]);
    if (found === null || found.screen.rev === null) {
      if (e.shiftKey) return;
      tools.setTaken([]);
      return tools.setSpot(null);
    }
    const { screen, point } = found;
    void pickAt(frames.current.get(screen.id), screen, point, modHeld(e)).then((picked) => {
      const had = pickedIn(spotNow.current);
      const go = (next: Spot | null): void => {
        spotNow.current = next;
        tools.setSpot(next);
      };
      if (!e.shiftKey || mode !== "select" || had.length === 0) return go({ screenId: screen.id, point, picked });
      if (picked === null || picked.target.selector === "") return;
      const one: Taken = { ...picked, screenId: screen.id };
      const rest = had.filter((t) => !sameElement(t, one));
      go(spotOf(rest.length < had.length ? rest : [...had, one]));
    });
  };
  /** Twice on a screen goes into it, twice on words writes them. */
  const onDoubleClick = (e: MouseEvent<HTMLDivElement>): void => {
    if (tools === null || view === null || space || (mode !== "move" && mode !== "select") || (e.target instanceof Element && e.target.closest("[data-screen-handle], [data-design-handle]") !== null)) return;
    const found = screenAt(screens, view, at(e));
    if (found === null || found.screen.rev === null || e.shiftKey) return;
    const { screen, point } = found;
    const goIn = mode === "move";
    void pickAt(frames.current.get(screen.id), screen, point, modHeld(e)).then((picked) => {
      if (goIn) tools.setMode("select");
      tools.setSpot({ screenId: screen.id, point, picked });
      if (!goIn && picked !== null && hasWords(picked.target) && screen.locked !== true) tools.write({ ...picked, screenId: screen.id });
    });
  };
  /** Shift on a screen: with its group, in or out of what is taken. */
  const toggle = (id: string): void => {
    if (tools === null) return;
    const ids = withGroups(screens, [id]);
    tools.setTaken(tools.taken.includes(id) ? tools.taken.filter((t) => !ids.includes(t)) : [...tools.taken, ...ids.filter((t) => !tools.taken.includes(t))]);
  };
  const screenOf = (id: string): GrantedScreen | undefined => screens.find((s) => s.id === id);
  /** A place in a screen, in the viewport. */
  const placeOf = (screenId: string, point: Point): Point | null => {
    const onPage = pageOfPlace(screenId);
    const s = onPage === null ? screenOf(screenId) : onPage === page ? { x: 0, y: 0 } : undefined;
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
  /** All the taken elements, on the canvas. */
  const together = boundsOf(elements.flatMap((t, i) => onCanvas(t.screenId, boxAt(i)) ?? []));
  /** While Option is held: from what is taken to what is under the pointer. */
  const measured = ((): SnapLine[] | null => {
    if (measuring === null || tools === null) return null;
    if (mode === "select") {
      const own = spot === null ? undefined : screenOf(spot.screenId);
      const other = hover === null || elements.some((t) => sameElement(t, { ...hover.picked, screenId: hover.screenId })) ? own : onCanvas(hover.screenId, hover.picked.box);
      return together === null || other == null ? null : distances(together, other);
    }
    const taken = boundsOf(screens.filter((s) => tools.taken.includes(s.id)));
    const other = screens.find((s) => s.id === measuring.screenId && !tools.taken.includes(s.id));
    return mode !== "move" || taken === null || other === undefined ? null : distances(taken, other);
  })();
  const dropLine = (v: CanvasView, { screenId, line }: { readonly screenId: string; readonly line: Box }): ReactNode => {
    const place = placeOf(screenId, line);
    return place === null ? null : <div data-testid="design-drop" className="pointer-events-none absolute rounded-full bg-tint" style={{ left: place.x - 1, top: place.y - 1, width: Math.max(3, line.width * v.scale), height: Math.max(3, line.height * v.scale) }} />;
  };
  const target: DesignTarget | null = spot?.picked?.target ?? null;
  const writing = elements.length === 1 && tools?.writing === `${spot?.screenId} ${target?.selector}`;
  const pin = spot === null ? null : placeOf(spot.screenId, spot.point);
  const clamp = (v: number, max: number): number => Math.max(8, Math.min(v, max - 8));
  // What sits over the canvas keeps its own pointer.
  const own = { onPointerDown: (e: PointerEvent) => e.stopPropagation(), onPointerMove: (e: PointerEvent) => e.stopPropagation(), onPointerUp: (e: PointerEvent) => e.stopPropagation(), onDoubleClick: (e: MouseEvent) => e.stopPropagation() };

  return (
    <div
      ref={attach}
      data-testid="design-canvas"
      data-mode={mode}
      role="group"
      aria-label={`${artifact.title}, design canvas`}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => letGo(true)}
      onLostPointerCapture={() => gesture.current !== null && letGo(true)}
      onPointerLeave={() => {
        setHover(null);
        setMeasuring(null);
      }}
      onDoubleClick={onDoubleClick}
      onKeyDown={(e) => {
        if (e.key !== " " || (e.target !== e.currentTarget && !(e.target as Element).matches("[data-testid=design-sticky]")) || e.metaKey || e.ctrlKey || e.altKey) return;
        e.preventDefault();
        setSpace(true);
      }}
      onContextMenu={(e) => {
        // The menu is about the screen under the pointer.
        if (tools === null || view === null) return;
        const box = e.currentTarget.getBoundingClientRect();
        const name = e.target instanceof Element ? e.target.closest("[data-screen-handle]")?.getAttribute("data-screen-handle") : undefined;
        const found = screenAt(screens, view, { x: e.clientX - box.left, y: e.clientY - box.top });
        if (mode === "select" && name === undefined) {
          if (found === null || found.screen.rev === null) return;
          const { screen, point } = found;
          void pickAt(frames.current.get(screen.id), screen, point).then((picked) => {
            // On one of several, the menu is about them all.
            if (picked !== null && elements.some((t) => sameElement(t, { ...picked, screenId: screen.id }))) return;
            tools.setSpot({ screenId: screen.id, point, picked });
          });
          return;
        }
        const id = name ?? found?.screen.id;
        if (id === undefined || !tools.taken.includes(id)) tools.setTaken(id === undefined ? [] : withGroups(screens, [id]));
      }}
      className={cn(
        "design-canvas relative min-h-0 min-w-0 flex-1 touch-none overflow-hidden outline-none select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        tools === null || space || mode === "hand" ? "cursor-grab active:cursor-grabbing" : mode === "move" ? "cursor-default" : "cursor-crosshair",
      )}
    >
      {screens.length === 0 ? <EmptyState className="pointer-events-none absolute inset-0" icon="design" title="No screens on this page" description="Ask the agent for one, or show a hidden one in Layers." /> : null}
      {view === null
        ? null
        : screens.map((stored) => {
            const s = sizing?.has(stored.id) === true ? { ...stored, ...sizing.get(stored.id) } : carried?.ids.includes(stored.id) === true && !carried.copy ? { ...stored, x: stored.x + carried.x, y: stored.y + carried.y } : stored;
            const src = s.url === null ? null : screenSrc(s.url);
            const taken = tools?.taken.includes(s.id) === true;
            return (
              <figure key={s.id} data-testid="design-screen" data-screen={s.id} data-drawn={s.rev !== null} data-taken={taken} className="absolute m-0" style={{ left: view.x + s.x * view.scale, top: view.y + s.y * view.scale }}>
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
                      title={tools === null ? undefined : s.locked === true ? "Locked" : "Drag to move, double-click to rename"}
                      onDoubleClick={() => s.locked !== true && tools?.setNaming(s.id)}
                      className={cn("flex max-w-full items-center gap-1 rounded-sm px-1 py-0.5 text-ui-sm", taken || elements.some((t) => t.screenId === s.id) || spot?.screenId === s.id ? "text-tint" : "text-text-muted", tools !== null && (s.locked === true ? "cursor-default" : "cursor-move hover:text-text"))}
                    >
                      {s.locked === true ? <Icon name="lock" size="sm" className="shrink-0" aria-label="Locked" /> : null}
                      <span className="truncate">{s.name}</span>
                    </span>
                  )}
                </figcaption>
                {/* A ring, not a border: the page starts at the very corner, where the marks over it are measured from. */}
                <div className={cn("overflow-hidden rounded-lg bg-surface", taken ? "ring-2 ring-tint" : "ring-1 ring-border")} style={{ width: s.width * view.scale, height: s.height * view.scale }}>
                  {src === null ? (
                    <div className="flex size-full items-center justify-center text-ui-sm text-text-muted">{s.rev === null ? (drawing ? "Drawing" : "Not drawn yet") : "Couldn't show it"}</div>
                  ) : (
                    <div className="pointer-events-none relative origin-top-left" style={{ width: s.width, height: s.height, transform: `scale(${view.scale})` }}>
                      <DrawnScreen
                        src={src}
                        name={s.name}
                        tweaks={tweaks}
                        hidden={hidden[s.id] ?? NOTHING_HIDDEN}
                        onFrame={(el) => {
                          if (el === null) frames.current.delete(s.id);
                          else frames.current.set(s.id, el);
                        }}
                        onReady={() => {
                          setDrawn((n) => n + 1);
                          onDrawn();
                        }}
                      />
                      {grid === null ? null : gridColumns(grid, s.width).map((c, i) => <span key={i} data-testid="design-column" className="absolute inset-y-0 bg-tint/15" style={{ left: c.x, width: c.width }} />)}
                    </div>
                  )}
                </div>
              </figure>
            );
          })}
      {mode === "move" || mode === "hand" || hover === null ? null : outline(hover.screenId, hover.picked.box, false)}
      {pointed === null ? null : outline(pointed.screenId, pointed.box, false)}
      {(band !== null && !(gesture.current?.act.kind === "band" && gesture.current.act.screens) ? band.taken.map((t) => ({ t, box: t.box })) : elements.map((t, i) => ({ t, box: boxAt(i) }))).map(({ t, box }) => (
        <Fragment key={`${t.screenId} ${t.target.selector}`}>{outline(t.screenId, box, true)}</Fragment>
      ))}
      {view === null ? null : (
        <>
          {tools === null || band !== null ? null : mode === "select" && spot !== null ? (
            canStyle && !writing && styles.seen !== null && over?.drop === undefined && together !== null ? <Handles view={view} box={together} {...(styles.seen.every(isFree) ? {} : { only: GROWS })} /> : null
          ) : around !== null && carried === null ? (
            <>
              {sizable.length > 1 ? <Frame view={view} box={around} testId="design-together" /> : null}
              <Handles view={view} box={around} />
            </>
          ) : null}
          {elements.length > 1 && together !== null && band === null ? <Frame view={view} box={together} testId="design-together" /> : null}
          {carried?.copy === true ? screens.filter((s) => carried.ids.includes(s.id)).map((s) => <Frame key={s.id} testId="design-copy" view={view} box={{ x: s.x + carried.x, y: s.y + carried.y, width: s.width, height: s.height }} />) : null}
          <Lines view={view} lines={carried?.lines ?? over?.lines ?? []} />
          <Lines view={view} lines={carried?.gaps ?? over?.gaps ?? []} measured />
          {over?.drop === undefined ? null : dropLine(view, over.drop)}
          {sizing !== null ? <SizeTag view={view} box={boundsOf([...sizing.values()])!} /> : over?.size === true && together !== null ? <SizeTag view={view} box={together} /> : null}
          {measured === null ? null : <Lines view={view} lines={measured} measured />}
          {band === null ? null : <Band view={view} box={band.box} />}
        </>
      )}
      <div {...own} onPointerDown={undefined} onContextMenu={(e) => e.stopPropagation()} className="contents">{stickies(space || mode === "hand" || mode === "comment")}</div>
      {rulers && view !== null && size !== null ? <Rulers view={view} size={size} guides={guides} onEdit={tools === null ? null : (e) => void edits.edit([e])} page={page} /> : null}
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
            label={`Comment on ${screenOf(spot.screenId)?.name ?? "this place"}`}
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
      {writing && spot !== null && target !== null && tools !== null && view !== null && mode === "select" ? (
        <div {...own} className="contents">
          <WordsOver
            key={tools.writing}
            drawn={drawn}
            frame={() => frames.current.get(spot.screenId)}
            path={target.selector}
            view={view}
            origin={placeOf(spot.screenId, { x: 0, y: 0 }) ?? { x: 0, y: 0 }}
            onLeave={(byKey) => {
              tools.write(null);
              if (byKey) root.current?.focus();
            }}
            onSave={(from, to) => {
              const { screenId } = spot;
              tools.setSpot({ ...spot, picked: { ...spot.picked!, target: { ...target, label: to.slice(0, DESIGN_LABEL_MAX) } } });
              void edits.edit([{ do: "words", screen: screenId, from, to, ...(target.selector === "" ? {} : { selector: target.selector }) }]).then((ok) => !ok && tellWords(frames.current.get(screenId), from, target.selector));
            }}
          />
        </div>
      ) : null}
      {mode === "select" && spot !== null && tools !== null && !writing ? (
        <div {...own} data-testid="design-request" className="absolute inset-x-2 bottom-16 mx-auto max-w-150 cursor-auto rounded-xl border border-menu-border bg-menu-bg p-3 shadow-menu select-text">
          <div className="mb-2 flex w-fit max-w-full items-center gap-1.5 rounded-md border border-tint px-2 py-1 text-ui-sm">
            <Icon name="select" size="sm" aria-hidden />
            <span data-testid="design-request-target" className="truncate text-text">
              {(spot.more?.length ?? 0) > 0 ? `${pickedIn(spot).length} elements` : target === null || target.label === "" ? (screenOf(spot.screenId)?.name ?? "") : target.label}
              {target === null || target.label === "" || (spot.more?.length ?? 0) > 0 ? null : (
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
          {remote ? null : <NoteBox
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
            passes={passesBox}
            onCancel={() => tools.setSpot(null)}
            onSend={async (text) => {
              const r = await call((c) => c.SendDesignRequest({ id: artifact.id, screenId: spot.screenId, target, ...(spot.more === undefined ? {} : { more: spot.more.map((t) => ({ screenId: t.screenId, target: t.target })) }), text }));
              if (r.ok) tools.setSpot(null);
              return r.ok;
            }}
          />}
        </div>
      ) : null}
      <div {...own} onContextMenu={(e) => e.stopPropagation()} className="contents cursor-auto">{children}</div>
    </div>
  );
}
