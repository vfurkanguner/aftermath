// Phase 11 (side panels), Task 1: the two toggles, the right column's frame (width, resize,
// maximise, overlay), the persistence of both sides across a relaunch, and the keys and Spotlight
// commands. Each test runs the packaged app on a fresh scratch home (phase 10's `setupP10`) with
// the scripted agent: no live Claude, no real HOME. Evidence holds widths, positions, flags and
// focus targets only.
import { expect, test } from "@playwright/test";
import { itemsOf, openSpotlight, typeQuery } from "./helpers/spotlight";
import {
  canFocus,
  connected,
  disposeTracker,
  DOCK_MIN_PX,
  DRAG_FAR_PX,
  DRAG_LEFT_PX,
  focusFacts,
  getStored,
  innerWidth,
  KEYS,
  newTracker,
  openThreadPanel,
  p11,
  PX_TOLERANCE,
  relaunchP10,
  RIGHT_WIDTH_DEFAULT_PX,
  RIGHT_WIDTH_MAX_SHARE,
  RIGHT_WIDTH_MIN_PX,
  setupP10,
  setStored,
  setWindowSize,
  settled,
  SIDEBAR_WIDTH_PX,
  TAB_WALK_STEPS,
  tabWalk,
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

  // Control: open, both sides take focus; the left toggle's x is sampled through the transition.
  expect(await canFocus(e.page, "open-spotlight")).toBe(true);
  await e.page.evaluate(() => {
    const w = window as unknown as { __samples: { x: number; w: number }[]; __sampler: number };
    w.__samples = [];
    w.__sampler = window.setInterval(() => {
      const t = document.querySelector('[data-testid="toggle-sidebar"]')!.getBoundingClientRect().x;
      w.__samples.push({ x: t, w: document.querySelector('[data-testid="sidebar"]')!.getBoundingClientRect().width });
    }, 8);
  });
  await toggle.click();
  await expectWidth(e, sidebarOf(e), 0);
  const samples = await e.page.evaluate(() => {
    const w = window as unknown as { __samples: { x: number; w: number }[]; __sampler: number };
    window.clearInterval(w.__sampler);
    return w.__samples;
  });
  expect(samples.length).toBeGreaterThan(2);
  expect(samples.some((s) => s.w > 0 && s.w < SIDEBAR_WIDTH_PX), "the transition was observed mid-way").toBe(true);
  for (const s of samples) expect(Math.abs(s.x - xBefore)).toBeLessThanOrEqual(PX_TOLERANCE);
  // Closed: inert, refuses focus, and no Tab stop lands inside it.
  await expect(sidebarOf(e)).toHaveAttribute("inert", "");
  expect(await canFocus(e.page, "open-spotlight")).toBe(false);
  await toggle.focus();
  const sidebarWalk = await tabWalk(e.page, TAB_WALK_STEPS);
  expect(sidebarWalk.some((f) => f.insideSidebar)).toBe(false);
  const xAfter = await xOf(toggle);
  expect(Math.abs(xAfter - xBefore)).toBeLessThanOrEqual(PX_TOLERANCE);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await screenshot(e.page, "side-toggles-persist", "collapsed");

  await expect(panelOf(e)).toHaveAttribute("data-open", "false");
  expect(await widthOf(panelOf(e))).toBe(0);
  await expect(panelOf(e)).toHaveAttribute("inert", "");
  expect(await canFocus(e.page, "side-panel-maximise")).toBe(false);
  expect(await canFocus(e.page, "side-panel-resize")).toBe(false);
  await toggle.focus();
  const columnWalk = await tabWalk(e.page, TAB_WALK_STEPS);
  expect(columnWalk.some((f) => f.insideSidePanel)).toBe(false);
  await e.page.getByTestId("toggle-side-panel").click();
  const columnOpenWidth = await expectWidth(e, panelOf(e), RIGHT_WIDTH_DEFAULT_PX);
  await expect(e.page.getByTestId("toggle-side-panel")).toHaveAttribute("aria-expanded", "true");
  await expect(panelOf(e)).toHaveAttribute("role", "complementary");
  await expect(panelOf(e)).toHaveAttribute("aria-label", "Side panel");
  await expect(panelOf(e)).not.toHaveAttribute("inert", /.*/);
  expect(await canFocus(e.page, "side-panel-maximise")).toBe(true);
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
    toggleXSamples: samples.length,
    toggleXMaxDrift: Math.max(...samples.map((x) => Math.abs(x.x - xBefore))),
    closedSidebarTabStopsInside: sidebarWalk.filter((f) => f.insideSidebar).length,
    closedColumnTabStopsInside: columnWalk.filter((f) => f.insideSidePanel).length,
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
  // The column overlays, never squeezes: the dock keeps the whole main width and the column covers its right part.
  const mainWidth = await widthOf(e.page.locator("main"));
  const dockBox = await e.page.getByTestId("dock").boundingBox();
  const columnBox = await panelOf(e).boundingBox();
  if (dockBox === null || columnBox === null) throw new Error("no dock or column box");
  expect(Math.abs(dockBox.width - mainWidth)).toBeLessThanOrEqual(PX_TOLERANCE);
  expect(dockBox.width).toBeGreaterThanOrEqual(DOCK_MIN_PX);
  expect(Math.abs(columnBox.x + columnBox.width - (dockBox.x + dockBox.width))).toBeLessThanOrEqual(PX_TOLERANCE);
  const uncoveredDock = columnBox.x - dockBox.x;
  expect(Math.abs(uncoveredDock - (mainWidth - RIGHT_WIDTH_DEFAULT_PX))).toBeLessThanOrEqual(PX_TOLERANCE);
  // The covered part of the dock really is under the column.
  const coveredHit = await e.page.evaluate(
    ([x, y]) => document.elementFromPoint(x as number, y as number)?.closest('[data-testid="side-panel"]') != null,
    [columnBox.x + columnBox.width / 2, columnBox.y + columnBox.height / 2],
  );
  expect(coveredHit).toBe(true);
  const dockWidth = dockBox.width;
  await screenshot(e.page, "side-panel-overlay-at-min-width", "overlay");

  // The dock beside the column stays clickable: a click on the Settings tab activates it.
  const settingsTab = e.page.locator('[data-testid="dock-tab"][data-kind="settings"]');
  await settingsTab.click();
  await expect(settingsTab).toHaveAttribute("data-active", "true");
  const panelBox = columnBox;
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
    mainWidth,
    uncoveredDock,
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
  await chat.getByTestId("composer-input").focus();
  await toggleRow("Toggle side panel");
  await expect(panelOf(e)).toHaveAttribute("data-open", "true");
  await expectWidth(e, panelOf(e), RIGHT_WIDTH_DEFAULT_PX);
  // The Spotlight runs its action after giving focus back, so the move into the column holds.
  await expect.poll(async () => (await focusFacts(e.page)).insideSidePanel, { timeout: UI_MS }).toBe(true);
  await toggleRow("Toggle side panel");
  await expect(panelOf(e)).toHaveAttribute("data-open", "false");
  await expect.poll(async () => (await focusFacts(e.page)).testId, { timeout: UI_MS }).toBe("composer-input");
  await toggleRow("Toggle sidebar");
  await expect(sidebarOf(e)).toHaveAttribute("data-open", "false");
  await toggleRow("Toggle sidebar");
  await expect(sidebarOf(e)).toHaveAttribute("data-open", "true");

  // ⌘J is still the dock's terminal.
  await chat.getByTestId("composer-input").focus();
  await e.page.keyboard.press("Meta+KeyJ");
  await expect(terminals).toHaveCount(1, { timeout: UI_MS });
  await screenshot(e.page, "side-keys-and-spotlight", "dock-terminal");

  // Not on a chat (Settings is active): closing by key leaves focus on the toggle, not the body.
  await e.page.keyboard.press("Meta+Comma");
  await expect(e.page.locator('[data-testid="dock-tab"][data-kind="settings"][data-active="true"]')).toBeVisible({ timeout: UI_MS });
  await e.page.keyboard.press(TOGGLE_COMBOS.sidePanel);
  await expectWidth(e, panelOf(e), RIGHT_WIDTH_DEFAULT_PX);
  await e.page.keyboard.press(TOGGLE_COMBOS.sidePanel);
  await expectWidth(e, panelOf(e), 0);
  await expect.poll(async () => (await focusFacts(e.page)).testId, { timeout: UI_MS }).toBe("toggle-side-panel");
  const focusNoChat = await focusFacts(e.page);

  evidence("side-keys-and-spotlight", {
    focusAfterCloseWithoutChat: focusNoChat,
    tooltips: tips,
    focusAfterOpenByKey: focusOpened,
    focusAfterCloseByKey: focusClosed,
    spotlightCommands: ["Toggle side panel", "Toggle sidebar"],
    dockTerminalCount: await terminals.count(),
  });
});

