import type { DesignGuide } from "@aftermath/contracts";
import { type Box, boundsOf } from "./canvas-view";
import type { Layer, Point } from "./design-pick";

/* What a hand on the canvas comes to: a selection area, handles, lines to fall in with, distances. Pure. */

/** The box between two corners. */
export const boxOf = (a: Point, b: Point): Box => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) });
export const touches = (a: Box, b: Box): boolean => a.x <= b.x + b.width && b.x <= a.x + a.width && a.y <= b.y + b.height && b.y <= a.y + a.height;
export const holds = (a: Box, b: Box): boolean => a.x <= b.x && a.y <= b.y && a.x + a.width >= b.x + b.width && a.y + a.height >= b.y + b.height;
export const hasPoint = (b: Box, p: Point): boolean => p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;

/**
 * The layers of a screen a selection area takes: a whole group once all of it is inside, else what
 * the area touches in it. `deep`: never a group, only what is in it. `layers`: as a page is read.
 */
export const layersIn = (layers: readonly Layer[], area: Box, deep: boolean): Layer[] => {
  const taken: Layer[] = [];
  /** The layers under a taken one go with it. */
  let under = Number.POSITIVE_INFINITY;
  for (const l of layers) {
    if (l.depth > under) continue;
    under = Number.POSITIVE_INFINITY;
    if (l.target.selector === "" || l.box.width <= 0 || l.box.height <= 0) continue;
    const group = l.target.kind === "area";
    if (group ? !deep && holds(area, l.box) : touches(area, l.box)) {
      taken.push(l);
      under = l.depth;
    }
  }
  return taken;
};

export const HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const;
export type Handle = (typeof HANDLES)[number];
export interface Limits {
  readonly min: number;
  readonly max: number;
}
/** `box` with a handle carried this far. `keep`: its proportions stay; `centre`: its middle does. */
export const resized = (box: Box, handle: Handle, dx: number, dy: number, how: { readonly keep: boolean; readonly centre: boolean }, limits: Limits): Box => {
  const side = { x: handle.includes("e") ? 1 : handle.includes("w") ? -1 : 0, y: handle.includes("s") ? 1 : handle.includes("n") ? -1 : 0 };
  const twice = how.centre ? 2 : 1;
  const fit = (n: number): number => Math.max(limits.min, Math.min(limits.max, n));
  let width = fit(box.width + side.x * dx * twice);
  let height = fit(box.height + side.y * dy * twice);
  if (how.keep && box.width > 0 && box.height > 0) {
    const [byWidth, byHeight] = [width / box.width, height / box.height];
    const wanted = side.x === 0 ? byHeight : side.y === 0 ? byWidth : Math.abs(byWidth - 1) > Math.abs(byHeight - 1) ? byWidth : byHeight;
    // Both sides stay within the limits.
    const scale = Math.max(limits.min / Math.min(box.width, box.height), Math.min(limits.max / Math.max(box.width, box.height), wanted));
    width = box.width * scale;
    height = box.height * scale;
  }
  width = Math.round(width);
  height = Math.round(height);
  return {
    x: Math.round(how.centre ? box.x + (box.width - width) / 2 : side.x < 0 ? box.x + box.width - width : box.x),
    y: Math.round(how.centre ? box.y + (box.height - height) / 2 : side.y < 0 ? box.y + box.height - height : box.y),
    width,
    height,
  };
};

