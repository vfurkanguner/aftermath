/*
 * Motion tokens (spec 11.6.7). The CSS side lives in `styles.css` (`--motion-fast`, `--motion-base`,
 * `--motion-slow`, `--motion-easing`, `--motion-enter-offset`): a stylesheet cannot import this
 * file, and an inline style on the root would beat the reduced-motion block that zeroes the
 * durations. Keep the two in step; `motion-tokens` (E2E) compares the computed values.
 */

/** Hover, menus, tooltips and other small surfaces. */
export const MOTION_FAST_MS = 120;
/** Dialogs, drawers, collapsibles, a live turn's enter. */
export const MOTION_BASE_MS = 180;
/** The largest transition in the app. */
export const MOTION_SLOW_MS = 240;
/** A board card crossing to another column: it goes further than anything else, and the eye follows it. */
export const MOTION_TRAVEL_MS = 420;
/** The one standard easing. */
export const MOTION_EASING = "cubic-bezier(0.2, 0, 0, 1)";
/** The same easing as `motion`'s cubic-bezier tuple. */
export const MOTION_EASING_BEZIER = [0.2, 0, 0, 1] as const;
/** How long a revealed turn stays flashed. */
export const REVEAL_FLASH_MS = 1_200;
/** How far a live turn travels while it fades in. */
export const ENTER_OFFSET_PX = 4;
