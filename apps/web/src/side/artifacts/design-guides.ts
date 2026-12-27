/* The rulers' marks. Pure. */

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
