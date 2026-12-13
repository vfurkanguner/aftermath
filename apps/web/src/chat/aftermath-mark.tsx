import { useId } from "react";
import { cn } from "@/lib/utils";
import { MARK_ANIMATED_CLASS, MARK_CLASS, MARK_PARTS, MARK_VIEWBOX } from "./aftermath-mark-glyph";

/*
 * The app icon's glyph (apps/desktop/build/icon.svg: a sun clearing the horizon, its reflection
 * fading below) without the tile, in the text colour. `animated` is the agent at work: the sun's
 * ring draws itself and lets go, the sun rises a little, and the reflection's lines catch the
 * light in turn. Keyframes are in styles.css (`am-mark-*`); reduced motion keeps it still. The
 * glyph's paths are shared with the desktop launch screen (`aftermath-mark-glyph.ts`).
 *
 * `gradient` paints it top to bottom from the text colour into the theme's signal (Home's tile).
 */

/** The glyph's box in its own units (MARK_VIEWBOX "256 380 512 350"): the gradient's span. */
const GRADIENT_TOP = 380;
const GRADIENT_BOTTOM = 730;

export function AftermathMark({
  animated = false,
  gradient = false,
  className,
}: {
  animated?: boolean;
  gradient?: boolean;
  className?: string;
}) {
  // React's ids carry punctuation (":r1:", "«r1»") that a bare `url(#…)` reference cannot hold.
  const gradientId = `am-mark-${useId().replace(/[^\w-]/g, "")}`;
  const paint = gradient ? `url(#${gradientId})` : "currentColor";
  return (
    <svg
      aria-hidden
      viewBox={MARK_VIEWBOX}
      className={cn(MARK_CLASS, "shrink-0", animated && MARK_ANIMATED_CLASS, className)}
      fill="none"
      stroke={paint}
      strokeLinecap="round"
    >
      {gradient ? (
        <defs>
          <linearGradient id={gradientId} x1="0" y1={GRADIENT_TOP} x2="0" y2={GRADIENT_BOTTOM} gradientUnits="userSpaceOnUse">
            <stop offset="0" style={{ stopColor: "var(--text)" }} />
            <stop offset="1" style={{ stopColor: "var(--signal)" }} />
          </linearGradient>
        </defs>
      ) : null}
      {MARK_PARTS.map((p) =>
        p.filled === true ? (
          <path key={p.d} className={p.className} d={p.d} fill={paint} stroke="none" />
        ) : (
          <path
            key={p.d}
            className={p.className}
            d={p.d}
            strokeWidth={p.strokeWidth}
            strokeOpacity={p.strokeOpacity}
            strokeDasharray={p.dash}
          />
        ),
      )}
    </svg>
  );
}
