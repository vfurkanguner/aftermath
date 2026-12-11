/*
 * The Aftermath mark's glyph (apps/desktop/build/icon.svg without the tile): one source for the
 * React mark (`aftermath-mark.tsx`) and the desktop launch screen, which is written into the first
 * HTML at build time (`launch/launch-markup.ts`, from vite.config.ts) and so cannot render React.
 * Plain data, no imports: the Vite config loads this file as is.
 */

export const MARK_VIEWBOX = "256 380 512 350";
/** The ring's length (half a circle of radius 160): the dash that draws it. */
export const MARK_RING = 503;
/** `am-mark-animated`: the mark at work (keyframes `am-mark-*` in styles.css). */
export const MARK_CLASS = "am-mark";
export const MARK_ANIMATED_CLASS = "am-mark-animated";

export interface MarkPart {
  /** `am-mark-*` classes: the keyframes in styles.css key on them. */
  readonly className?: string;
  readonly d: string;
  readonly strokeWidth?: number;
  readonly strokeOpacity?: number;
  readonly dash?: number;
  /** The sun: a filled shape, no stroke. */
  readonly filled?: boolean;
}

export const MARK_PARTS: readonly MarkPart[] = [
  { className: "am-mark-ring", d: "M352 560 A160 160 0 0 1 672 560", strokeWidth: 40, dash: MARK_RING },
  { d: "M276 560 H748", strokeWidth: 40 },
  { className: "am-mark-ref am-mark-ref-1", d: "M372 640 H652", strokeWidth: 32, strokeOpacity: 0.6 },
  { className: "am-mark-ref am-mark-ref-2", d: "M444 708 H580", strokeWidth: 28, strokeOpacity: 0.3 },
  { className: "am-mark-sun", d: "M440 560 A72 72 0 0 1 584 560 Z", filled: true },
];

const attr = (name: string, value: string | number | undefined): string =>
  value === undefined ? "" : ` ${name}="${value}"`;

/** The glyph as static SVG markup in `currentColor` (the launch screen's first paint). */
export const markSvgMarkup = (opts: { className: string; width: number }): string => {
  const [, , w = 512, h = 350] = MARK_VIEWBOX.split(" ").map(Number);
  const height = Math.round((opts.width * h) / w);
  const parts = MARK_PARTS.map(
    (p) =>
      `<path${attr("class", p.className)} d="${p.d}"${
        p.filled === true
          ? ` fill="currentColor" stroke="none"`
          : `${attr("stroke-width", p.strokeWidth)}${attr("stroke-opacity", p.strokeOpacity)}${attr("stroke-dasharray", p.dash)}`
      }/>`,
  ).join("");
  return (
    `<svg aria-hidden="true" class="${opts.className}" viewBox="${MARK_VIEWBOX}" width="${opts.width}" height="${height}"` +
    ` fill="none" stroke="currentColor" stroke-linecap="round">${parts}</svg>`
  );
};
