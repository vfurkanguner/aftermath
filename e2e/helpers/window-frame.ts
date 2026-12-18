import { expect, type ElectronApplication, type Page } from "@playwright/test";

/**
 * The window frame as the browser lays it out (UI v3, ChatSlack.dc.html): on the shell chrome,
 * the 32 px top bar, then the rail (on the chrome, no fill) and ONE rounded panel holding the
 * sidebar and the content (a hairline between), then the status bar under the panel, aligned to
 * its edges. Distances are in CSS px, rounded.
 */
export type WindowFrame = {
  /** The frame's fill and the chrome token, as the browser computes them. */
  frameBg: string;
  chrome: string;
  rail: { bg: string; left: number; width: number };
  panel: {
    radius: string;
    /** A 1 px hairline ring round it. */
    ring: boolean;
    left: number;
    top: number;
    /** From the window's right edge. */
    right: number;
    /** From the panel's foot to the status bar's row. */
    bottomGap: number;
  };
  sidebar: {
    bg: string;
    sidebarToken: string;
    /** The panel inside the sidebar paints no fill or box of its own. */
    panelBg: string;
    panelRadius: string;
    panelShadow: string;
  };
  /** The first dock group's content: no card of its own inside the panel; null on an empty dock. */
  content: { radius: string; shadow: boolean } | null;
  statusRow: { height: number; left: number; right: number; bottom: number };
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
    const shell = q('[data-testid="shell-panel"]');
    const card = q('[data-testid="sidebar-card"]');
    const rail = q('[data-testid="rail"]');
    const panel = q('[data-testid="sidebar-panel"]');
    const bar = q('[data-testid="status-bar"]');
    const shellBox = shell.getBoundingClientRect();
    const railBox = rail.getBoundingClientRect();
    const barBox = bar.getBoundingClientRect();
    const cs = getComputedStyle(shell);
    const contentEl = document.querySelector<HTMLElement>(".dv-groupview > .dv-content-container");
    const content =
      contentEl === null
        ? null
        : (() => {
            const st = getComputedStyle(contentEl);
            return { radius: st.borderTopLeftRadius, shadow: st.boxShadow !== "none" };
          })();
    return {
      frameBg: getComputedStyle(frame).backgroundColor,
      chrome: probe("var(--shell-chrome)"),
      rail: { bg: getComputedStyle(rail).backgroundColor, left: Math.round(railBox.left), width: Math.round(railBox.width) },
      panel: {
        radius: cs.borderTopLeftRadius,
        ring: cs.boxShadow.includes("0px 0px 0px 1px"),
        left: Math.round(shellBox.left),
        top: Math.round(shellBox.top),
        right: Math.round(window.innerWidth - shellBox.right),
        bottomGap: Math.round(barBox.top - shellBox.bottom),
      },
      sidebar: {
        bg: getComputedStyle(card).backgroundColor,
        sidebarToken: probe("var(--sidebar)"),
        panelBg: getComputedStyle(panel).backgroundColor,
        panelRadius: getComputedStyle(panel).borderTopLeftRadius,
        panelShadow: getComputedStyle(panel).boxShadow,
      },
      content,
      statusRow: {
        height: Math.round(barBox.height),
        left: Math.round(barBox.left),
        right: Math.round(window.innerWidth - barBox.right),
        bottom: Math.round(window.innerHeight - barBox.bottom),
      },
    };
  });

/** What every theme and size must measure (ChatSlack.dc.html). */
export const TOP_BAR_HEIGHT = 32;
export const RAIL_WIDTH = 72;
/** The panel's corners and its inset from the window's right edge. */
export const PANEL_RADIUS = "14px";
export const PANEL_RIGHT = 8;
/** From the panel's foot to the status bar's row. */
export const PANEL_STATUS_GAP = 4;
export const STATUS_ROW_HEIGHT = 32;
/** The status bar's row: aligned to the panel's edges, 2 px above the window's foot. */
export const STATUS_ROW_BOTTOM = 2;