test("side-panel-window-shrink", async () => {
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await e.page.getByTestId("toggle-side-panel").click();
  await expectWidth(e, panelOf(e), RIGHT_WIDTH_DEFAULT_PX);
  await dragHandle(e, -DRAG_LEFT_PX);
  const chosen = RIGHT_WIDTH_DEFAULT_PX + DRAG_LEFT_PX;
  await expectWidth(e, panelOf(e), chosen);

  // A smaller window caps the SHOWN width at half of it; the stored width is untouched.
  await setWindowSize(e.app, WINDOW_MIN_WIDTH_PX, WIDE_WINDOW.height);
  await expect.poll(() => innerWidth(e.page), { timeout: UI_MS }).toBe(WINDOW_MIN_WIDTH_PX);
  const smallCap = Math.floor(WINDOW_MIN_WIDTH_PX * RIGHT_WIDTH_MAX_SHARE);
  const shrunk = await expectWidth(e, panelOf(e), smallCap);
  const storedWhileSmall = await getStored(e.page, KEYS.rightWidth);
  expect(storedWhileSmall).toBe(String(chosen));
  await screenshot(e.page, "side-panel-window-shrink", "shrunk");

  // Back to the big window: the chosen width returns.
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await expect.poll(() => innerWidth(e.page), { timeout: UI_MS }).toBe(WIDE_WINDOW.width);
  const regrown = await expectWidth(e, panelOf(e), chosen);
  evidence("side-panel-window-shrink", { chosen, smallCap, shrunk, storedWhileSmall, regrown });
});

