import type { PdfRect } from "@aftermath/contracts";

/* Where a PDF's pages lie under each other, and what a selection covers on them. Pure. */

export interface PageSize {
  readonly width: number;
  readonly height: number;
}
export const PAGE_GAP = 12;
export const PAGE_PAD = 12;
export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 5;
/** Pages kept drawn above and below the ones in view. */
const AROUND = 1;

export interface PageLayout {
  readonly tops: readonly number[];
  readonly width: number;
  readonly height: number;
}
export const layoutOf = (sizes: readonly PageSize[], scale: number): PageLayout => {
  let y = PAGE_PAD;
  const tops = sizes.map((s) => {
    const top = y;
    y += Math.round(s.height * scale) + PAGE_GAP;
    return top;
  });
  return { tops, width: Math.max(0, ...sizes.map((s) => Math.round(s.width * scale))) + 2 * PAGE_PAD, height: y - PAGE_GAP + PAGE_PAD };
};
/** The page (from 0) at a height. */
export const pageAt = (tops: readonly number[], y: number): number => {
  let low = 0;
  let high = tops.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (tops[mid]! <= y) low = mid;
    else high = mid - 1;
  }
  return low;
};
export const drawnPages = (tops: readonly number[], top: number, height: number): readonly [from: number, to: number] => [
  Math.max(0, pageAt(tops, top) - AROUND),
  Math.min(tops.length - 1, pageAt(tops, top + height) + AROUND),
];
/** The page that fills most of the view, which the page number names: the last one at the end, however short. */
export const currentPage = ({ tops, height: all }: PageLayout, top: number, height: number): number => (top > 0 && top + height >= all - 2 ? tops.length - 1 : pageAt(tops, top + height / 3));

export const fitScale = (sizes: readonly PageSize[], width: number): number => clampZoom((width - 2 * PAGE_PAD) / Math.max(1, ...sizes.map((s) => s.width)));
export const clampZoom = (z: number): number => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
const STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
export const zoomStep = (now: number, by: 1 | -1): number => (by > 0 ? STEPS.find((s) => s > now * 1.01) : STEPS.findLast((s) => s < now * 0.99)) ?? now;

interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}
/** A selection's boxes on one page (its own box `page`), one per line, from the page's top left at scale 1. */
export const linesOn = (page: Box, boxes: readonly Box[], scale: number): Box[] => {
  const lines: Array<{ left: number; top: number; right: number; bottom: number }> = [];
  for (const b of boxes) {
    const c = { left: Math.max(b.left, page.left), top: Math.max(b.top, page.top), right: Math.min(b.right, page.right), bottom: Math.min(b.bottom, page.bottom) };
    const h = c.bottom - c.top;
    // Nothing of it, or the whole page (the space after the text).
    if (c.right - c.left < 1 || h < 2 || h > (page.bottom - page.top) * 0.5) continue;
    const line = lines.find((l) => Math.min(l.bottom, c.bottom) - Math.max(l.top, c.top) > 0.6 * Math.min(h, l.bottom - l.top) && c.left - l.right < h && l.left - c.right < h);
    if (line === undefined) lines.push(c);
    else {
      line.left = Math.min(line.left, c.left);
      line.top = Math.min(line.top, c.top);
      line.right = Math.max(line.right, c.right);
      line.bottom = Math.max(line.bottom, c.bottom);
    }
  }
  return lines.map((l) => ({ left: (l.left - page.left) / scale, top: (l.top - page.top) / scale, right: (l.right - page.left) / scale, bottom: (l.bottom - page.top) / scale }));
};
export const rectFrom = ([x1, y1, x2, y2]: readonly [number, number, number, number]): PdfRect => {
  const r = (n: number): number => Math.round(n * 100) / 100;
  return [r(Math.min(x1, x2)), r(Math.min(y1, y2)), r(Math.max(x1, x2)), r(Math.max(y1, y2))];
};
