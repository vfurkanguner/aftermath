import { getSideLayout, toggleLeft } from "@/side/side-layout-store";

/*
 * UI 6: a dock tab's "Reveal in sidebar": the sidebar opens if it was hidden, unfolds what hides
 * the entry (the project, a card chat's parent), scrolls it into view and focuses it.
 */

export type SidebarRevealTarget =
  | { readonly kind: "thread"; readonly projectId: string; readonly threadId: string; readonly parentThreadId?: string }
  | { readonly kind: "board"; readonly projectId: string }
  | { readonly kind: "project"; readonly projectId: string }
  | { readonly kind: "usage" };

/** Sent on `window`; the mounted sidebar unfolds the entry's project and parent. */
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
      return `[data-testid="project-board"][data-project-id="${CSS.escape(t.projectId)}"]`;
    case "project":
      return `[data-testid="project-row"][data-project-id="${CSS.escape(t.projectId)}"]`;
    case "usage":
      return '[data-testid="open-usage"]';
  }
};

export const revealInSidebar = (target: SidebarRevealTarget): void => {
  if (!getSideLayout().leftOpen) toggleLeft();
  window.dispatchEvent(new CustomEvent<SidebarRevealTarget>(SIDEBAR_REVEAL_EVENT, { detail: target }));
  // The sidebar is inert until it has rendered open, and an unfolded list lays out a frame later.
  let frames = 0;
  const attempt = (): void => {
    const el = document.querySelector<HTMLElement>(selectorOf(target));
    if (el !== null && el.closest("[inert]") === null) {
      el.scrollIntoView({ block: "nearest" });
      el.focus({ preventScroll: true });
      el.setAttribute(REVEALED_ATTR, "true");
      setTimeout(() => el.removeAttribute(REVEALED_ATTR), REVEALED_MS);
      return;
    }
    frames += 1;
    if (frames < REVEAL_MAX_FRAMES) requestAnimationFrame(attempt);
  };
  requestAnimationFrame(attempt);
};