test("side-storage-corrupt", async () => {
  let e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const cap = Math.floor((await innerWidth(e.page)) * RIGHT_WIDTH_MAX_SHARE);
  // [stored width, the width the column must show]
  const widthCases: ReadonlyArray<readonly [string, number]> = [
    ["abc", RIGHT_WIDTH_DEFAULT_PX],
    ["", RIGHT_WIDTH_DEFAULT_PX],
    ["NaN", RIGHT_WIDTH_DEFAULT_PX],
    ["10", RIGHT_WIDTH_MIN_PX],
    ["99999", cap],
  ];
  const shown: Record<string, number> = {};
  for (const [stored, want] of widthCases) {
    await setStored(e.page, KEYS.rightOpen, "1");
    await setStored(e.page, KEYS.rightWidth, stored);
    e = await relaunchP10(tr, e);
    await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
    shown[`width=${JSON.stringify(stored)}`] = await expectWidth(e, panelOf(e), want);
  }
  await screenshot(e.page, "side-storage-corrupt", "width-clamped");

  // Non-boolean flags fall back to the defaults: left open, right closed.
  await setStored(e.page, KEYS.leftOpen, "yes");
  await setStored(e.page, KEYS.rightOpen, "banana");
  e = await relaunchP10(tr, e);
  await expectWidth(e, sidebarOf(e), SIDEBAR_WIDTH_PX);
  await expect(panelOf(e)).toHaveAttribute("data-open", "false");
  await expect(e.page.getByTestId("toggle-sidebar")).toHaveAttribute("aria-expanded", "true");

  // A blocked store (every access throws): defaults, no crash, the toggles still work for the session.
  const errors: string[] = [];
  e.page.on("pageerror", (err) => errors.push(err.message));
  await e.page.addInitScript(() => {
    const blocked = (): never => {
      throw new DOMException("blocked", "SecurityError");
    };
    Storage.prototype.getItem = blocked;
    Storage.prototype.setItem = blocked;
  });
  await e.page.reload();
  await connected(e.page);
  await expectWidth(e, sidebarOf(e), SIDEBAR_WIDTH_PX);
  await expect(panelOf(e)).toHaveAttribute("data-open", "false");
  await e.page.getByTestId("toggle-side-panel").click();
  await expectWidth(e, panelOf(e), RIGHT_WIDTH_DEFAULT_PX);
  await e.page.getByTestId("toggle-sidebar").click();
  await expectWidth(e, sidebarOf(e), 0);
  expect(errors).toEqual([]);
  await screenshot(e.page, "side-storage-corrupt", "blocked-store");
  evidence("side-storage-corrupt", { cap, shown, pageErrors: errors.length });
});
