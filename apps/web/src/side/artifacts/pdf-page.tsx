import type { PdfEdit, PdfRect } from "@aftermath/contracts";
import type { PageViewport } from "pdfjs-dist";
import { type CSSProperties, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { PageSize } from "./pdf-layout";
import { type PdfDoc, pdfLib } from "./pdf-js";

/*
 * One page of a PDF: the page as it is drawn, its text over it to select, then what can be pressed:
 * links, highlights with a note, form fields. Drawn again beside what is there and put in its place,
 * so a zoom or a change never blanks it.
 */

/** The most a page is drawn with, in pixels: past it a zoomed page is a little soft instead of slow. */
const PIXELS_MAX = 24_000_000;
const HIGHLIGHT = 9;
/** From one note's button to the next (`.pdf-note`). */
const NOTE_STEP = 22;

interface Annotation {
  readonly id: string;
  readonly subtype: string;
  readonly annotationType: number;
  readonly rect: readonly [number, number, number, number];
  readonly color?: ArrayLike<number> | null;
  readonly url?: string;
  readonly dest?: unknown;
  readonly contentsObj?: { readonly str: string };
  readonly fieldType?: string;
  readonly fieldName?: string;
  readonly fieldValue?: unknown;
  readonly readOnly?: boolean;
  readonly hidden?: boolean;
  readonly alternativeText?: string;
  readonly multiLine?: boolean;
  readonly maxLen?: number;
  readonly checkBox?: boolean;
  readonly radioButton?: boolean;
  readonly buttonValue?: string;
  readonly exportValue?: string;
  readonly options?: ReadonlyArray<{ readonly exportValue: string; readonly displayValue: string }>;
}

export interface Hit {
  readonly rects: readonly PdfRect[];
  readonly current: boolean;
}

export function PdfPage({
  doc,
  n,
  size,
  scale,
  top,
  hits,
  edit,
  onDest,
}: {
  doc: PdfDoc;
  /** From 1. */
  n: number;
  size: PageSize;
  scale: number;
  top: number;
  hits: readonly Hit[];
  /** Null: only looked at. */
  edit: ((edits: readonly PdfEdit[]) => void) | null;
  onDest: (dest: unknown) => void;
}) {
  const picture = useRef<HTMLDivElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState<{ readonly view: PageViewport; readonly notes: readonly Annotation[] } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const forms = edit !== null;

  useEffect(() => {
    let stale = false;
    let stop = (): void => undefined;
    const draw = async (): Promise<void> => {
      const [{ TextLayer, AnnotationMode }, page] = await Promise.all([pdfLib(), doc.getPage(n)]);
      if (stale) return;
      const view = page.getViewport({ scale });
      const density = Math.min(window.devicePixelRatio || 1, Math.sqrt(PIXELS_MAX / Math.max(1, view.width * view.height)));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(view.width * density));
      canvas.height = Math.max(1, Math.floor(view.height * density));
      canvas.className = "absolute inset-0 size-full";
      const task = page.render({ canvas, viewport: view, transform: density === 1 ? undefined : [density, 0, 0, density, 0, 0], annotationMode: forms ? AnnotationMode.ENABLE_FORMS : AnnotationMode.ENABLE });
      const container = document.createElement("div");
      container.className = "pdf-text";
      const layer = new TextLayer({ textContentSource: page.streamTextContent(), container, viewport: view });
      stop = () => {
        task.cancel();
        layer.cancel();
      };
      const [notes] = await Promise.all([page.getAnnotations() as Promise<Annotation[]>, task.promise, layer.render()]);
      if (stale) return;
      const end = document.createElement("div");
      end.className = "pdf-text-end";
      container.append(end);
      picture.current?.replaceChildren(canvas);
      words.current?.replaceChildren(container);
      setShown({ view: page.getViewport({ scale: 1 }), notes: notes.filter((a) => a.hidden !== true) });
    };
    draw().catch(() => undefined);
    return () => {
      stale = true;
      stop();
    };
  }, [doc, n, scale, forms]);

  const place = (rect: readonly number[]): CSSProperties => {
    const [x1 = 0, y1 = 0] = shown!.view.convertToViewportPoint(rect[0] ?? 0, rect[1] ?? 0);
    const [x2 = 0, y2 = 0] = shown!.view.convertToViewportPoint(rect[2] ?? 0, rect[3] ?? 0);
    return { left: Math.min(x1, x2) * scale, top: Math.min(y1, y2) * scale, width: Math.abs(x2 - x1) * scale, height: Math.abs(y2 - y1) * scale };
  };

  // The notes stand in the margin beside their lines, below each other where two are close.
  const noteTops = new Map<string, number>();
  if (shown !== null) {
    const noted = shown.notes.filter((a) => a.annotationType === HIGHLIGHT && (a.contentsObj?.str ?? "") !== "").map((a) => ({ id: a.id, top: Number(place(a.rect).top) - 3 }));
    let free = 0;
    for (const m of noted.toSorted((a, b) => a.top - b.top)) {
      noteTops.set(m.id, Math.max(m.top, free));
      free = noteTops.get(m.id)! + NOTE_STEP;
    }
  }

  return (
    <section
      data-testid="pdf-page"
      data-page={n}
      data-drawn={shown !== null}
      aria-label={`Page ${n}`}
      className="pdf-page"
      style={{ top, width: Math.round(size.width * scale), height: Math.round(size.height * scale), "--total-scale-factor": scale } as CSSProperties}
    >
      <div ref={picture} className="absolute inset-0" />
      {shown === null ? null : (
        <div aria-hidden className="pointer-events-none absolute inset-0">
          {hits.flatMap((h, i) => h.rects.map((r, j) => <span key={`${i}-${j}`} data-testid={h.current ? "pdf-hit-current" : "pdf-hit"} className={h.current ? "pdf-hit pdf-hit-current" : "pdf-hit"} style={place(r)} />))}
        </div>
      )}
      <div
        ref={words}
        className="absolute inset-0 isolate"
        onPointerDown={(e) => {
          // While a selection is drawn past the end of the text, it stays with the last line.
          const layer = e.currentTarget.firstElementChild;
          layer?.classList.add("selecting");
          window.addEventListener("pointerup", () => layer?.classList.remove("selecting"), { once: true });
        }}
      />
      {shown === null
        ? null
        : shown.notes.map((a): ReactNode => {
            if (a.subtype === "Link") {
              const style = place(a.rect);
              return a.url !== undefined ? (
                <a key={a.id} href={a.url} target="_blank" rel="noreferrer" title={a.url} aria-label={a.url} data-testid="pdf-link" className="pdf-press" style={style} />
              ) : a.dest === undefined || a.dest === null ? null : (
                <button key={a.id} type="button" aria-label="Go to this part" data-testid="pdf-link" className="pdf-press" style={style} onClick={() => onDest(a.dest)} />
              );
            }
            if (a.annotationType === HIGHLIGHT) {
              const note = a.contentsObj?.str ?? "";
              return (
                <Highlight
                  key={a.id}
                  note={note}
                  style={place(a.rect)}
                  noteTop={noteTops.get(a.id) ?? 0}
                  color={a.color}
                  open={open === a.id}
                  onOpen={(on) => setOpen(on ? a.id : null)}
                  onRemove={edit === null ? null : () => edit([{ do: "unmark", page: n, mark: a.id }])}
                />
              );
            }
            if (edit !== null && a.fieldType !== undefined && a.fieldName !== undefined) {
              const { fieldName } = a;
              return <Field key={a.id} a={a} style={place(a.rect)} scale={scale} onFill={(value) => edit([{ do: "fill", field: fieldName, value }])} />;
            }
            return null;
          })}
    </section>
  );
}

