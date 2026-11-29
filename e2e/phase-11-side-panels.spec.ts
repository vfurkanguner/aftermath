// Phase 11 (side panels), Task 1: the two toggles, the right column's frame (width, resize,
// maximise, overlay), the persistence of both sides across a relaunch, and the keys and Spotlight
// commands. Each test runs the packaged app on a fresh scratch home (phase 10's `setupP10`) with
// the scripted agent: no live Claude, no real HOME. Evidence holds widths, positions, flags and
// focus targets only.
import { expect, test } from "@playwright/test";
import { itemsOf, openSpotlight, typeQuery } from "./helpers/spotlight";
import {
  disposeTracker,
  DOCK_MIN_PX,
  DRAG_FAR_PX,
  DRAG_LEFT_PX,
  focusFacts,
  innerWidth,
  newTracker,
  openThreadPanel,
  p11,
  PX_TOLERANCE,
  relaunchP10,
  RIGHT_WIDTH_DEFAULT_PX,
  RIGHT_WIDTH_MAX_SHARE,
  RIGHT_WIDTH_MIN_PX,
  setupP10,
  setWindowSize,
  settled,
  SIDEBAR_WIDTH_PX,
  threadOf,
  TOGGLE_COMBOS,
  TOOLTIPS,
  UI_MS,
  WIDE_WINDOW,
  WINDOW_MIN_WIDTH_PX,
  widthOf,
  xOf,
  type P10Env,
} from "./helpers/phase11";

const { screenshot, evidence, record, writeReport } = p11;
const tr = newTracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

const sidebarOf = (e: P10Env) => e.page.getByTestId("sidebar");
const panelOf = (e: P10Env) => e.page.getByTestId("side-panel");

/** Polls a locator's width until it is `want` (±1 px) and no transition is running. */
async function expectWidth(e: P10Env, locator: ReturnType<typeof sidebarOf>, want: number): Promise<number> {
  await expect.poll(() => widthOf(locator), { timeout: UI_MS }).toBeCloseTo(want, 0);
  await settled(e.page);
  const got = await widthOf(locator);
  expect(Math.abs(got - want)).toBeLessThanOrEqual(PX_TOLERANCE);
  return got;
}

/** Drags the column's handle `dx` px (negative: left) with the real mouse. */
async function dragHandle(e: P10Env, dx: number): Promise<void> {
  const box = await e.page.getByTestId("side-panel-resize").boundingBox();
  if (box === null) throw new Error("the resize handle has no box");
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await e.page.mouse.move(x, y);
  await e.page.mouse.down();
  // Two steps: one into the window, one to the target (which may lie outside it).
  await e.page.mouse.move(x + Math.sign(dx) * 20, y, { steps: 4 });
  await e.page.mouse.move(x + dx, y, { steps: 8 });
  await e.page.mouse.up();
  await settled(e.page);
}

