/*
 * The weights the app draws (`Icon`'s `weight`): regular by default, fill for a selected/active
 * state, duotone for empty-state illustrations. Each Phosphor glyph module carries all six
 * weights; the build strips every weight a glyph never draws (`vite.config.ts`,
 * `stripPhosphorWeightsForGlyph`), keeping `regular` on every glyph and `fill`/`duotone` only on
 * the specific glyphs listed below (guarded by `icon-weights.test.ts`).
 */
export const ICON_WEIGHTS = ["regular", "fill", "duotone"] as const;

export type IconWeightName = (typeof ICON_WEIGHTS)[number];

/** Phosphor glyph def names that ever render with `weight="fill"`. */
export const FILL_GLYPHS: ReadonlySet<string> = new Set([
  "AppleLogo",
  "BookmarkSimple",
  "Bug",
  "CheckCircle",
  "Circle",
  "Copy",
  "Folder",
  "Kanban",
  "Moon",
  "Play",
  "PushPin",
  "Stop",
  "Tag",
  "Target",
  "Warning",
  "XCircle",
]);

/** Phosphor glyph def names that ever render with `weight="duotone"`. */
export const DUOTONE_GLYPHS: ReadonlySet<string> = new Set([
  "BookOpenText",
  "Browsers",
  "Key",
  "Palette",
  "Plugs",
  "BookmarkSimple",
  "CalendarDots",
  "ChartBar",
  "Chat",
  "CheckCircle",
  "CircleDashed",
  "ClipboardText",
  "ClockCounterClockwise",
  "Code",
  "DeviceMobile",
  "EnvelopeSimple",
  "Eye",
  "File",
  "FileLock",
  "Flask",
  "FolderDashed",
  "Funnel",
  "Gauge",
  "GitBranch",
  "GitPullRequest",
  "Kanban",
  "Laptop",
  "MoonStars",
  "Lightning",
  "ListChecks",
  "NotePencil",
  "Plug",
  "Pulse",
  "PuzzlePiece",
  "TerminalWindow",
  "Tray",
  "Warning",
]);

/** Exact weights kept in the build for a given Phosphor glyph def name (`dist/defs/<Name>.es.js`). */
export const weightsForGlyph = (glyphName: string): readonly IconWeightName[] => {
  const keep: IconWeightName[] = ["regular"];
  if (FILL_GLYPHS.has(glyphName)) keep.push("fill");
  if (DUOTONE_GLYPHS.has(glyphName)) keep.push("duotone");
  return keep;
};

/** A Phosphor glyph's weights module (`dist/defs/<Name>.es.js`), capturing `<Name>`. */
export const PHOSPHOR_DEFS = /[\\/]@phosphor-icons[\\/]react[\\/]dist[\\/]defs[\\/](\w+)\.es\.js$/;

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

/** Per-glyph build transform: keeps only the weights this specific Phosphor glyph draws. */
export const stripPhosphorWeightsForGlyph = (code: string, glyphName: string): string | null =>
  stripPhosphorWeights(code, weightsForGlyph(glyphName));