/** Boxes with a handle of the box around them all carried this far: each keeps its share of it, within the limits. */
export const resizedAll = (boxes: readonly Box[], handle: Handle, dx: number, dy: number, how: { readonly keep: boolean; readonly centre: boolean }, limits: Limits): Box[] => {
  const all = boundsOf(boxes);
  if (all === null) return [];
  if (boxes.length === 1) return [resized(boxes[0]!, handle, dx, dy, how, limits)];
  const to = resized(all, handle, dx, dy, how, { min: 1, max: Number.MAX_SAFE_INTEGER });
  const range = (size: "width" | "height"): readonly [number, number] => {
    const sizes = boxes.map((b) => Math.max(1, b[size]));
    // One that is past a limit already does not hold the others.
    return [Math.min(1, limits.min / Math.min(...sizes)), Math.max(1, limits.max / Math.max(...sizes))];
  };
  const fit = (n: number, [low, high]: readonly [number, number]): number => Math.max(low, Math.min(high, n));
  const [across, down] = [range("width"), range("height")];
  let x = fit(all.width > 0 ? to.width / all.width : 1, across);
  let y = fit(all.height > 0 ? to.height / all.height : 1, down);
  if (how.keep) x = y = fit(/^[ns]$/.test(handle) ? y : x, [Math.max(across[0], down[0]), Math.min(across[1], down[1])]);
  const from = (at: number, size: number, next: number, back: boolean): number => (how.centre ? at + (size - next) / 2 : back ? at + size - next : at);
  const [left, top] = [from(all.x, all.width, all.width * x, handle.includes("w")), from(all.y, all.height, all.height * y, handle.includes("n"))];
  return boxes.map((b) => ({ x: Math.round(left + (b.x - all.x) * x), y: Math.round(top + (b.y - all.y) * y), width: Math.round(b.width * x), height: Math.round(b.height * y) }));
};

/** A line a carried box fell in with: upright (`x`) or level (`y`) at `at`, from one end to the other. */
export interface SnapLine {
  readonly axis: "x" | "y";
  readonly at: number;
  readonly from: number;
  readonly to: number;
}
const SIDES = { x: { size: "width", other: "y", far: "height" }, y: { size: "height", other: "x", far: "width" } } as const;
/** Those a box stands in a row with (`x`), or in a column (`y`), one after the other; none it is in. */
const rowOf = (box: Box, others: readonly Box[], axis: "x" | "y"): Box[] => {
  const { other, far } = SIDES[axis];
  return others.filter((o) => o[other] < box[other] + box[far] && box[other] < o[other] + o[far] && !holds(o, box)).sort((a, b) => a[axis] - b[axis]);
};
/** The free spaces beside `box` that are as wide as the one next to them, as lines along them. */
export const evenGaps = (box: Box, others: readonly Box[]): SnapLine[] =>
  (["x", "y"] as const).flatMap((axis) => {
    const { size, other, far } = SIDES[axis];
    const row = [...rowOf(box, others, axis), box].sort((a, b) => a[axis] - b[axis]);
    const at = row.indexOf(box);
    const gaps = row.slice(1).map((b, i) => b[axis] - row[i]![axis] - row[i]![size]);
    const same = (i: number, j: number): boolean => gaps[i] !== undefined && gaps[j] !== undefined && gaps[i]! > 0 && Math.abs(gaps[i]! - gaps[j]!) <= 1;
    const shown = new Set([[at - 2, at - 1], [at - 1, at], [at, at + 1]].flatMap(([i, j]) => (same(i!, j!) ? [i!, j!] : [])));
    return [...shown].map((i): SnapLine => {
      const [a, b] = [row[i]!, row[i + 1]!];
      const [low, high] = [Math.max(a[other], b[other]), Math.min(a[other] + a[far], b[other] + b[far])];
      return { axis: axis === "x" ? "y" : "x", at: (low + high) / 2, from: a[axis] + a[size], to: b[axis] };
    });
  });

