import type { Page } from "@playwright/test";

/**
 * The window frame as the browser lays it out (README "The window layout"): the sidebar card
 * (rail and panel in one) and the content card on the shell chrome, and the status bar's row
 * under both. Distances are in CSS px, rounded.
 */
export type WindowFrame = {
  /** The frame's fill and the chrome token, as the browser computes them. */
  frameBg: string;
  chrome: string;
  sidebar: {
    radius: string;
    bg: string;
    sidebarToken: string;
    ring: boolean;
    left: number;
    top: number;
    /** From the card's foot to the status bar's row. */
    bottomGap: number;
    /** The rail and the panel paint no fill of their own, and the panel has no box. */
    railBg: string;
    panelBg: string;
    panelRadius: string;
    panelShadow: string;
  };
  /** The first dock group's content card; null on an empty dock. */
  content: {
    radius: string;
    shadow: boolean;
    /** From the sidebar card's right edge. */
    gapFromSidebar: number;
    /** From the window's right edge (the side panel closed). */
    right: number;
    /** The side panel is open beside the dock (then `right` includes its width). */
    sidePanelOpen: boolean;
    bottomGap: number;
  } | null;
  statusRow: { height: number; bottom: number };
};

export const measureWindowFrame = (page: Page): Promise<WindowFrame> =>
  page.evaluate(() => {
    const probe = (value: string) => {
      const el = document.createElement("span");
      el.style.backgroundColor = value;
      document.body.append(el);
      const out = getComputedStyle(el).backgroundColor;
      el.remove();
      return out;
    };
    const q = (sel: string) => document.querySelector<HTMLElement>(sel)!;
    const frame = q('[data-testid="window-frame"]');
    const card = q('[data-testid="sidebar-card"]');
    const rail = q('[data-testid="rail"]');
    const panel = q('[data-testid="sidebar-panel"]');
    // The status bar (shell/status-bar.tsx): full width under both cards.
    const slot = q('[data-testid="status-bar"]');
    const cardBox = card.getBoundingClientRect();
    const slotBox = slot.getBoundingClientRect();
    const cs = getComputedStyle(card);
    const contentEl = document.querySelector<HTMLElement>(".dv-groupview > .dv-content-container");
    const content =
      contentEl === null
        ? null
        : (() => {
            const box = contentEl.getBoundingClientRect();
            const st = getComputedStyle(contentEl);
            return {
              radius: st.borderTopLeftRadius,
              shadow: st.boxShadow !== "none",
              gapFromSidebar: Math.round(box.left - cardBox.right),
              right: Math.round(window.innerWidth - box.right),
              sidePanelOpen: document.querySelector('[data-testid="side-panel"]')?.getAttribute("data-open") === "true",
              bottomGap: Math.round(slotBox.top - box.bottom),
            };
          })();
    return {
      frameBg: getComputedStyle(frame).backgroundColor,
      chrome: probe("var(--shell-chrome)"),
      sidebar: {
        radius: cs.borderTopLeftRadius,
        bg: cs.backgroundColor,
        sidebarToken: probe("var(--sidebar)"),
        ring: cs.boxShadow.includes("0px 0px 0px 1px"),
        left: Math.round(cardBox.left),
        top: Math.round(cardBox.top),
        bottomGap: Math.round(slotBox.top - cardBox.bottom),
        railBg: getComputedStyle(rail).backgroundColor,
        panelBg: getComputedStyle(panel).backgroundColor,
        panelRadius: getComputedStyle(panel).borderTopLeftRadius,
        panelShadow: getComputedStyle(panel).boxShadow,
      },
      content,
      statusRow: { height: Math.round(slotBox.height), bottom: Math.round(window.innerHeight - slotBox.bottom) },
    };
  });

/** What every theme and size must measure (HomeV2/Board.dc.html with `merged`). */
export const FRAME_GAP = 8;
export const FRAME_RADIUS = "22px";
export const STATUS_ROW_HEIGHT = 30;