test("side-toggles-persist", async () => {
  let e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const toggle = e.page.getByTestId("toggle-sidebar");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toHaveAttribute("aria-controls", "sidebar");
  await expect(e.page.getByTestId("toggle-side-panel")).toHaveAttribute("aria-controls", "side-panel");
  const sidebarOpenWidth = await expectWidth(e, sidebarOf(e), SIDEBAR_WIDTH_PX);
  const xBefore = await xOf(toggle);

  await toggle.click();
  await expectWidth(e, sidebarOf(e), 0);
  const xAfter = await xOf(toggle);
  expect(Math.abs(xAfter - xBefore)).toBeLessThanOrEqual(PX_TOLERANCE);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await screenshot(e.page, "side-toggles-persist", "collapsed");

  await expect(panelOf(e)).toHaveAttribute("data-open", "false");
  expect(await widthOf(panelOf(e))).toBe(0);
  await e.page.getByTestId("toggle-side-panel").click();
  const columnOpenWidth = await expectWidth(e, panelOf(e), RIGHT_WIDTH_DEFAULT_PX);
  await expect(e.page.getByTestId("toggle-side-panel")).toHaveAttribute("aria-expanded", "true");
  await expect(panelOf(e)).toHaveAttribute("role", "complementary");
  await expect(panelOf(e)).toHaveAttribute("aria-label", "Side panel");
  await screenshot(e.page, "side-toggles-persist", "column-open");

  e = await relaunchP10(tr, e);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await expect(e.page.getByTestId("toggle-sidebar")).toHaveAttribute("aria-expanded", "false");
  const sidebarAfterRelaunch = await expectWidth(e, sidebarOf(e), 0);
  const columnAfterRelaunch = await expectWidth(e, panelOf(e), RIGHT_WIDTH_DEFAULT_PX);
  await screenshot(e.page, "side-toggles-persist", "relaunched");

  evidence("side-toggles-persist", {
    sidebarOpenWidth,
    toggleXBefore: xBefore,
    toggleXAfter: xAfter,
    columnOpenWidth,
    sidebarAfterRelaunch,
    columnAfterRelaunch,
  });
});

test("side-panel-resize", async () => {
  let e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await e.page.getByTestId("toggle-side-panel").click();
  await expectWidth(e, panelOf(e), RIGHT_WIDTH_DEFAULT_PX);

  await dragHandle(e, -DRAG_LEFT_PX);
  const afterSmallDrag = await expectWidth(e, panelOf(e), RIGHT_WIDTH_DEFAULT_PX + DRAG_LEFT_PX);
  await screenshot(e.page, "side-panel-resize", "dragged-200");

  const windowWidth = await innerWidth(e.page);
  const cap = Math.floor(windowWidth * RIGHT_WIDTH_MAX_SHARE);
  await dragHandle(e, -DRAG_FAR_PX);
  const clampedMax = await expectWidth(e, panelOf(e), cap);
  await screenshot(e.page, "side-panel-resize", "clamped-max");

  await dragHandle(e, DRAG_FAR_PX);
  const clampedMin = await expectWidth(e, panelOf(e), RIGHT_WIDTH_MIN_PX);

  // A last drag to a width worth persisting.
  await dragHandle(e, -DRAG_LEFT_PX);
  const persisted = await expectWidth(e, panelOf(e), RIGHT_WIDTH_MIN_PX + DRAG_LEFT_PX);

  // Maximise: the column fills the main area; the dock is hidden and inert; pressing again restores.
  const maximise = e.page.getByTestId("side-panel-maximise");
  const mainWidth = await widthOf(e.page.locator("main"));
  await expect(maximise).toHaveAttribute("aria-pressed", "false");
  await maximise.click();
  await expect(maximise).toHaveAttribute("aria-pressed", "true");
  const maximisedWidth = await expectWidth(e, panelOf(e), mainWidth);
  await expect(e.page.getByTestId("main-dock")).toHaveAttribute("inert", "");
  await expect(e.page.getByTestId("main-dock")).toBeHidden();
  await screenshot(e.page, "side-panel-resize", "maximised");
  await maximise.click();
  await expect(maximise).toHaveAttribute("aria-pressed", "false");
  const restored = await expectWidth(e, panelOf(e), persisted);
  await expect(e.page.getByTestId("main-dock")).toBeVisible();
  await expect(e.page.getByTestId("main-dock")).not.toHaveAttribute("inert", /.*/);

  // Maximised is not persisted; the width is.
  await maximise.click();
  await expect(maximise).toHaveAttribute("aria-pressed", "true");
  e = await relaunchP10(tr, e);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await expect(e.page.getByTestId("side-panel-maximise")).toHaveAttribute("aria-pressed", "false");
  const afterRelaunch = await expectWidth(e, panelOf(e), persisted);
  await screenshot(e.page, "side-panel-resize", "relaunched");

  evidence("side-panel-resize", {
    windowWidth,
    afterSmallDrag,
    clampedMax,
    expectedCap: cap,
    clampedMin,
    persisted,
    mainWidth,
    maximisedWidth,
    restored,
    afterRelaunch,
  });
});

