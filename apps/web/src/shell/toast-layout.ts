/*
 * Where toasts stack. With the sidebar open: the sidebar's column, 8 px in from its left edge,
 * above its footer, so no board card is ever under one (audit m08). The width comes from the one
 * `--sidebar-width` variable (styles.css) the sidebar uses too; `--toast-reserve` is the static
 * bottom padding the sidebar's thread list takes while a toast shows (TOASTS_SHOWN_MAX two-line
 * toasts and "+n"), so the last rows can be scrolled clear of them.
 *
 * With the sidebar closed (final review B-M3) that column is not on screen, and toasts there would
 * cover the main pane's left edge, the composer's included: they stack at the main pane's top
 * right instead, under the title strip, clear of the composer.
 *
 * Either way the stack is capped in height and scrolls (final review I1: a toast whose undo window
 * is open never collapses into "+n", so more than TOASTS_SHOWN_MAX may show at once). Kept apart
 * from the lazy toast host so the fallback host in toast-mount.tsx shares it.
 */
const TOAST_STACK = "fixed z-50 flex flex-col items-stretch gap-2 overflow-y-auto overscroll-contain";
// The sidebar card sits 8 px in from the window and above the status bar's row (app.tsx); its footer
// (the places' row over the account row) is 100 px tall, and the stack starts just above it.
const TOAST_IN_SIDEBAR =
  "bottom-[calc(var(--spacing)*26+var(--status-bar-height))] left-[calc(var(--shell-card-gap)+var(--spacing)*2)] max-h-[calc(100vh-8.5rem-var(--status-bar-height))] w-[calc(var(--sidebar-width)-1rem)]";
const TOAST_IN_MAIN = "top-10 right-3 max-h-[calc(100vh-4rem)] w-[min(20rem,calc(100vw-1.5rem))]";

/** The toast stack's place: the sidebar's column while it is open, else the main pane's top right. */
export const toastColumnClass = (sidebarOpen: boolean): string =>
  `${TOAST_STACK} ${sidebarOpen ? TOAST_IN_SIDEBAR : TOAST_IN_MAIN}`;
export const TOAST_RESERVE_CLASS = "pb-(--toast-reserve)";
