/*
 * The element menus and select lists portal into. It sits inside `<main>` (app.tsx), so a popup is
 * never "content outside every landmark" (axe `region`). Absent (a test harness, a first paint):
 * Radix falls back to `document.body`.
 */
export const OVERLAY_ROOT_ID = "overlay-root";

/**
 * Inside an open modal dialog this is `undefined` (Radix then portals to `document.body`, after
 * the dialog's own portal), so a menu or select opened from a dialog paints above it and is not
 * aria-hidden with the rest of `<main>`. The dialog's content is no container: its
 * `translate` makes it the containing block of a fixed popper.
 */
export const overlayRoot = (): HTMLElement | undefined => {
  if (typeof document === "undefined") return undefined;
  if (document.querySelector('[role="dialog"][data-state="open"]') !== null) return undefined;
  return document.getElementById(OVERLAY_ROOT_ID) ?? undefined;
};