test("side-panel-overlay-at-min-width", async () => {
  const e = await setupP10(tr);
  await setWindowSize(e.app, WINDOW_MIN_WIDTH_PX, WIDE_WINDOW.height);
  await expect.poll(() => innerWidth(e.page), { timeout: UI_MS }).toBe(WINDOW_MIN_WIDTH_PX);
  // Two dock tabs that need no project chat: Settings, then Usage (active).
  await e.page.keyboard.press("Meta+Comma");
  await expect(e.page.locator('[data-testid="dock-tab"][data-kind="settings"]')).toBeVisible({ timeout: UI_MS });
  await e.page.keyboard.press("Meta+KeyU");
  await expect(e.page.locator('[data-testid="dock-tab"][data-kind="usage"][data-active="true"]')).toBeVisible({ timeout: UI_MS });

  await expect(sidebarOf(e)).toHaveAttribute("data-open", "true");
  await e.page.getByTestId("toggle-side-panel").click();
  await expectWidth(e, panelOf(e), RIGHT_WIDTH_DEFAULT_PX);
  await expect(panelOf(e)).toHaveAttribute("data-overlay", "true");
  const dockWidth = await widthOf(e.page.getByTestId("dock"));
  expect(dockWidth).toBeGreaterThanOrEqual(DOCK_MIN_PX);
  await screenshot(e.page, "side-panel-overlay-at-min-width", "overlay");

  // The dock beside the column stays clickable: a click on the Settings tab activates it.
  const settingsTab = e.page.locator('[data-testid="dock-tab"][data-kind="settings"]');
  await settingsTab.click();
  await expect(settingsTab).toHaveAttribute("data-active", "true");
  const panelBox = await panelOf(e).boundingBox();
  const tabBox = await settingsTab.boundingBox();
  expect(panelBox !== null && tabBox !== null && tabBox.x + tabBox.width <= panelBox.x + PX_TOLERANCE).toBe(true);

  // With the sidebar collapsed the main area is wide enough again: no overlay.
  await e.page.getByTestId("toggle-sidebar").click();
  await expectWidth(e, sidebarOf(e), 0);
  await expect(panelOf(e)).toHaveAttribute("data-overlay", "false");
  await screenshot(e.page, "side-panel-overlay-at-min-width", "sidebar-collapsed");

  evidence("side-panel-overlay-at-min-width", {
    windowWidth: await innerWidth(e.page),
    overlayWithSidebar: true,
    dockWidth,
    dockMin: DOCK_MIN_PX,
    tabClickActivated: true,
    overlayAfterSidebarCollapsed: false,
  });
});