function Highlight({
  note,
  style,
  noteTop,
  color,
  open,
  onOpen,
  onRemove,
}: {
  note: string;
  style: CSSProperties;
  noteTop: number;
  color: ArrayLike<number> | null | undefined;
  open: boolean; 
  onOpen: (on: boolean) => void;
  onRemove: (() => void) | null;
}) {
  const card = useRef<HTMLDivElement>(null);
  const [left, setLeft] = useState(0);
  // Kept on the page: a highlight at the right edge has its card to the left.
  useLayoutEffect(() => {
    if (!open || card.current === null) return;
    const page = card.current.closest(".pdf-page")!.getBoundingClientRect();
    const box = card.current.getBoundingClientRect();
    if (box.right - left > page.right) setLeft(Math.max(page.left - (box.left - left), page.right - (box.right - left)));
  }, [open]);
  return (
    <>
      <div data-testid="pdf-highlight" className="pointer-events-none absolute" style={style}>
        {note === "" && onRemove !== null ? <button type="button" aria-label="Highlight" aria-expanded={open} data-testid="pdf-mark" className="pdf-mark-corner" onClick={() => onOpen(!open)} /> : null}
      </div>
      {note === "" ? null : (
        <button type="button" title={note} aria-label={`Note: ${note}`} aria-expanded={open} data-testid="pdf-note" className="pdf-note" style={{ top: noteTop, ...(color === undefined || color === null ? {} : { backgroundColor: `rgb(${Array.from(color).join(" ")})` }) }} onClick={() => onOpen(!open)}>
          <Icon name="note" size="sm" />
        </button>
      )}
      {open ? (
        <div
          ref={card}
          role="dialog"
          aria-label="Highlight"
          className="absolute z-30 flex w-56 flex-col gap-2 rounded-card border border-border bg-surface p-3 text-ui-sm text-text shadow-lg"
          style={note === "" ? { left: style.left, top: Number(style.top) + Number(style.height) + 6, translate: left } : { right: 6, top: noteTop + NOTE_STEP + 2 }}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.stopPropagation();
            onOpen(false);
          }}
        >
          {note === "" ? null : (
            <p data-testid="pdf-note-text" className="break-words whitespace-pre-wrap select-text">
              {note}
            </p>
          )}
          <div className="flex justify-end gap-1">
            {onRemove === null ? null : (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="pdf-highlight-remove"
                onClick={() => {
                  onOpen(false);
                  onRemove();
                }}
              >
                Remove
              </Button>
            )}
            <Button type="button" variant="ghost" size="xs" autoFocus onClick={() => onOpen(false)}>
              Close
            </Button>
          </div>
        </div>
      ) : null}
    </>
  );
}

