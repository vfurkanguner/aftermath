/*
 * Where toasts stack: the sidebar's column, 8 px in from its left edge, above its footer, so no
 * board card is ever under one (audit m08). The width comes from the one `--sidebar-width`
 * variable (styles.css) the sidebar uses too; `--toast-reserve` is the static bottom padding the
 * sidebar's thread list takes while a toast shows (TOASTS_SHOWN_MAX two-line toasts and "+n"),
 * so the last rows can be scrolled clear of them.
 *
 * The stack is capped in height and scrolls (final review I1: a toast whose undo window is open
 * never collapses into "+n", so more than TOASTS_SHOWN_MAX may show at once). Kept apart from the
 * lazy toast host so the fallback host in toast-mount.tsx shares it.
 */
export const TOAST_COLUMN_CLASS =
  "fixed bottom-16 left-2 z-50 flex max-h-[calc(100vh-6rem)] w-[calc(var(--sidebar-width)-1rem)] flex-col items-stretch gap-2 overflow-y-auto overscroll-contain";
export const TOAST_RESERVE_CLASS = "pb-(--toast-reserve)";
