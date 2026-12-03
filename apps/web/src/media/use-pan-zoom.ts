import { type PointerEvent, useCallback, useEffect, useRef, useState } from "react";

export const ZOOM_MIN = 1;
export const ZOOM_MAX = 8;
/** One step of the buttons and the `+` / `-` keys. */
export const ZOOM_STEP = 1.5;
/** Where a double click on the unzoomed image goes. */
export const ZOOM_DOUBLE_CLICK = 2.5;
/** Wheel sensitivity: a trackpad pinch arrives as a ctrl-wheel with small deltas, so it gets more. */
const WHEEL_RATE = 0.0025;
const PINCH_RATE = 0.012;

export interface PanZoom {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

const IDENTITY: PanZoom = { scale: 1, x: 0, y: 0 };
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/**
 * Pan and zoom for one stage element (the image's box): wheel or pinch zooms toward the pointer,
 * a drag pans while zoomed, and the view can never be dragged past the image's edges. The image
 * is drawn with `transform: translate(x, y) scale(scale)` from its centre.
 */
export function usePanZoom() {
  const [view, setView] = useState<PanZoom>(IDENTITY);
  // The stage mounts inside a dialog portal, after this hook's first effects: kept in state too, so
  // the wheel listener attaches the moment it exists (a ref alone would miss the first wheel).
  const stage = useRef<HTMLElement | null>(null);
  const [stageEl, setStageEl] = useState<HTMLElement | null>(null);
  const stageRef = useCallback((el: HTMLElement | null) => {
    stage.current = el;
    setStageEl(el);
  }, []);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  /** The last change was a step (button, key, double click): animate it. A wheel or drag follows the hand. */
  const [smooth, setSmooth] = useState(true);

  /** Keeps the scaled image covering the stage: no pan past its edges, none at all at 1×. */
  const bound = useCallback(
    (v: PanZoom): PanZoom => {
      const el = stage.current;
      if (el === null || v.scale <= ZOOM_MIN) return IDENTITY;
      const maxX = ((v.scale - 1) * el.clientWidth) / 2;
      const maxY = ((v.scale - 1) * el.clientHeight) / 2;
      return { scale: v.scale, x: clamp(v.x, -maxX, maxX), y: clamp(v.y, -maxY, maxY) };
    },
    [],
  );

  /**
   * Zoom by `factor` keeping the point under (`clientX`, `clientY`) still; the stage's centre
   * when no point is given (buttons and keys).
   */
  const zoomBy = useCallback(
    (factor: number, clientX?: number, clientY?: number, animate = clientX === undefined) => {
      const el = stage.current;
      if (el === null) return;
      setSmooth(animate);
      const box = el.getBoundingClientRect();
      // The point, relative to the stage's centre (the transform's origin).
      const px = clientX === undefined ? 0 : clientX - (box.left + box.width / 2);
      const py = clientY === undefined ? 0 : clientY - (box.top + box.height / 2);
      setView((v) => {
        const scale = clamp(v.scale * factor, ZOOM_MIN, ZOOM_MAX);
        const k = scale / v.scale;
        return bound({ scale, x: px - (px - v.x) * k, y: py - (py - v.y) * k });
      });
    },
    [bound],
  );

  const reset = useCallback(() => {
    setSmooth(true);
    setView(IDENTITY);
  }, []);

  // The wheel listener must be non-passive to keep the page (and the chat behind) from scrolling.
  useEffect(() => {
    const el = stageEl;
    if (el === null) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rate = e.ctrlKey ? PINCH_RATE : WHEEL_RATE;
      zoomBy(Math.exp(-e.deltaY * rate), e.clientX, e.clientY);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [stageEl, zoomBy]);

  const onDoubleClick = (e: { clientX: number; clientY: number }) => {
    if (view.scale > ZOOM_MIN) reset();
    else zoomBy(ZOOM_DOUBLE_CLICK, e.clientX, e.clientY, true);
  };

  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    if (view.scale <= ZOOM_MIN || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
    setDragging(true);
    setSmooth(false);
  };
  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (d === null || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    drag.current = { id: d.id, x: e.clientX, y: e.clientY };
    setView((v) => bound({ scale: v.scale, x: v.x + dx, y: v.y + dy }));
  };
  const onPointerUp = (e: PointerEvent<HTMLElement>) => {
    if (drag.current?.id !== e.pointerId) return;
    drag.current = null;
    setDragging(false);
  };

  return {
    stageRef,
    view,
    zoomBy,
    reset,
    dragging,
    smooth,
    handlers: { onDoubleClick, onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp },
  };
}
