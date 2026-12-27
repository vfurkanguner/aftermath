import { DESIGN_STICKY_COLOR_NAMES, DESIGN_STICKY_COLORS, DESIGN_STICKY_FONT, DESIGN_STICKY_INK, DESIGN_STICKY_SIDE, DESIGN_STICKY_TEXT_MAX, type DesignSticky, type DesignStickyColor } from "@aftermath/contracts";
import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import type { DesignStickies } from "@/data/design-stickies";
import { cn } from "@/lib/utils";
import type { Box, CanvasView } from "./canvas-view";
import type { DesignTools } from "./design-canvas";
import type { DesignEdits } from "./design-edits";
import { type Handle, resized } from "./design-geometry";
import type { Point } from "./design-pick";

/*
 * The owner's own notes over a design's canvas: placed with the Note tool, written, carried, resized
 * and coloured here. Nothing of them is the design's (`contracts/design-stickies.ts`).
 */

/** A new note as it shows on the screen, whatever the zoom; its words keep that size on the canvas. */
const NEW = { width: 184, height: 132, font: 14 } as const;
const SCALE = { min: 0.25, max: 1 } as const;
const HANDLES: readonly (readonly [Handle, string])[] = [
  ["nw", "-top-1 -left-1 cursor-nwse-resize"],
  ["ne", "-top-1 -right-1 cursor-nesw-resize"],
  ["sw", "-bottom-1 -left-1 cursor-nesw-resize"],
  ["se", "-right-1 -bottom-1 cursor-nwse-resize"],
];
const ARROWS: Readonly<Record<string, readonly [number, number]>> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const clamp = (n: number, { min, max }: { readonly min: number; readonly max: number }): number => Math.round(Math.max(min, Math.min(n, max)));

/** A note where the owner clicked, its corner there. */
export const newSticky = (at: Point, scale: number, page: string, color: DesignStickyColor): DesignSticky => {
  const k = Math.max(SCALE.min, Math.min(scale, SCALE.max));
  return { id: crypto.randomUUID(), page, x: Math.round(at.x), y: Math.round(at.y), width: clamp(NEW.width / k, DESIGN_STICKY_SIDE), height: clamp(NEW.height / k, DESIGN_STICKY_SIDE), font: clamp(NEW.font / k, DESIGN_STICKY_FONT), color, text: "" };
};

interface Drag {
  readonly pointer: number;
  readonly from: Point;
  readonly was: DesignSticky;
  readonly handle: Handle | null;
  now: DesignSticky;
}

