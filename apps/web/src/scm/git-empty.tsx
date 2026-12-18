import type * as React from "react";
import { cn } from "@/lib/utils";

/*
 * UI v3 Git page, "Nothing to commit" (VSlackGitEmpty): a soft ring, two faint cards fanned behind
 * a third, and Phosphor's GitCommit in duotone on it, all in the theme's own tones (no hue). It
 * stands in for the UI 8 `noChanges` drawing on this page, so it carries the same
 * `data-slot`/`data-illustration` marks. Decorative: the title beside it says it.
 */

const faint = (pct: number) => `color-mix(in srgb, var(--text) ${pct}%, transparent)`;

/** Phosphor's GitCommit (256 grid), duotone: the disc at 18 %, the outline in the text colour. */
const COMMIT_DISC = "M176,128a48,48,0,1,1-48-48A48,48,0,0,1,176,128Z";
const COMMIT_LINE =
  "M248,120H183.42a56,56,0,0,0-110.84,0H8a8,8,0,0,0,0,16H72.58a56,56,0,0,0,110.84,0H248a8,8,0,0,0,0-16ZM128,168a40,40,0,1,1,40-40A40,40,0,0,1,128,168Z";

export function GitEmptyArt({ className, ...props }: Omit<React.ComponentProps<"svg">, "children">) {
  return (
    <svg
      data-slot="illustration"
      data-illustration="noChanges"
      viewBox="0 0 200 140"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
      focusable="false"
      className={cn("h-35 w-50 shrink-0", className)}
      {...props}
    >
      <circle cx="100" cy="70" r="64" fill={faint(3)} />
      <circle cx="100" cy="70" r="46" fill={faint(4)} />
      <rect x="62" y="40" width="60" height="60" rx="16" transform="rotate(-10 92 70)" fill="var(--surface)" stroke={faint(10)} strokeWidth="1" />
      <rect x="78" y="40" width="60" height="60" rx="16" transform="rotate(8 108 70)" fill="var(--surface)" stroke={faint(10)} strokeWidth="1" />
      <rect x="68" y="36" width="64" height="64" rx="18" fill="var(--surface-2)" stroke={faint(16)} strokeWidth="1" />
      <svg x="82" y="50" width="36" height="36" viewBox="0 0 256 256">
        <path d={COMMIT_DISC} fill="var(--text)" opacity="0.18" />
        <path d={COMMIT_LINE} fill="var(--text)" />
      </svg>
      <circle cx="150" cy="34" r="2.5" fill={faint(25)} />
      <circle cx="46" cy="96" r="2" fill={faint(20)} />
      <circle cx="160" cy="104" r="1.5" fill={faint(20)} />
    </svg>
  );
}