/** The frame every theme and size must show. */
export const expectWindowFrame = (f: WindowFrame, at: string): void => {
  expect(f.frameBg, `${at}: the chrome`).toBe(f.chrome);
  expect({ railBg: f.rail.bg, railLeft: f.rail.left, railWidth: f.rail.width }, `${at}: the rail on the chrome`).toEqual({
    railBg: "rgba(0, 0, 0, 0)",
    railLeft: 0,
    railWidth: RAIL_WIDTH,
  });
  expect(f.panel, `${at}: the one rounded panel`).toEqual({
    radius: PANEL_RADIUS,
    ring: true,
    left: RAIL_WIDTH,
    top: TOP_BAR_HEIGHT,
    right: PANEL_RIGHT,
    bottomGap: PANEL_STATUS_GAP,
  });
  expect(
    { bg: f.sidebar.bg, panelBg: f.sidebar.panelBg, panelRadius: f.sidebar.panelRadius, panelShadow: f.sidebar.panelShadow },
    `${at}: the sidebar column`,
  ).toEqual({ bg: f.sidebar.sidebarToken, panelBg: "rgba(0, 0, 0, 0)", panelRadius: "0px", panelShadow: "none" });
  expect(f.statusRow, `${at}: the status bar's row`).toEqual({
    height: STATUS_ROW_HEIGHT,
    left: RAIL_WIDTH,
    right: PANEL_RIGHT,
    bottom: STATUS_ROW_BOTTOM,
  });
  if (f.content !== null) expect(f.content, `${at}: the content is no card of its own`).toEqual({ radius: "0px", shadow: false });
};

/*
 * The top bar (UI v3, apps/desktop/src/traffic-lights.ts): the macOS traffic lights 16 px from the
 * window's left edge, centred in the 32 px bar; the sidebar toggle 14 px right of them, level
 * with them, whether the sidebar is open or hidden; both above the panel.
 */

/** The first dot's distance from the window's left edge (`--traffic-lights-left`). */
export const LIGHTS_LEFT = 16;
/** The sidebar toggle's distance right of the lights' three dots. */
export const TOGGLE_GAP = 14;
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
  panel: Box;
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
      panel: box(document.querySelector('[data-testid="shell-panel"]')!),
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

/** The top bar as the design draws it; the same with the sidebar open or hidden. */
export const expectTopRow = (row: TopRow, sidebarOpen: boolean, at: string): void => {
  expect(row.lights, `${at}: the traffic lights are placed (not AppKit's default)`).not.toBeNull();
  const lights = row.lights!;
  expect(lights.left, `${at}: the lights 16 px from the window's left edge`).toBe(LIGHTS_LEFT);
  expect(centreY(lights), `${at}: the lights centred in the top bar`).toBe(TOP_BAR_HEIGHT / 2);
  expect(Math.abs(centreY(row.toggle) - centreY(lights)), `${at}: the toggle level with the lights`).toBeLessThanOrEqual(1);
  expect(row.toggle.left - lights.right, `${at}: the toggle 14 px right of the lights`).toBe(TOGGLE_GAP);
  // Both in the top bar, above the panel (and so above the dock's tabs).
  expect(lights.bottom, `${at}: the lights above the panel`).toBeLessThanOrEqual(row.panel.top);
  expect(row.toggle.bottom, `${at}: the toggle above the panel`).toBeLessThanOrEqual(row.panel.top);
  expect(row.panel.top, `${at}: the panel under the top bar`).toBe(TOP_BAR_HEIGHT);
  if (row.tabs !== null) expect(row.tabs.top, `${at}: the dock's tabs inside the panel`).toBeGreaterThanOrEqual(row.panel.top);
  // `sidebarOpen` changes nothing in the bar: the toggle does not move.
  void sidebarOpen;
};

/**
 * Page screenshots hold no native window buttons: this paints three outlined rings where the
 * lights were placed (the set position and AppKit's button frame), so a screenshot shows them
 * against the top bar. Removed with `clearLightsOverlay`.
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
