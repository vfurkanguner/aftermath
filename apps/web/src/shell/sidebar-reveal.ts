import { getSideLayout, toggleLeft } from "@/side/side-layout-store";

/*
 * UI 6: a dock tab's "Reveal in sidebar": the sidebar opens if it was hidden, opens the entry's
 * project accordion under Projects (a card chat's parent opens too), scrolls it into view and
 * focuses it.
 */

export type SidebarRevealTarget =
  | { readonly kind: "thread"; readonly projectId: string; readonly threadId: string; readonly parentThreadId?: string }
  | { readonly kind: "board"; readonly projectId: string }
  | { readonly kind: "project"; readonly projectId: string };

/** Sent on `window`; the mounted sidebar opens the entry's project accordion and its parent. */
export const SIDEBAR_REVEAL_EVENT = "am:sidebar-reveal";
/** Set on the revealed entry for a moment, so the eye finds it (and a test can see it). */
export const REVEALED_ATTR = "data-revealed";

const REVEAL_MAX_FRAMES = 20;
const REVEALED_MS = 1500;

const selectorOf = (t: SidebarRevealTarget): string => {
  switch (t.kind) {
    case "thread":
      return `[data-testid="thread-row"][data-thread-id="${CSS.escape(t.threadId)}"]`;
    case "board":
      // The one Board card, once it names the revealed board (the sidebar switches it on the event).
      return `[data-testid="sidebar-board"][data-project-id="${CSS.escape(t.projectId)}"]`;
    case "project":
      // A project is its accordion row under the panel's Projects (the rail has no project tiles).
      return `[data-testid="sidebar-project"][data-project-id="${CSS.escape(t.projectId)}"] [data-testid="sidebar-project-toggle"]`;
  }
};

export const revealInSidebar = (target: SidebarRevealTarget): void => {
  if (!getSideLayout().leftOpen) toggleLeft();
  window.dispatchEvent(new CustomEvent<SidebarRevealTarget>(SIDEBAR_REVEAL_EVENT, { detail: target }));
  // The sidebar is inert until it has rendered open, and an unfolded list lays out a frame later.
  let frames = 0;
  const attempt = (): void => {
    const el = document.querySelector<HTMLElement>(selectorOf(target));
    // Not while inert, nor in the sidebar's other tab (`hidden` until the tab switch renders).
    if (el !== null && el.closest("[inert],[hidden]") === null) {
      el.scrollIntoView({ block: "nearest" });
      // The Board card is a plain container: its main part (the button that opens the board) takes focus.
      const focusable = target.kind === "board" ? (el.querySelector<HTMLElement>('[data-testid="sidebar-board-open"]') ?? el) : el;
      focusable.focus({ preventScroll: true });
      el.setAttribute(REVEALED_ATTR, "true");
      setTimeout(() => el.removeAttribute(REVEALED_ATTR), REVEALED_MS);
      return;
    }
    frames += 1;
    if (frames < REVEAL_MAX_FRAMES) requestAnimationFrame(attempt);
  };
  requestAnimationFrame(attempt);
};
