import { cn } from "@/lib/utils";

/*
 * The app icon's glyph (apps/desktop/build/icon.svg: a sun clearing the horizon, its reflection
 * fading below) without the tile, in the text colour. `animated` is the agent at work: the sun's
 * ring draws itself and lets go, the sun rises a little, and the reflection's lines catch the
 * light in turn. Keyframes are in styles.css (`am-mark-*`); reduced motion keeps it still.
 */

/** The ring's length (half a circle of radius 160): the dash that draws it. */
const RING = 503;

export function AftermathMark({ animated = false, className }: { animated?: boolean; className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="256 380 512 350"
      className={cn("am-mark shrink-0", animated && "am-mark-animated", className)}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
    >
      <path className="am-mark-ring" d="M352 560 A160 160 0 0 1 672 560" strokeWidth="40" strokeDasharray={RING} />
      <path d="M276 560 H748" strokeWidth="40" />
      <path className="am-mark-ref am-mark-ref-1" d="M372 640 H652" strokeWidth="32" strokeOpacity="0.6" />
      <path className="am-mark-ref am-mark-ref-2" d="M444 708 H580" strokeWidth="28" strokeOpacity="0.3" />
      <path className="am-mark-sun" d="M440 560 A72 72 0 0 1 584 560 Z" fill="currentColor" stroke="none" />
    </svg>
  );
}
