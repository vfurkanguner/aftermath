/*
 * The element menus and select lists portal into. It sits inside `<main>` (app.tsx), so a popup is
 * never "content outside every landmark" (axe `region`). Absent (a test harness, a first paint):
 * Radix falls back to `document.body`.
 */
export const OVERLAY_ROOT_ID = "overlay-root";

export const overlayRoot = (): HTMLElement | undefined =>
  typeof document === "undefined" ? undefined : (document.getElementById(OVERLAY_ROOT_ID) ?? undefined);
