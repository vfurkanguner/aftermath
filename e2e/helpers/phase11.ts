import type { ElectronApplication, Locator, Page } from "@playwright/test";
import { createReporter } from "./report";

/*
 * Phase 11 helpers (side panels): the reporter, the layout constants the tests compare against
 * (mirrored from `apps/web/src/side/side-layout-store.ts`: E2E cannot import the app), and probes
 * for widths, transitions and focus. Everything else (scratch home, project, thread, relaunch)
 * comes from phase 10's helpers.
 */

export const PHASE = "phase-11";
export const p11 = createReporter(PHASE);

export {
  closeApp,
  connected,
  disposeTracker,
  newTracker,
  openThreadPanel,
  relaunchP10,
  setupP10,
  threadOf,
  UI_MS,
  type P10Env,
  type Tracker,
} from "./phase10";

/** `apps/web/src/side/side-layout-store.ts`. */
export const RIGHT_WIDTH_DEFAULT_PX = 420;
export const RIGHT_WIDTH_MIN_PX = 320;
export const RIGHT_WIDTH_MAX_SHARE = 0.5;
export const DOCK_MIN_PX = 400;
/** `--sidebar-width` in `styles.css`. */
export const SIDEBAR_WIDTH_PX = 260;
/** The window's minimum width (`apps/desktop/src/window.ts`). */
export const WINDOW_MIN_WIDTH_PX = 960;
/** A window wide enough that 50% of it is above every width a test drags to. */
export const WIDE_WINDOW = { width: 1400, height: 900 } as const;
/** A pixel of tolerance for sub-pixel layout. */
export const PX_TOLERANCE = 1;
/** The drag distances of `side-panel-resize`. */
export const DRAG_LEFT_PX = 200;
export const DRAG_FAR_PX = 2_000;

export const TOGGLE_COMBOS = { sidebar: "Meta+Alt+KeyS", sidePanel: "Meta+Alt+KeyJ" } as const;

/** The copy of the toggles' tooltips (plan Global Constraints). */
export const TOOLTIPS = {
  hideSidebar: "Hide sidebar ⌘⌥S",
  showSidebar: "Show sidebar ⌘⌥S",
  hideSidePanel: "Hide side panel ⌘⌥J",
  showSidePanel: "Show side panel ⌘⌥J",
} as const;

export async function widthOf(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  return box === null ? 0 : box.width;
}

export async function xOf(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  if (box === null) throw new Error("element has no box");
  return box.x;
}

/** Waits until no CSS transition is running: the width animations of the sidebar and the column. */
export async function settled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const MAX_ROUNDS = 10;
    for (let i = 0; i < MAX_ROUNDS; i++) {
      const running = document
        .getAnimations()
        .filter((a) => a instanceof CSSTransition && a.playState === "running");
      if (running.length === 0) return;
      await Promise.allSettled(running.map((a) => a.finished));
    }
  });
}

export const setWindowSize = (
  app: ElectronApplication,
  width: number,
  height: number,
): Promise<void> =>
  app.evaluate(
    ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]!.setSize(size.width, size.height),
    { width, height },
  );

/** The window's inner width, as the column's 50% cap reads it. */
export const innerWidth = (page: Page): Promise<number> => page.evaluate(() => window.innerWidth);

/** Where focus is: the test id of the closest element that has one, plus whether it is inside `side-panel`. */
export function focusFacts(
  page: Page,
): Promise<{ testId: string | null; insideSidePanel: boolean; insideSidebar: boolean }> {
  return page.evaluate(() => {
    const el = document.activeElement;
    return {
      testId: el?.closest("[data-testid]")?.getAttribute("data-testid") ?? null,
      insideSidePanel: el?.closest('[data-testid="side-panel"]') != null,
      insideSidebar: el?.closest('[data-testid="sidebar"]') != null,
    };
  });
}

export const KEYS = {
  leftOpen: "aftermath.side.leftOpen",
  rightOpen: "aftermath.side.rightOpen",
  rightWidth: "aftermath.side.rightWidth",
} as const;
/** Tab presses of a walk through the page (enough to pass every stop of the shell). */
export const TAB_WALK_STEPS = 30;

export const setStored = (page: Page, key: string, value: string): Promise<void> =>
  page.evaluate(([k, v]) => window.localStorage.setItem(k as string, v as string), [key, value]);
export const getStored = (page: Page, key: string): Promise<string | null> =>
  page.evaluate((k) => window.localStorage.getItem(k), key);

/** Presses Tab `steps` times and returns where focus was after each press. */
export async function tabWalk(
  page: Page,
  steps: number,
): Promise<{ insideSidePanel: boolean; insideSidebar: boolean }[]> {
  const out: { insideSidePanel: boolean; insideSidebar: boolean }[] = [];
  for (let i = 0; i < steps; i++) {
    await page.keyboard.press("Tab");
    const f = await focusFacts(page);
    out.push({ insideSidePanel: f.insideSidePanel, insideSidebar: f.insideSidebar });
  }
  return out;
}

/** Tries to focus `testId` from script; true when it holds focus afterwards (an inert element refuses). */
export const canFocus = (page: Page, testId: string): Promise<boolean> =>
  page.evaluate((id) => {
    const el = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    el?.focus();
    return el !== null && document.activeElement === el;
  }, testId);

// ---------------------------------------------------------------- Task 2: the column's tabs

export const SIDE_EMPTY_COPY = "Open a chat to use the side panel";
export const WORKTREE_PENDING_NOTE = "Available after the first message";
export const NEW_TAB_PAGE_HEADING = "Open";

export type SideTabFacts = { id: string | null; kind: string | null; selected: boolean };

/** The column's tab strip, in order. */
export const sideTabsOf = (page: Page): Promise<SideTabFacts[]> =>
  page.getByTestId("side-tab").evaluateAll((els) =>
    els.map((el) => ({
      id: el.getAttribute("data-tab-id"),
      kind: el.getAttribute("data-kind"),
      selected: el.getAttribute("aria-selected") === "true",
    })),
  );

/** Opens the column through its toggle when it is closed. */
export async function openColumn(page: Page): Promise<void> {
  const panel = page.getByTestId("side-panel");
  if ((await panel.getAttribute("data-open")) === "true") return;
  await page.getByTestId("toggle-side-panel").click();
  await settled(page);
}
