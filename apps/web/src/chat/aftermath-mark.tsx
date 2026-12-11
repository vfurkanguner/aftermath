import { cn } from "@/lib/utils";
import { MARK_ANIMATED_CLASS, MARK_CLASS, MARK_PARTS, MARK_VIEWBOX } from "./aftermath-mark-glyph";

/*
 * The app icon's glyph (apps/desktop/build/icon.svg: a sun clearing the horizon, its reflection
 * fading below) without the tile, in the text colour. `animated` is the agent at work: the sun's
 * ring draws itself and lets go, the sun rises a little, and the reflection's lines catch the
 * light in turn. Keyframes are in styles.css (`am-mark-*`); reduced motion keeps it still. The
 * glyph's paths are shared with the desktop launch screen (`aftermath-mark-glyph.ts`).
 */

export function AftermathMark({ animated = false, className }: { animated?: boolean; className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox={MARK_VIEWBOX}
      className={cn(MARK_CLASS, "shrink-0", animated && MARK_ANIMATED_CLASS, className)}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
    >
      {MARK_PARTS.map((p) =>
        p.filled === true ? (
          <path key={p.d} className={p.className} d={p.d} fill="currentColor" stroke="none" />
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