const textValue = (v: unknown): string => (Array.isArray(v) ? String(v[0] ?? "") : typeof v === "string" ? v : "");

/** A form field to fill by hand; stored as it is left. */
function Field({ a, style, scale, onFill }: { a: Annotation; style: CSSProperties; scale: number; onFill: (value: string) => void }) {
  const was = textValue(a.fieldValue);
  const [text, setText] = useState(was);
  useEffect(() => setText(was), [was]);
  const name = a.alternativeText || a.fieldName;
  const common = { "aria-label": name, title: name, "data-testid": "pdf-field", "data-field": a.fieldName, disabled: a.readOnly === true, className: "pdf-field", style: { ...style, fontSize: Math.min(12, (a.rect[3] - a.rect[1]) * 0.62) * scale } };
  if (a.fieldType === "Tx") {
    const keep = (): void => {
      if (text !== was) onFill(text);
    };
    const shared = { ...common, value: text, maxLength: a.maxLen === undefined || a.maxLen <= 0 ? undefined : a.maxLen, onBlur: keep };
    return a.multiLine === true ? (
      <textarea {...shared} onChange={(e) => setText(e.target.value)} />
    ) : (
      <input
        type="text"
        {...shared}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
        }}
      />
    );
  }
  if (a.fieldType === "Btn" && a.checkBox === true) return <input type="checkbox" {...common} checked={a.fieldValue === a.exportValue} onChange={(e) => onFill(e.target.checked ? "on" : "off")} />;
  if (a.fieldType === "Btn" && a.radioButton === true) return <input type="radio" name={a.fieldName} {...common} checked={a.fieldValue === a.buttonValue} onChange={() => onFill(a.buttonValue ?? "")} />;
  if (a.fieldType === "Ch") {
    return (
      <select {...common} value={was} onChange={(e) => onFill(e.target.value)}>
        {(a.options ?? []).some((o) => o.exportValue === was) ? null : <option value={was}>{was}</option>}
        {(a.options ?? []).map((o) => (
          <option key={o.exportValue} value={o.exportValue}>
            {o.displayValue}
          </option>
        ))}
      </select>
    );
  }
  return null;
}
