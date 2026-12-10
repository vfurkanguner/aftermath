/*
 * The weights the app draws (`Icon`'s `weight`): regular by default, fill for a selected/active
 * state, duotone for empty-state illustrations. Each Phosphor glyph module carries all six
 * weights; the build drops the other three (`vite.config.ts`, `stripPhosphorWeights`), which
 * takes about half the icon bytes out of the bundle.
 */
export const ICON_WEIGHTS = ["regular", "fill", "duotone"] as const;

export type IconWeightName = (typeof ICON_WEIGHTS)[number];

/** A Phosphor glyph's weights module (`dist/defs/<Name>.es.js`). */
export const PHOSPHOR_DEFS = /[\\/]@phosphor-icons[\\/]react[\\/]dist[\\/]defs[\\/]\w+\.es\.js$/;

/**
 * Drops the weights the app never draws from a glyph's `new Map([["bold", …], …])`. The entries
 * are found by their `[\n    "<weight>",` head at the Map's indent. Returns null when the module
 * does not have that shape (then it is left alone) or would lose `regular`.
 */
export const stripPhosphorWeights = (code: string, keep: readonly string[] = ICON_WEIGHTS): string | null => {
  const head = /\n {2}\[\n {4}"(\w+)",/g;
  const starts = [...code.matchAll(head)].map((m) => ({ at: m.index ?? 0, weight: m[1]! }));
  if (starts.length === 0) return null;
  const close = code.lastIndexOf("\n]);");
  if (close < 0) return null;
  let out = code.slice(0, starts[0]!.at);
  const kept: string[] = [];
  starts.forEach((s, i) => {
    const end = i + 1 < starts.length ? starts[i + 1]!.at : close;
    if (!keep.includes(s.weight)) return;
    // Each entry but the last ends with `,`: normalise so the kept ones join cleanly.
    kept.push(code.slice(s.at, end).replace(/,\s*$/, ""));
  });
  if (!kept.some((e) => e.includes('"regular"'))) return null;
  out += kept.join(",") + code.slice(close);
  return out;
};
