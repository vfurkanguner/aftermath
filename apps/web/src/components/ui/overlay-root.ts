/*
 * The element menus and select lists portal into. It sits inside `<main>` (app.tsx), so a popup is
 * never "content outside every landmark" (axe `region`). Absent (a test harness, a first paint):
 * Radix falls back to `document.body`.
 */
export const OVERLAY_ROOT_ID = "overlay-root";

/**
 * While a modal dialog hides the app (`aria-hidden` on an ancestor of the root, set by the
 * dialog) this is `undefined` (Radix then portals to `document.body`, after the dialog's own
 * portal), so a menu or select opened from a dialog paints above it and is not aria-hidden with
 * the rest of `<main>`. The dialog's content is no container: its `translate` makes it the
 * containing block of a fixed popper.
 *
 * The test is the root's own hidden state, not "some element says role=dialog, data-state=open":
 * that selector also matched a dialog that no longer hides the app (one still closing after the
 * audit's Escape, right before the New-chat menu opened), which sent the menu to `document.body`,
 * outside every landmark (audit pass 2: axe region, 2 of 4 runs).
 */
export const overlayRoot = (): HTMLElement | undefined => {
  if (typeof document === "undefined") return undefined;
  const root = document.getElementById(OVERLAY_ROOT_ID);
  if (root === null) return undefined;
  if (root.closest('[aria-hidden="true"]') !== null) return undefined;
  return root;
};
