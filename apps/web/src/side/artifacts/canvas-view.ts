/*
 * The design canvas's view: where its content sits and how large. Pure. `x`/`y`: the content's
 * origin in the viewport, in pixels; `scale`: 1 draws a screen at its own size.
 */

export interface CanvasView {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}
export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
export interface Size {
  readonly width: number;
  readonly height: number;
}

export const MIN_SCALE = 0.05;
export const MAX_SCALE = 4;
/** Room around the content when it is fitted, and for the names over the screens. */
const MARGIN = 32;
const STEP = 1.25;

const clampScale = (scale: number): number => Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));

/** The box around every screen; null without screens. */
export const boundsOf = (screens: readonly Box[]): Box | null => {
  if (screens.length === 0) return null;
  const x = Math.min(...screens.map((s) => s.x));
  const y = Math.min(...screens.map((s) => s.y));
  return { x, y, width: Math.max(...screens.map((s) => s.x + s.width)) - x, height: Math.max(...screens.map((s) => s.y + s.height)) - y };
};

/** All of `box`, centred, never larger than its own size. */
export const fitView = (box: Box, viewport: Size): CanvasView => {
  const scale = clampScale(Math.min(1, (viewport.width - 2 * MARGIN) / box.width, (viewport.height - 2 * MARGIN) / box.height));
  return {
    scale,
    x: (viewport.width - box.width * scale) / 2 - box.x * scale,
    y: (viewport.height - box.height * scale) / 2 - box.y * scale,
  };
};

/** Zooms to `scale`, keeping what is under `at` (a viewport point) in its place. */
export const zoomAt = (view: CanvasView, scale: number, at: { readonly x: number; readonly y: number }): CanvasView => {
  const next = clampScale(scale);
  const k = next / view.scale;
  return { scale: next, x: at.x - (at.x - view.x) * k, y: at.y - (at.y - view.y) * k };
};

/** One step in or out, about the viewport's middle. */
export const zoomStep = (view: CanvasView, direction: 1 | -1, viewport: Size): CanvasView =>
  zoomAt(view, direction === 1 ? view.scale * STEP : view.scale / STEP, { x: viewport.width / 2, y: viewport.height / 2 });

/** A pinch or a Command-scroll's new scale. */
export const wheelScale = (scale: number, deltaY: number): number => scale * Math.exp(-Math.max(-50, Math.min(50, deltaY)) / 100);

/** At its own size, about the viewport's middle. */
export const actualSize = (view: CanvasView, viewport: Size): CanvasView => zoomAt(view, 1, { x: viewport.width / 2, y: viewport.height / 2 });
