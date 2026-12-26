import type { DesignGuide } from "@aftermath/contracts";
import type { Box } from "./canvas-view";

/* The rulers' marks, and what a carried screen falls in with. Pure. */

export const RULER = 20;
const STEPS = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000] as const;
/** A numbered mark at least this far from the next, in pixels. */
const APART = 56;

/** The numbered marks of a ruler this long: where, and what they say. */
export const rulerMarks = (origin: number, scale: number, length: number): { readonly at: number; readonly value: number }[] => {
  const step = STEPS.find((s) => s * scale >= APART) ?? STEPS.at(-1)!;
  const marks: { readonly at: number; readonly value: number }[] = [];
  for (let value = Math.ceil(-origin / scale / step) * step; origin + value * scale <= length; value += step) marks.push({ at: origin + value * scale, value: value === 0 ? 0 : value });
  return marks;
};

/** `box` moved into line with the nearest edge of the others or guide within `room`, each way by itself. */
export const snapped = (box: Box, others: readonly Box[], guides: readonly Pick<DesignGuide, "axis" | "at">[], room: number): { readonly x: number; readonly y: number } => {
  const near = (from: number, size: number, starts: readonly number[], lines: readonly number[]): number => {
    let best = { by: 0, off: room };
    const offer = (by: number): void => {
      if (Math.abs(by) < best.off) best = { by, off: Math.abs(by) };
    };
    for (const s of starts) offer(s - from);
    // A guide takes either side, or the middle.
    for (const l of lines) for (const edge of [from, from + size, from + size / 2]) offer(l - edge);
    return Math.round(from + best.by);
  };
  const along = (axis: "x" | "y") => guides.filter((g) => g.axis === axis).map((g) => g.at);
  return { x: near(box.x, box.width, others.map((o) => o.x), along("x")), y: near(box.y, box.height, others.map((o) => o.y), along("y")) };
};