/** `tools` null: only looked at (an earlier version, another Mac's window). */
export function Stickies({ through, stickies, page, view, tools, edits }: { through: boolean; stickies: DesignStickies; page: string; view: CanvasView; tools: DesignTools | null; edits: DesignEdits }) {
  /** One that is only here: new, or with words that could not be stored. `was`: as it is stored. */
  const [draft, setDraft] = useState<{ readonly note: DesignSticky; readonly was: DesignSticky | null } | null>(null);
  /** Deleted while it was written: its box says its last words after. */
  const deleted = useRef<string | null>(null);
  const [writing, setWriting] = useState<string | null>(null);
  const [moved, setMoved] = useState<DesignSticky | null>(null);
  const drag = useRef<Drag | null>(null);
  const [color, setColor] = useState<DesignStickyColor>("yellow");
  const layer = useRef<HTMLDivElement>(null);
  const focusCanvas = (): void => layer.current?.closest<HTMLElement>("[data-testid=design-canvas]")?.focus({ preventScroll: true });
  const here = [...stickies.all.filter((s) => s.id !== draft?.note.id), ...(draft === null ? [] : [draft.note])].filter((s) => s.page === page);

  /** Stores a change to one, null for none; the way back is its own. */
  const store = (was: DesignSticky | null, next: DesignSticky | null): Promise<boolean> => {
    const id = (next ?? was)!.id;
    const set = (to: DesignSticky | null): Promise<boolean> => (to === null ? stickies.remove(id) : stickies.put(to));
    const stored = set(next);
    edits.beside({ undo: () => void set(was), redo: () => void set(next) }, stored);
    return stored;
  };
  const change = (was: DesignSticky, next: DesignSticky): void => {
    if (was.id === draft?.note.id) setDraft({ ...draft, note: next });
    else if (JSON.stringify(was) !== JSON.stringify(next)) void store(was, next);
  };
  const remove = (s: DesignSticky): void => {
    if (writing === s.id) deleted.current = s.id;
    setWriting(null);
    tools?.setSticky(null);
    const stored = s.id === draft?.note.id ? draft.was : s;
    setDraft((d) => (d?.note.id === s.id ? null : d));
    if (stored !== null) void store(stored, null);
    focusCanvas();
  };
  /** Its words are written: nothing written is no note. */
  const written = (s: DesignSticky, text: string, height: number): void => {
    if (deleted.current === s.id) {
      deleted.current = null;
      return;
    }
    // Another may be written already.
    setWriting((id) => (id === s.id ? null : id));
    const next = { ...s, text: text.trimEnd(), height: clamp(Math.max(s.height, height), DESIGN_STICKY_SIDE) };
    const was = s.id === draft?.note.id ? draft.was : s;
    setDraft((d) => (d?.note.id === s.id ? null : d));
    if (next.text === "") return was === null ? undefined : void store(was, null);
    if (JSON.stringify(was) === JSON.stringify(next)) return;
    void store(was, next).then((ok) => {
      if (ok) return;
      // The words are kept, open to be tried again.
      setDraft((d) => d ?? { note: next, was });
      setWriting((id) => id ?? next.id);
    });
  };

  const begin = (e: PointerEvent<HTMLElement>, s: DesignSticky, handle: Handle | null): void => {
    if (tools === null || e.button !== 0) return;
    // While it is written the box keeps the focus.
    if (writing === s.id) e.preventDefault();
    // Words written elsewhere on the canvas are stored as they are left.
    const at = document.activeElement;
    if (at instanceof HTMLElement && !e.currentTarget.closest("[data-testid=design-sticky]")!.contains(at)) at.blur();
    tools.setSticky(s.id);
    drag.current = { pointer: e.pointerId, from: { x: e.clientX, y: e.clientY }, was: s, handle, now: s };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const follow = (e: PointerEvent<HTMLElement>): void => {
    const d = drag.current;
    if (d === null || d.pointer !== e.pointerId) return;
    const [dx, dy] = [(e.clientX - d.from.x) / view.scale, (e.clientY - d.from.y) / view.scale];
    if (d.now === d.was && Math.hypot(dx, dy) * view.scale < 3) return;
    const box: Box = d.handle === null ? { ...d.was, x: d.was.x + dx, y: d.was.y + dy } : resized(d.was, d.handle, dx, dy, { keep: e.shiftKey, centre: false }, DESIGN_STICKY_SIDE);
    d.now = { ...d.was, x: Math.round(box.x), y: Math.round(box.y), width: clamp(box.width, DESIGN_STICKY_SIDE), height: clamp(box.height, DESIGN_STICKY_SIDE) };
    setMoved(d.now);
  };
  const end = (keep: boolean): void => {
    const d = drag.current;
    drag.current = null;
    setMoved(null);
    if (keep && d !== null && d.now !== d.was) change(d.was, d.now);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLElement>, s: DesignSticky): void => {
    // Screens may be taken by a key while the note still has the focus.
    if (e.target !== e.currentTarget || tools?.sticky !== s.id) return;
    const arrow = ARROWS[e.key];
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (arrow !== undefined) change(s, { ...s, x: s.x + arrow[0] * (e.shiftKey ? 10 : 1), y: s.y + arrow[1] * (e.shiftKey ? 10 : 1) });
    else if (e.key === "Backspace" || e.key === "Delete") remove(s);
    else if (e.key === "Enter") setWriting(s.id);
    else if (e.key === "Escape") {
      tools?.setSticky(null);
      focusCanvas();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  // A note that is gone (undone, or deleted in another window) leaves the keys to the canvas.
  const lost = tools !== null && tools.sticky !== null && !here.some((s) => s.id === tools.sticky);
  useEffect(() => {
    if (!lost) return;
    tools?.setSticky(null);
    if (document.activeElement === document.body) focusCanvas();
  }, [lost]);
  const none = tools?.sticky == null;
  useEffect(() => {
    if (none && document.activeElement?.matches("[data-testid=design-sticky]") === true) focusCanvas();
  }, [none]);

  return (
    <div ref={layer} className="contents">
      {here.map((stored) => {
        const s = moved?.id === stored.id ? moved : stored;
        const taken = tools?.sticky === s.id;
        return (
          <div
            key={s.id}
            data-testid="design-sticky"
            data-taken={taken}
            {...(tools === null ? { role: "note" } : { role: "group", tabIndex: 0, onFocus: (e) => !through && e.target === e.currentTarget && tools.sticky !== s.id && tools.setSticky(s.id) })}
            aria-label={`Note: ${s.text}`}
            // A press that is the canvas's leaves the focus, and what is taken, as they are.
            onMouseDown={(e) => (through || e.button === 1) && e.preventDefault()}
            onPointerDown={(e) => {
              if (through || e.button === 1) return;
              e.stopPropagation();
              begin(e, stored, null);
            }}
            onPointerMove={follow}
            onPointerUp={() => end(true)}
            onPointerCancel={() => end(false)}
            onDoubleClick={() => tools !== null && !through && setWriting(s.id)}
            onKeyDown={(e) => onKeyDown(e, stored)}
            className={cn("absolute rounded-sm shadow-md outline-none", tools === null ? "pointer-events-none" : !through && "cursor-move", taken && "ring-2 ring-tint")}
            style={{ left: view.x + s.x * view.scale, top: view.y + s.y * view.scale, width: s.width * view.scale, height: s.height * view.scale, background: DESIGN_STICKY_COLORS[s.color], color: DESIGN_STICKY_INK, fontSize: s.font * view.scale, lineHeight: 1.4 }}
          >
            {writing === s.id ? (
              <WriteBox sticky={s} scale={view.scale} onDone={(text, height) => written(stored, text, height)} />
            ) : (
              <p data-testid="design-sticky-text" className="size-full overflow-hidden wrap-anywhere whitespace-pre-wrap" style={{ padding: s.font * view.scale }}>
                {s.text}
              </p>
            )}
            {!taken ? null : (
              <>
                {HANDLES.map(([handle, at]) => (
                  <span
                    key={handle}
                    data-testid={`design-sticky-${handle}`}
                    onPointerDown={(e) => {
                      if (through || e.button === 1) return;
                      e.stopPropagation();
                      begin(e, stored, handle);
                    }}
                    onPointerMove={follow}
                    onPointerUp={(e) => (e.stopPropagation(), end(true))}
                    onPointerCancel={() => end(false)}
                    className={cn("absolute size-2 rounded-xs bg-bg ring-2 ring-tint", at)}
                  />
                ))}
                <div
                  role="toolbar"
                  aria-label="Note"
                  // The words keep the focus while a colour is picked.
                  onPointerDown={(e) => (e.stopPropagation(), e.preventDefault())}
                  onDoubleClick={(e) => e.stopPropagation()}
                  className="absolute bottom-full left-1/2 mb-3 flex h-9 -translate-x-1/2 cursor-default items-center gap-1 rounded-lg border border-menu-border bg-menu-bg px-2 text-ui-base text-text-muted shadow-menu"
                >
                  {DESIGN_STICKY_COLOR_NAMES.map((c) => (
                    <button
                      key={c}
                      type="button"
                      aria-label={c}
                      aria-pressed={s.color === c}
                      data-testid={`design-sticky-color-${c}`}
                      onClick={() => {
                        setColor(c);
                        change(stored, { ...stored, color: c });
                      }}
                      className="flex size-6 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className={cn("size-4 rounded-full", s.color === c && "ring-2 ring-text ring-offset-2 ring-offset-menu-bg")} style={{ background: DESIGN_STICKY_COLORS[c] }} />
                    </button>
                  ))}
                  <span aria-hidden className="mx-1 h-4 w-px bg-border" />
                  <button type="button" aria-label="Delete the note" data-testid="design-sticky-remove" onClick={() => remove(stored)} className="flex size-6 items-center justify-center rounded-md outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring">
                    <Icon name="delete" size="sm" />
                  </button>
                </div>
              </>
            )}
          </div>
        );
      })}
      {tools?.mode === "note" ? (
        <div
          data-testid="design-sticky-place"
          className={cn("absolute inset-0", !through && "cursor-crosshair")}
          onPointerDown={(e) => {
            // The canvas pans.
            if (through || e.button !== 0) return;
            e.stopPropagation();
            // The box that opens takes the focus, not the canvas under the pointer.
            e.preventDefault();
            const at = e.currentTarget.getBoundingClientRect();
            const made = newSticky({ x: (e.clientX - at.left - view.x) / view.scale, y: (e.clientY - at.top - view.y) / view.scale }, view.scale, page, color);
            tools.setMode("move");
            tools.setTaken([]);
            setDraft({ note: made, was: null });
            setWriting(made.id);
            tools.setSticky(made.id);
          }}
        />
      ) : null}
    </div>
  );
}

function WriteBox({ sticky, scale, onDone }: { sticky: DesignSticky; scale: number; onDone: (text: string, height: number) => void }) {
  const box = useRef<HTMLTextAreaElement>(null);
  const over = useRef(false);
  const text = useRef(sticky.text);
  const height = useRef(0);
  const done = (): void => {
    if (over.current) return;
    over.current = true;
    onDone(text.current, height.current);
  };
  const last = useRef(done);
  last.current = done;
  useEffect(() => {
    const el = box.current;
    el?.focus({ preventScroll: true });
    el?.setSelectionRange(el.value.length, el.value.length);
    let gone = false;
    return () => {
      gone = true;
      // The panel closed on it: what is written stays. (React's double effect in development comes right back.)
      queueMicrotask(() => gone && box.current === null && last.current());
    };
  }, []);
  return (
    <textarea
      ref={box}
      data-testid="design-sticky-box"
      aria-label="Note"
      placeholder="Write a note"
      defaultValue={sticky.text}
      maxLength={DESIGN_STICKY_TEXT_MAX}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onChange={(e) => {
        text.current = e.currentTarget.value;
        height.current = Math.ceil(e.currentTarget.scrollHeight / scale);
      }}
      onBlur={done}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
          e.preventDefault();
          const note = e.currentTarget.closest<HTMLElement>("[data-testid=design-sticky]");
          const canvas = e.currentTarget.closest<HTMLElement>("[data-testid=design-canvas]");
          done();
          // The note has the keys then; one left empty is gone.
          requestAnimationFrame(() => (note?.isConnected === true ? note : canvas)?.focus({ preventScroll: true }));
        }
      }}
      className="block size-full cursor-text resize-none bg-transparent outline-none select-text placeholder:text-current placeholder:opacity-50"
      style={{ padding: sticky.font * scale }}
    />
  );
}
