import { createContext, createElement, useContext, useState, type ReactNode } from "react";

/*
 * The element menus and select lists portal into. It sits inside `<main>` (app.tsx), so a popup is
 * never "content outside every landmark" (axe `region`). Absent (a test harness, a first paint):
 * Radix falls back to `document.body`.
 */
export const OVERLAY_ROOT_ID = "overlay-root";

const OverlayRootContext = createContext<HTMLElement | null>(null);
const OverlayRootSetter = createContext<(el: HTMLDivElement | null) => void>(() => undefined);
/** True inside a modal dialog's content (`DialogContent`). */
export const InModalDialogContext = createContext(false);

/**
 * Holds the overlay root element in state, handed down by context. A context change reaches every
 * consumer even through memoised or bailed-out parents, so a menu's portal container is never a
 * value computed at an older render. Audit pass 2: the New-chat menu's content element is created
 * by the sidebar's render, and the container it read from the document then (any open dialog
 * meant `document.body`) was stale when the menu opened later, so the menu landed in `<body>`,
 * outside every landmark. `children` keep their identity, so setting the element re-renders only
 * the consumers.
 */
export function OverlayRootProvider({ children }: { children: ReactNode }) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  return createElement(
    OverlayRootSetter.Provider,
    { value: setRoot },
    createElement(OverlayRootContext.Provider, { value: root }, children),
  );
}

/** The overlay root itself, placed inside `<main>`. */
export function OverlayRootSlot() {
  const setRoot = useContext(OverlayRootSetter);
  return createElement("div", { id: OVERLAY_ROOT_ID, ref: setRoot });
}

/**
 * The portal container for a menu or select list. Inside a modal dialog it is `undefined` (Radix
 * then portals to `document.body`, after the dialog's own portal), so a menu or select opened from
 * a dialog paints above it and is not aria-hidden with the rest of `<main>`; the dialog's content
 * is no container (its `translate` makes it the containing block of a fixed popper). Decided by
 * where the menu sits in the tree, never by what else happens to be open when it renders.
 */
export function useOverlayRoot(): HTMLElement | undefined {
  const root = useContext(OverlayRootContext);
  const inDialog = useContext(InModalDialogContext);
  return inDialog || root === null ? undefined : root;
}
