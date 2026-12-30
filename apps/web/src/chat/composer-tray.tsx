import type { CSSProperties, ReactNode } from "react";
import { cn } from "@/lib/utils";

/** The width of the composer, and of what stands over it. */
export const COMPOSER_COLUMN = "w-full max-w-190 px-6 @max-[480px]/panel:px-3";

/*
 * The frame around the composer while something goes on beside the typing (Dictation-*.dc.html,
 * Background-*.dc.html): one 7 px rim with a header row on top and the composer inside. Dictation,
 * a refused microphone and background work all wear it; at rest it is not there at all.
 */

export type TrayTone = "dictation" | "sending" | "blocked" | "jobs";

/**
 * `children` keep their place in the tree whatever the tone, so the input under a tray that comes
 * or goes is never remounted (its focus, caret and undo stay).
 */
export function ComposerTray({
  tone,
  left = 1,
  header,
  children,
}: {
  tone: TrayTone | null;
  /** `sending`: how much of the countdown is left, 0…1 (the rim empties with it). */
  left?: number;
  header: ReactNode;
  children: ReactNode;
}) {
  const aura = tone === "dictation" || tone === "sending";
  return (
    <div
      className={cn(tone !== null && "am-tray")}
      data-tray={tone ?? undefined}
      style={tone === "sending" ? ({ "--tray-left": `${Math.round(Math.max(0, Math.min(1, left)) * 360)}deg` } as CSSProperties) : undefined}
    >
      {aura ? (
        <span aria-hidden="true" className="am-tray-aura">
          <i />
          <i />
          <i />
        </span>
      ) : null}
      {header}
      <div className="relative">{children}</div>
    </div>
  );
}

/** Four dots that mean "something runs" (Background-*.dc.html). */
export function RunningDots() {
  return (
    <span aria-hidden="true" className="am-running-dots">
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}
