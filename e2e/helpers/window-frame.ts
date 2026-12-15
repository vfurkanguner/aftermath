import { expect, type ElectronApplication, type Page } from "@playwright/test";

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

/*
 * The sidebar card's top row (owner 2026-12-15, apps/desktop/src/traffic-lights.ts): the macOS
 * traffic lights inside the card's top-left corner, the same inset from its top and left edges,
 * centred in the row; the sidebar toggle at the row's right end. With the sidebar hidden the
 * lights stay at the window's top-left and the toggle stands just right of them, both above the
 * dock's tabs.
 */

/** The dots' inset from the card's top and left edges (`--traffic-lights-inset`). */
export const LIGHTS_INSET = 18;
/** The sidebar card's top row (`--sidebar-top-row`). */
export const TOP_ROW_HEIGHT = 48;
/** The three 12 px dots and their two 8 px gaps, as AppKit draws them. */
const DOTS = { width: 52, height: 12 } as const;
/** AppKit's window button frame, the dot centred in it (`trafficLightPosition` places its top-left). */
const BUTTON_FRAME = { width: 14, height: 16 } as const;

type Box = { left: number; top: number; right: number; bottom: number };

export type TopRow = {
  /** The window's `getWindowButtonPosition()`: null at AppKit's own default place. */
  lightsPosition: { x: number; y: number } | null;
  /** The dots' area in the page's CSS px (null when the position is the default). */
  lights: Box | null;
  card: Box;
  toggle: Box;
  /** The dock's first tab strip (null on an empty dock). */
  tabs: Box | null;
};

export const measureTopRow = async (app: ElectronApplication, page: Page): Promise<TopRow> => {
  const lightsPosition = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!;
    return win.getWindowButtonPosition();
  });
  const dom = await page.evaluate(() => {
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) };
    };
    const tabs = document.querySelector(".dv-tabs-and-actions-container");
    return {
      card: box(document.querySelector('[data-testid="sidebar-card"]')!),
      toggle: box(document.querySelector('[data-testid="toggle-sidebar"]')!),
      tabs: tabs === null ? null : box(tabs),
    };
  });
  const lights =
    lightsPosition === null
      ? null
      : (() => {
          const left = lightsPosition.x + (BUTTON_FRAME.width - DOTS.height) / 2;
          const top = lightsPosition.y + (BUTTON_FRAME.height - DOTS.height) / 2;
          return { left, top, right: left + DOTS.width, bottom: top + DOTS.height };
        })();
  return { lightsPosition, lights, ...dom };
};

const centreY = (b: Box): number => (b.top + b.bottom) / 2;

/** The top row as the owner asked for it, with the sidebar open or hidden. */
export const expectTopRow = (row: TopRow, sidebarOpen: boolean, at: string): void => {
  expect(row.lights, `${at}: the traffic lights are placed (not AppKit's default)`).not.toBeNull();
  const lights = row.lights!;
  // Inside the sidebar card's top-left corner, the same inset from its top and left edges.
  expect(
    { left: lights.left - row.card.left, top: lights.top - row.card.top },
    `${at}: the lights' inset from the sidebar card`,
  ).toEqual({ left: LIGHTS_INSET, top: LIGHTS_INSET });
  // Centred in the card's top row.
  expect(centreY(lights) - row.card.top, `${at}: the lights centred in the top row`).toBe(TOP_ROW_HEIGHT / 2);
  // The toggle level with the lights.
  expect(Math.abs(centreY(row.toggle) - centreY(lights)), `${at}: the toggle level with the lights`).toBeLessThanOrEqual(1);
  if (sidebarOpen) {
    // Clear of the card's rounded top-left corner: the first dot lies inside the corner's arc.
    const radius = 22;
    const dot = { x: lights.left + DOTS.height / 2 - row.card.left, y: lights.top + DOTS.height / 2 - row.card.top };
    expect(Math.hypot(radius - dot.x, radius - dot.y) + DOTS.height / 2, `${at}: the red dot inside the rounded corner`).toBeLessThan(radius);
    // Wholly inside the card: the lights at its left end, the toggle at its right end.
    expect(lights.right, `${at}: the lights inside the card`).toBeLessThanOrEqual(row.card.right - LIGHTS_INSET);
    expect(lights.bottom, `${at}: the lights inside the top row`).toBeLessThanOrEqual(row.card.top + TOP_ROW_HEIGHT);
    expect(row.toggle.top, `${at}: the toggle inside the top row`).toBeGreaterThanOrEqual(row.card.top);
    expect(row.toggle.bottom, `${at}: the toggle inside the top row`).toBeLessThanOrEqual(row.card.top + TOP_ROW_HEIGHT);
    // Its 16 px icon the lights' inset from the card's right edge (the 24 px button pads it by 4).
    expect(row.card.right - row.toggle.right, `${at}: the toggle at the card's top-right`).toBe(LIGHTS_INSET - 4);
    expect(row.toggle.left, `${at}: the toggle right of the lights`).toBeGreaterThan(lights.right);
  } else {
    // Just right of the lights, in the content's top strip, both above the dock's tabs.
    expect(row.toggle.left - lights.right, `${at}: the toggle just right of the lights`).toBeGreaterThanOrEqual(4);
    expect(row.toggle.left - lights.right, `${at}: the toggle just right of the lights`).toBeLessThanOrEqual(16);
    expect(row.toggle.left, `${at}: the toggle beside the sidebar card`).toBeGreaterThan(row.card.right);
    if (row.tabs !== null) {
      expect(row.toggle.bottom, `${at}: the toggle above the dock's tabs`).toBeLessThanOrEqual(row.tabs.top);
      expect(lights.bottom, `${at}: the lights above the dock's tabs`).toBeLessThanOrEqual(row.tabs.top);
    }
  }
};

/**
 * Page screenshots hold no native window buttons: this paints three outlined rings where the
 * lights were placed (the set position and AppKit's button frame), so a screenshot shows them
 * against the sidebar card's corner. Removed with `clearLightsOverlay`.
 */
export const showLightsOverlay = (page: Page, row: TopRow): Promise<void> =>
  page.evaluate((lights) => {
    if (lights === null) return;
    const layer = document.createElement("div");
    layer.dataset.testid = "lights-overlay";
    layer.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647";
    for (let i = 0; i < 3; i++) {
      const ring = document.createElement("span");
      ring.style.cssText = `position:absolute;left:${lights.left + i * 20}px;top:${lights.top}px;width:12px;height:12px;box-sizing:border-box;border-radius:50%;border:1.5px solid ${["#ff5f57", "#febc2e", "#28c840"][i]}`;
      layer.append(ring);
    }
    document.body.append(layer);
  }, row.lights);

export const clearLightsOverlay = (page: Page): Promise<void> =>
  page.evaluate(() => document.querySelector('[data-testid="lights-overlay"]')?.remove());
