import type { MediaGrant } from "@aftermath/contracts";
import { ChevronLeftIcon, ChevronRightIcon, MinusIcon, PlusIcon } from "lucide-react";
import { type KeyboardEvent, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { usePanZoom, ZOOM_MAX, ZOOM_MIN, ZOOM_STEP } from "./use-pan-zoom";

const STAGE_W = "90vw";
const STAGE_H = "90vh";

/** Marks an image's enlarge button: the zoomed view steps through these in document order. */
const ZOOMABLE_ATTR = "data-media-zoomable";
/**
 * The gallery is the conversation the image sits in (the chat log), so the arrows step through
 * every image of that chat — attachments and agent media alike — and never into another panel.
 * The log is virtualised: only images of mounted turns are reachable.
 */
const GALLERY_SCOPE = '[role="log"]';

interface Shown {
  /** The enlarge button of the image on screen: its place in the gallery. */
  readonly el: HTMLElement;
  readonly src: string;
  readonly alt: string;
  readonly index: number;
  readonly total: number;
}

const galleryOf = (el: HTMLElement): HTMLElement[] => {
  const scope: ParentNode = el.closest(GALLERY_SCOPE) ?? el.ownerDocument;
  return [...scope.querySelectorAll<HTMLElement>(`[${ZOOMABLE_ATTR}]`)];
};

const shownAt = (el: HTMLElement, gallery: HTMLElement[]): Shown | null => {
  const img = el.querySelector("img");
  if (img === null) return null;
  return {
    el,
    src: img.currentSrc || img.src,
    alt: img.alt,
    index: Math.max(0, gallery.indexOf(el)),
    total: gallery.length,
  };
};

const NAV_BUTTON_CLASS =
  "absolute top-1/2 flex size-10 -translate-y-1/2 items-center justify-center rounded-full border border-white/10 bg-black/55 text-white/85 backdrop-blur-md transition hover:bg-black/75 hover:text-white focus-visible:outline-2 focus-visible:outline-white/60";
/** The bottom bar: zoom out · level (resets) · zoom in, then the gallery position. */
const PILL_CLASS =
  "flex items-center rounded-full border border-white/10 bg-black/55 p-0.5 text-white/85 backdrop-blur-md";
// aria-disabled, not disabled: a focused button that turns disabled drops focus to the body, and
// the viewer's keys (arrows, + - 0) would stop reaching it.
const PILL_BUTTON_CLASS =
  "flex size-7 items-center justify-center rounded-full transition hover:bg-white/10 hover:text-white aria-disabled:cursor-default aria-disabled:opacity-35 aria-disabled:hover:bg-transparent";

export function MediaView({
  grant,
  src,
  alt,
  testId,
  pathAttr,
  onFailed,
}: {
  grant: MediaGrant;
  src: string;
  alt: string;
  testId: string;
  /** Agent-mentioned path, exposed as `data-path`. */
  pathAttr?: string;
  /** The bytes did not load; the owner re-grants or falls back to text. */
  onFailed?: () => void;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  // The zoomed image: this one at first, then whichever the arrows stepped to.
  const [shown, setShown] = useState<Shown | null>(null);
  const zoom = usePanZoom();
  if (grant.kind === "video") {
    return (
      <video
        data-testid={testId}
        data-kind="video"
        data-path={pathAttr}
        src={src}
        controls
        onError={onFailed}
        preload="metadata"
        aria-label={alt}
        className="max-h-80 max-w-full rounded-md"
      />
    );
  }
  const open = () => {
    const el = buttonRef.current;
    if (el === null) return;
    zoom.reset();
    const gallery = galleryOf(el);
    setShown(shownAt(el, gallery) ?? { el, src, alt, index: 0, total: 1 });
  };
  /** One image back (-1) or on (+1) in the gallery; nothing past either end. The next one starts unzoomed. */
  const step = (dir: -1 | 1) => {
    if (shown === null) return;
    // Read again on every step: turns mount and unmount while the view is open.
    const gallery = galleryOf(shown.el);
    const at = gallery.indexOf(shown.el);
    const next = at === -1 ? undefined : gallery[at + dir];
    if (next === undefined) return;
    const view = shownAt(next, gallery);
    if (view === null) return;
    zoom.reset();
    setShown(view);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "ArrowLeft") step(-1);
    else if (e.key === "ArrowRight") step(1);
    else if (e.key === "+" || e.key === "=") zoom.zoomBy(ZOOM_STEP);
    else if (e.key === "-" || e.key === "_") zoom.zoomBy(1 / ZOOM_STEP);
    else if (e.key === "0") zoom.reset();
    else return;
    e.preventDefault();
  };
  const { scale, x, y } = zoom.view;
  const zoomed = scale > ZOOM_MIN;
  const hasPrev = shown !== null && shown.index > 0;
  const hasNext = shown !== null && shown.index < shown.total - 1;
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        {...{ [ZOOMABLE_ATTR]: "" }}
        onClick={open}
        className="block cursor-zoom-in rounded-md"
        aria-label={`Enlarge ${alt}`}
      >
        <img
          data-testid={testId}
          data-kind="image"
          data-path={pathAttr}
          src={src}
          alt={alt}
          onError={onFailed}
          className="max-h-80 max-w-full rounded-md object-contain"
        />
      </button>
      <Dialog open={shown !== null} onOpenChange={(o) => (o ? open() : setShown(null))}>
        <DialogContent
          data-testid="media-zoom"
          data-index={shown?.index}
          data-scale={scale.toFixed(2)}
          onKeyDown={onKeyDown}
          className="w-auto max-w-none border-0 bg-transparent p-0 shadow-none sm:max-w-none"
        >
          <DialogTitle className="sr-only">{shown?.alt ?? alt}</DialogTitle>
          <DialogDescription className="sr-only">
            Enlarged image{shown !== null && shown.total > 1 ? `, ${shown.index + 1} of ${shown.total}` : ""}.
            Scroll or pinch to zoom, double-click to zoom in or out, drag to pan.
          </DialogDescription>
          {/* The stage keeps the zoomed image inside the viewer's box. */}
          <div
            ref={zoom.stageRef}
            data-testid="media-zoom-stage"
            {...zoom.handlers}
            style={{ width: STAGE_W, height: STAGE_H }}
            className={cn(
              "touch-none select-none overflow-hidden rounded-md",
              zoomed ? (zoom.dragging ? "cursor-grabbing" : "cursor-grab") : "cursor-zoom-in",
            )}
          >
            <img
              src={shown?.src ?? src}
              alt={shown?.alt ?? alt}
              draggable={false}
              style={{ transform: `translate(${x}px, ${y}px) scale(${scale})` }}
              className={cn(
                "size-full object-contain will-change-transform",
                // Animated for steps (buttons, keys, double click); a drag or a wheel follows the hand.
                zoom.smooth ? "transition-transform duration-150 ease-out" : "",
              )}
            />
          </div>
          {hasPrev ? (
            <button
              type="button"
              data-testid="media-zoom-prev"
              aria-label="Previous image"
              className={`${NAV_BUTTON_CLASS} left-3`}
              onClick={() => step(-1)}
            >
              <ChevronLeftIcon className="size-5" />
            </button>
          ) : null}
          {hasNext ? (
            <button
              type="button"
              data-testid="media-zoom-next"
              aria-label="Next image"
              className={`${NAV_BUTTON_CLASS} right-3`}
              onClick={() => step(1)}
            >
              <ChevronRightIcon className="size-5" />
            </button>
          ) : null}
          <div className={`${PILL_CLASS} absolute bottom-3 left-1/2 -translate-x-1/2`}>
            <button
              type="button"
              data-testid="media-zoom-out"
              aria-label="Zoom out"
              aria-disabled={!zoomed}
              className={PILL_BUTTON_CLASS}
              onClick={() => zoomed && zoom.zoomBy(1 / ZOOM_STEP)}
            >
              <MinusIcon className="size-3.5" />
            </button>
            <button
              type="button"
              data-testid="media-zoom-level"
              aria-label="Reset zoom"
              title="Reset zoom (0)"
              className="h-7 min-w-12 rounded-full px-1.5 font-mono text-[11px] tabular-nums text-white/80 transition hover:text-white"
              onClick={zoom.reset}
            >
              {Math.round(scale * 100)}%
            </button>
            <button
              type="button"
              data-testid="media-zoom-in"
              aria-label="Zoom in"
              aria-disabled={scale >= ZOOM_MAX}
              className={PILL_BUTTON_CLASS}
              onClick={() => scale < ZOOM_MAX && zoom.zoomBy(ZOOM_STEP)}
            >
              <PlusIcon className="size-3.5" />
            </button>
            {shown !== null && shown.total > 1 ? (
              <>
                <span aria-hidden="true" className="mx-1 h-3.5 w-px bg-white/15" />
                <span
                  data-testid="media-zoom-counter"
                  aria-hidden="true"
                  className="pr-2 pl-1 font-mono text-[11px] tabular-nums text-white/80"
                >
                  {shown.index + 1} / {shown.total}
                </span>
              </>
            ) : null}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