test("side-keys-and-spotlight", async () => {
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const thread = await threadOf(e.page, e.projectId, "keys chat");
  const chat = await openThreadPanel(e.page, thread);
  await expect(chat.getByTestId("composer-input")).toBeVisible();
  const terminals = e.page.getByTestId("terminal-panel");

  // Tooltips carry the exact copy, in both states, on both toggles.
  const tooltipOf = async (testId: string): Promise<string> => {
    await e.page.getByTestId(testId).hover();
    const tip = e.page.getByRole("tooltip").first();
    await expect(tip).toBeVisible({ timeout: UI_MS });
    const text = ((await tip.textContent()) ?? "").trim();
    await e.page.mouse.move(WIDE_WINDOW.width / 2, WIDE_WINDOW.height / 2);
    // Escape closes a tooltip a hidden window's pointer-leave has not.
    await e.page.keyboard.press("Escape");
    await expect(e.page.getByRole("tooltip")).toHaveCount(0, { timeout: UI_MS });
    return text;
  };
  const tips: Record<string, string> = {};
  tips.sidebarOpen = await tooltipOf("toggle-sidebar");
  expect(tips.sidebarOpen).toBe(TOOLTIPS.hideSidebar);
  tips.sidePanelClosed = await tooltipOf("toggle-side-panel");
  expect(tips.sidePanelClosed).toBe(TOOLTIPS.showSidePanel);

  // ⌘⌥S: collapses, then shows the sidebar.
  await chat.getByTestId("composer-input").focus();
  await e.page.keyboard.press(TOGGLE_COMBOS.sidebar);
  await expectWidth(e, sidebarOf(e), 0);
  tips.sidebarClosed = await tooltipOf("toggle-sidebar");
  expect(tips.sidebarClosed).toBe(TOOLTIPS.showSidebar);
  await e.page.keyboard.press(TOGGLE_COMBOS.sidebar);
  await expectWidth(e, sidebarOf(e), SIDEBAR_WIDTH_PX);

  // ⌘⌥J: opens the column with focus inside it; ⌘⌥J again closes it and the composer takes focus back.
  await chat.getByTestId("composer-input").focus();
  await e.page.keyboard.press(TOGGLE_COMBOS.sidePanel);
  await expectWidth(e, panelOf(e), RIGHT_WIDTH_DEFAULT_PX);
  await expect.poll(async () => (await focusFacts(e.page)).insideSidePanel, { timeout: UI_MS }).toBe(true);
  const focusOpened = await focusFacts(e.page);
  tips.sidePanelOpen = await tooltipOf("toggle-side-panel");
  expect(tips.sidePanelOpen).toBe(TOOLTIPS.hideSidePanel);
  await screenshot(e.page, "side-keys-and-spotlight", "opened-by-key");
  await e.page.keyboard.press(TOGGLE_COMBOS.sidePanel);
  await expectWidth(e, panelOf(e), 0);
  await expect.poll(async () => (await focusFacts(e.page)).testId, { timeout: UI_MS }).toBe("composer-input");
  const focusClosed = await focusFacts(e.page);

  // Neither side key opened a dock terminal.
  await expect(terminals).toHaveCount(0);

  // ⌘K → "Toggle side panel" runs (and again to put it back).
  const toggleRow = async (title: string): Promise<void> => {
    await openSpotlight(e.page);
    await typeQuery(e.page, title);
    const row = itemsOf(e.page, "command").filter({ hasText: title });
    await expect(row).toHaveCount(1, { timeout: UI_MS });
    await expect(row).toContainText(title === "Toggle side panel" ? "⌘⌥J" : "⌘⌥S");
    await row.click();
    await expect(e.page.getByTestId("spotlight")).toHaveCount(0, { timeout: UI_MS });
  };
  await toggleRow("Toggle side panel");
  await expect(panelOf(e)).toHaveAttribute("data-open", "true");
  await expectWidth(e, panelOf(e), RIGHT_WIDTH_DEFAULT_PX);
  await toggleRow("Toggle side panel");
  await expect(panelOf(e)).toHaveAttribute("data-open", "false");
  await toggleRow("Toggle sidebar");
  await expect(sidebarOf(e)).toHaveAttribute("data-open", "false");
  await toggleRow("Toggle sidebar");
  await expect(sidebarOf(e)).toHaveAttribute("data-open", "true");

  // ⌘J is still the dock's terminal.
  await chat.getByTestId("composer-input").focus();
  await e.page.keyboard.press("Meta+KeyJ");
  await expect(terminals).toHaveCount(1, { timeout: UI_MS });
  await screenshot(e.page, "side-keys-and-spotlight", "dock-terminal");

  evidence("side-keys-and-spotlight", {
    tooltips: tips,
    focusAfterOpenByKey: focusOpened,
    focusAfterCloseByKey: focusClosed,
    spotlightCommands: ["Toggle side panel", "Toggle sidebar"],
    dockTerminalCount: await terminals.count(),
  });
});