/** `box` moved into line with the nearest edge or middle of the others, or a guide, or as far from the next as those are from each other, within `room`, each way by itself. */
export const snapped = (box: Box, others: readonly Box[], guides: readonly Pick<DesignGuide, "axis" | "at">[], room: number): { readonly x: number; readonly y: number; readonly lines: readonly SnapLine[]; readonly gaps: readonly SnapLine[] } => {
  const one = (axis: "x" | "y") => {
    const { size, other, far } = SIDES[axis];
    const own = box[axis];
    const edges = [own, own + box[size]];
    const middle = own + box[size] / 2;
    let best: { readonly by: number; readonly at: number } | null = null;
    const offer = (from: number, at: number): void => {
      const by = at - from;
      if (Math.abs(by) < (best === null ? room : Math.abs(best.by))) best = { by, at };
    };
    for (const o of others) {
      for (const edge of edges) for (const to of [o[axis], o[axis] + o[size]]) offer(edge, to);
      offer(middle, o[axis] + o[size] / 2);
    }
    // A guide takes either side, or the middle.
    for (const g of guides) if (g.axis === axis) for (const edge of [...edges, middle]) offer(edge, g.at);
    const row = rowOf(box, others, axis);
    row.slice(1).forEach((b, i) => {
      const a = row[i]!;
      const gap = b[axis] - a[axis] - a[size];
      if (gap <= 0) return;
      offer(own, b[axis] + b[size] + gap);
      offer(own, a[axis] - gap - box[size]);
      if (gap > box[size]) offer(own, a[axis] + a[size] + (gap - box[size]) / 2);
    });
    const found = best as { readonly by: number; readonly at: number } | null;
    if (found === null) return { to: Math.round(own), line: null };
    const met = others.filter((o) => [o[axis], o[axis] + o[size] / 2, o[axis] + o[size]].some((v) => Math.abs(v - found.at) < 0.5));
    const all = [box, ...met];
    return { to: Math.round(own + found.by), line: met.length === 0 ? null : { axis, at: found.at, from: Math.min(...all.map((b) => b[other])), to: Math.max(...all.map((b) => b[other] + b[far])) } };
  };
  const [x, y] = [one("x"), one("y")];
  return { x: x.to, y: y.to, lines: [x.line, y.line].filter((l) => l !== null), gaps: evenGaps({ ...box, x: x.to, y: y.to }, others) };
};

/** The free space between two boxes, as Option shows it: beside each other, or on each side of one inside the other. */
export const distances = (a: Box, b: Box): SnapLine[] => {
  const line = (axis: "x" | "y", at: number, from: number, to: number): SnapLine[] => (to - from < 0.5 ? [] : [{ axis, at, from, to }]);
  const [outer, inner] = holds(a, b) ? [a, b] : [b, a];
  const [midX, midY] = [inner.x + inner.width / 2, inner.y + inner.height / 2];
  if (holds(outer, inner)) {
    return [
      ...line("y", midY, outer.x, inner.x),
      ...line("y", midY, inner.x + inner.width, outer.x + outer.width),
      ...line("x", midX, outer.y, inner.y),
      ...line("x", midX, inner.y + inner.height, outer.y + outer.height),
    ];
  }
  const [left, right] = a.x <= b.x ? [a, b] : [b, a];
  const [above, below] = a.y <= b.y ? [a, b] : [b, a];
  return [...line("y", a.y + a.height / 2, left.x + left.width, right.x), ...line("x", a.x + a.width / 2, above.y + above.height, below.y)];
};

/** A `translate` with this much more, in pixels. */
export const translated = (value: string, dx: number, dy: number): string => {
  const parts = value === "" || value === "none" ? [] : (value.match(/(?:[^\s(]|\([^)]*\))+/g) ?? []);
  const plus = (was: string | undefined, by: number): string => {
    if (was === undefined || was === "0") return `${Math.round(by)}px`;
    const px = /^(-?[\d.]+)px$/.exec(was);
    return px !== null ? `${Math.round(Number(px[1]) + by)}px` : by === 0 ? was : `calc(${was} + ${Math.round(by)}px)`;
  };
  const [x, y] = [plus(parts[0], dx), plus(parts[1], dy)];
  return x === "0px" && y === "0px" ? "none" : `${x} ${y}`;
};
