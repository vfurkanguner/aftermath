// Phase 11 (side panels), Task 1: the two toggles, the right column's frame (width, resize,
// maximise, overlay), the persistence of both sides across a relaunch, and the keys and Spotlight
// commands. Each test runs the packaged app on a fresh scratch home (phase 10's `setupP10`) with
// the scripted agent: no live Claude, no real HOME. Evidence holds widths, positions, flags and
// focus targets only.
import { existsSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { activeTab, panelOf as threadPanelOf, tabCount, tabOf, waitForSavedLayout } from "./helpers/dock";
import { addProjectRpc, closeApp, draftPanel, homeOf, launchTracked, repoOf, rpcTurn, setReducedMotion, sleep, TURN_MS } from "./helpers/phase10";
import { LONG_THREAD_SEED, seedLongThread } from "./helpers/seed";
import { launchApp } from "./helpers/launch";
import { expectProbeHidden } from "./helpers/packaged";
import { itemsOf, openSpotlight, typeQuery } from "./helpers/spotlight";
import { serverPid, newChatIn } from "./helpers/project";
import { rawRpc } from "./helpers/observe";
import { expectTopRow, measureTopRow } from "./helpers/window-frame";
import { axeViolations } from "./helpers/audit";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { openTerminalViaKey, pidAlive, run, terminalPanel, terminals, terminalTab, waitForLine, waitForPrompt, waitPidsDead } from "./helpers/terminal";
import { createWorktreeChatRpc, threadIdsTitled, worktreeOfThread } from "./helpers/worktree-chat";
import {
  answerFacts,
  armClickOnOpen,
  armDropOnOpen,
  armSwitchOnOpen,
  countOpenSends,
  openSends,
  terminalOpening,
  canFocus,
  connected,
  installSocketHook,
  joinedRows,
  liveSideTerminal,
  sideTerminal,
  disposeTracker,
  DOCK_MIN_PX,
  DRAG_FAR_PX,
  DRAG_LEFT_PX,
  focusFacts,
  getStored,
  innerWidth,
  KEYS,
  NEW_TAB_PAGE_HEADING,
  newTracker,
  openColumn,
  openThreadPanel,
  p11,
  receivedUnits,
  sideHolds,
  UNSEEN_PAST_TTL_MS,
  PX_TOLERANCE,
  relaunchP10,
  RIGHT_WIDTH_DEFAULT_PX,
  RIGHT_WIDTH_MAX_SHARE,
  RIGHT_WIDTH_MIN_PX,
  setupP10,
  setStored,
  setWindowSize,
  settled,
  SIDE_EMPTY_COPY,
  sideTabsOf,
  SIDEBAR_WIDTH_PX,
  TAB_WALK_STEPS,
  tabWalk,
  threadOf,
  TOGGLE_COMBOS,
  TOOLTIPS,
  UI_MS,
  WIDE_WINDOW,
  WORKTREE_PENDING_NOTE,
  WINDOW_MIN_WIDTH_PX,
  widthOf,
  xOf,
  type P10Env,
} from "./helpers/phase11";

const { screenshot, evidence, record, writeReport } = p11;
/** The `window.name` value that arms the blocked-store init script for one navigation. */
const BLOCK_STORE_FLAG = "aftermath-e2e-block-store-once";
const tr = newTracker();
/** A socket drop or a server respawn reconnects within this (the client redials every 2 s). */
const RESPAWN_MS = 20_000;
/** The respawn test waits out a socket drop and a server respawn: up to two RESPAWN_MS reconnects, plus setup. */
const RESPAWN_TEST_MS = 90_000;
/** A reopened window or a reloaded renderer reconnects and restores its layout within this. */
const RELOAD_MS = 20_000;
/** `TERMINAL_FAILURE_COPY["cwd-missing"]` (apps/web/src/terminal/terminal-overlays.tsx). */
const FOLDER_MISSING_COPY = "Project folder is missing";
/** The overlay keeps at least this much dock beside it (`OVERLAY_DOCK_FLOOR_PX`, side-panel.tsx). */
const OVERLAY_DOCK_FLOOR_PX = 360;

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
  // Open: the toggle at the right end of the sidebar card's top row, the traffic lights inside
  // the card's top-left corner (owner 2026-12-15, helpers/window-frame.ts).
  const rowOpen = await measureTopRow(e.app, e.page);
  expectTopRow(rowOpen, true, "sidebar open");

  // Control: open, both sides take focus.
  expect(await canFocus(e.page, "new-chat")).toBe(true);
  await toggle.click();
  await expectWidth(e, sidebarOf(e), 0);
  // Closed: inert, refuses focus, and no Tab stop lands inside it.
  await expect(sidebarOf(e)).toHaveAttribute("inert", "");
  expect(await canFocus(e.page, "new-chat")).toBe(false);
  await toggle.focus();
  const sidebarWalk = await tabWalk(e.page, TAB_WALK_STEPS);
  expect(sidebarWalk.some((f) => f.insideSidebar)).toBe(false);
  // Hidden: the lights stay at the window's top-left, the toggle just right of them, above the tabs.
  const rowHidden = await measureTopRow(e.app, e.page);
  expectTopRow(rowHidden, false, "sidebar hidden");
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
  expectTopRow(await measureTopRow(e.app, e.page), false, "relaunched hidden");
  const columnAfterRelaunch = await expectWidth(e, panelOf(e), RIGHT_WIDTH_DEFAULT_PX);
  await screenshot(e.page, "side-toggles-persist", "relaunched");

  evidence("side-toggles-persist", {
    sidebarOpenWidth,
    toggleOpen: rowOpen.toggle,
    toggleHidden: rowHidden.toggle,
    lightsPosition: rowOpen.lightsPosition,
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
  // Two dock tabs that need no project chat: the project's Board, then Usage (active).
  await e.page.keyboard.press("Meta+KeyB");
  await expect(e.page.locator('[data-testid="dock-tab"][data-kind="board"]')).toBeVisible({ timeout: UI_MS });
  await e.page.keyboard.press("Meta+KeyU");
  await expect(e.page.locator('[data-testid="dock-tab"][data-kind="usage"][data-active="true"]')).toBeVisible({ timeout: UI_MS });

  await expect(sidebarOf(e)).toHaveAttribute("data-open", "true");
  await e.page.getByTestId("toggle-side-panel").click();
  await expect(panelOf(e)).toHaveAttribute("data-overlay", "true");
  // The overlay floats over the main area's right part, capped so the dock keeps its floor, and
  // the dock is inset by it: nothing of the dock (its scrollbar, a composer's send) is under it.
  const mainWidth = await widthOf(e.page.locator("main"));
  const shownColumn = Math.max(RIGHT_WIDTH_MIN_PX, Math.min(RIGHT_WIDTH_DEFAULT_PX, mainWidth - OVERLAY_DOCK_FLOOR_PX));
  await expectWidth(e, panelOf(e), shownColumn);
  const dockBox = await e.page.getByTestId("dock").boundingBox();
  const columnBox = await panelOf(e).boundingBox();
  if (dockBox === null || columnBox === null) throw new Error("no dock or column box");
  expect(Math.abs(columnBox.x + columnBox.width - mainWidth - (await xOf(e.page.locator("main"))))).toBeLessThanOrEqual(PX_TOLERANCE);
  expect(Math.abs(dockBox.x + dockBox.width - columnBox.x)).toBeLessThanOrEqual(PX_TOLERANCE);
  const uncoveredDock = columnBox.x - dockBox.x;
  expect(Math.abs(uncoveredDock - (mainWidth - shownColumn))).toBeLessThanOrEqual(PX_TOLERANCE);
  const coveredHit = await e.page.evaluate(
    ([x, y]) => document.elementFromPoint(x as number, y as number)?.closest('[data-testid="side-panel"]') != null,
    [columnBox.x + columnBox.width / 2, columnBox.y + columnBox.height / 2],
  );
  expect(coveredHit).toBe(true);
  const dockWidth = dockBox.width;
  await screenshot(e.page, "side-panel-overlay-at-min-width", "overlay");

  // The dock beside the column stays clickable: a click on the Board tab activates it.
  const boardTab = e.page.locator('[data-testid="dock-tab"][data-kind="board"]');
  await boardTab.click();
  await expect(boardTab).toHaveAttribute("data-active", "true");
  const panelBox = columnBox;
  const tabBox = await boardTab.boundingBox();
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

  // Not on a chat (Usage is active): closing by key leaves focus on the toggle, not the body.
  await e.page.keyboard.press("Meta+KeyU");
  await expect(e.page.locator('[data-testid="dock-tab"][data-kind="usage"][data-active="true"]')).toBeVisible({ timeout: UI_MS });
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
  // The sidebar is open, so the column overlays there: the overlay's cap (the dock keeps its floor) wins.
  const mainSmall = await widthOf(e.page.locator("main"));
  const smallCap = Math.max(RIGHT_WIDTH_MIN_PX, Math.min(Math.floor(WINDOW_MIN_WIDTH_PX * RIGHT_WIDTH_MAX_SHARE), mainSmall - OVERLAY_DOCK_FLOOR_PX));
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
  // The init script runs on every later navigation of the page, so it blocks only the document
  // that finds the one-shot flag in `window.name` (set here, cleared by the script itself).
  await e.page.addInitScript((flag) => {
    if (window.name !== flag) return;
    window.name = "";
    const blocked = (): never => {
      throw new DOMException("blocked", "SecurityError");
    };
    Storage.prototype.getItem = blocked;
    Storage.prototype.setItem = blocked;
  }, BLOCK_STORE_FLAG);
  await e.page.evaluate((flag) => {
    window.name = flag;
  }, BLOCK_STORE_FLAG);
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
  // The block was for that one navigation: the next load has a working store again.
  await e.page.reload();
  await connected(e.page);
  await setStored(e.page, KEYS.rightWidth, String(RIGHT_WIDTH_DEFAULT_PX));
  expect(await getStored(e.page, KEYS.rightWidth)).toBe(String(RIGHT_WIDTH_DEFAULT_PX));
  evidence("side-storage-corrupt", { cap, shown, pageErrors: errors.length });
});

// ------------------------------------------------------------------ Task 2: the column's tabs

const kindCard = (e: P10Env, kind: string) => e.page.locator(`[data-testid="side-kind-card"][data-kind="${kind}"]`);

/** Two scripted chats A and B, each open as a dock tab (B active), with a wide window. */
async function twoChats(e: P10Env) {
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const a = await threadOf(e.page, e.projectId, "chat-a");
  const b = await threadOf(e.page, e.projectId, "chat-b");
  await openThreadPanel(e.page, a);
  await openThreadPanel(e.page, b);
  return { a, b };
}

test("side-tabs-follow-chat", async () => {
  const t = "side-tabs-follow-chat";
  const e = await setupP10(tr);
  const { a, b } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  expect(await sideTabsOf(e.page)).toEqual([]);

  // First tab: New tab page, then the Terminal card turns it into a terminal tab in place.
  await e.page.getByTestId("side-new-tab").click();
  await expect(e.page.getByTestId("side-new-tab-page")).toBeVisible({ timeout: UI_MS });
  await expect(e.page.getByTestId("side-new-tab-page").getByRole("heading")).toHaveText(NEW_TAB_PAGE_HEADING);
  await screenshot(e.page, t, "a-new-tab-page");
  await kindCard(e, "terminal").click();
  await expect(e.page.getByTestId("side-terminal")).toHaveCount(1);
  // Second tab: "+" and leave the page open.
  await e.page.getByTestId("side-new-tab").click();
  await expect(e.page.getByTestId("side-new-tab-page")).toBeVisible({ timeout: UI_MS });
  const tabsA = await sideTabsOf(e.page);
  expect(tabsA.map((x) => x.kind)).toEqual(["terminal", "new"]);
  expect(tabsA.map((x) => x.selected)).toEqual([false, true]);
  await screenshot(e.page, t, "a-two-tabs");

  // Chat B has its own, empty set; A's terminal view is not mounted.
  await openThreadPanel(e.page, b);
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual([]);
  await expect(e.page.getByTestId("side-new-tab")).toBeVisible();
  await expect(e.page.getByTestId("side-terminal")).toHaveCount(0);
  // An empty set shows the launcher (never a blank column); its card makes the first tab.
  await expect(e.page.getByTestId("side-new-tab-page")).toBeVisible();
  await expect(kindCard(e, "terminal")).toBeVisible();
  await screenshot(e.page, t, "b-empty");

  // Back to A: the same two tabs, in order, the second still the open New tab page.
  await openThreadPanel(e.page, a);
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual(tabsA);
  await expect(e.page.getByTestId("side-new-tab-page")).toBeVisible();
  await screenshot(e.page, t, "a-back");

  // B's first tab, made from the empty launcher: its terminal view is B's alone.
  await openThreadPanel(e.page, b);
  await kindCard(e, "terminal").click();
  await expect(e.page.getByTestId("side-terminal")).toHaveCount(1);
  const tabsB = await sideTabsOf(e.page);
  expect(tabsB.map((x) => x.kind)).toEqual(["terminal"]);
  await openThreadPanel(e.page, a);
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual(tabsA);
  await expect(e.page.getByTestId("side-terminal")).toHaveCount(0);
  await openThreadPanel(e.page, b);
  await expect(e.page.getByTestId("side-terminal")).toHaveCount(1);
  evidence(t, { tabsA, tabsB: tabsB.length, returned: true, otherChatViewUnmounted: true });
});

test("side-tabs-non-chat-keeps-last", async () => {
  const t = "side-tabs-non-chat-keeps-last";
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  // A fresh launch with no chat ever opened: the empty state, and no "+".
  await openColumn(e.page);
  await expect(e.page.getByTestId("side-empty")).toHaveText(SIDE_EMPTY_COPY);
  await expect(e.page.getByTestId("side-new-tab")).toHaveCount(0);
  await screenshot(e.page, t, "no-chat");

  const a = await threadOf(e.page, e.projectId, "chat-a");
  await openThreadPanel(e.page, a);
  await expect(e.page.getByTestId("side-empty")).toHaveCount(0);
  await e.page.getByTestId("side-new-tab").click();
  await kindCard(e, "terminal").click();
  const before = await sideTabsOf(e.page);
  expect(before.map((x) => x.kind)).toEqual(["terminal"]);

  // A board panel is not a chat: the column keeps A's tabs.
  await e.page.keyboard.press("Meta+KeyB");
  await expect(e.page.getByTestId("board-panel").first()).toBeVisible({ timeout: UI_MS });
  expect(await sideTabsOf(e.page)).toEqual(before);
  await screenshot(e.page, t, "board-active");
  evidence(t, { emptyCopy: SIDE_EMPTY_COPY, keptOnBoard: true });
});

test("side-tabs-draft-to-thread", async () => {
  const t = "side-tabs-draft-to-thread";
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await e.page.keyboard.press("Meta+KeyT");
  const draft = draftPanel(e.page);
  await expect(draft).toBeVisible({ timeout: UI_MS });
  await openColumn(e.page);
  await e.page.getByTestId("side-new-tab").click();
  await kindCard(e, "terminal").click();
  const before = await sideTabsOf(e.page);
  expect(before.map((x) => x.kind)).toEqual(["terminal"]);
  // A draft's terminal runs in the project root (no thread yet); it stays put through the promotion.
  const draftTerminal = await liveSideTerminal(e.page);
  expect((await terminals(e.page)).find((x) => x.terminalId === draftTerminal)?.threadId ?? null).toBeNull();
  await screenshot(e.page, t, "draft-with-terminal");

  await draft.getByTestId("composer-input").fill("echo promote");
  await draft.getByTestId("composer-send").click();
  const threadPanel = e.page.locator('[data-testid="chat-panel"][data-panel-kind="thread"]');
  await expect(threadPanel).toHaveCount(1, { timeout: UI_MS });
  await expect(threadPanel.getByTestId("message-assistant")).toHaveText("You said: echo promote", { timeout: UI_MS });
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual(before);
  expect(await liveSideTerminal(e.page)).toBe(draftTerminal);
  expect((await terminals(e.page)).map((x) => x.terminalId)).toEqual([draftTerminal]);
  await screenshot(e.page, t, "promoted");
  evidence(t, { tabId: before[0]!.id, kept: true, terminalKept: true });
});

test("side-tabs-worktree-draft", async () => {
  const t = "side-tabs-worktree-draft";
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await newChatIn(e.page, e.projectId);
  await e.page.getByTestId("new-chat-menu").click();
  await e.page.getByTestId("new-chat-worktree").click();
  const draft = draftPanel(e.page);
  await expect(draft.getByTestId("composer-worktree-toggle")).toHaveAttribute("aria-pressed", "true", { timeout: UI_MS });
  await openColumn(e.page);
  await e.page.getByTestId("side-new-tab").click();
  const card = kindCard(e, "terminal");
  await expect(card).toHaveAttribute("aria-disabled", "true");
  await expect(card).toContainText(WORKTREE_PENDING_NOTE);
  // A disabled card does nothing (forced: Playwright waits forever to click an aria-disabled control).
  await card.click({ force: true });
  expect((await sideTabsOf(e.page)).map((x) => x.kind)).toEqual(["new"]);
  await screenshot(e.page, t, "disabled");

  await draft.getByTestId("composer-input").fill("echo worktree first");
  await draft.getByTestId("composer-send").click();
  await expect(e.page.locator('[data-testid="chat-panel"][data-panel-kind="thread"]')).toHaveCount(1, { timeout: UI_MS });
  await expect(kindCard(e, "terminal")).toHaveAttribute("aria-disabled", "false", { timeout: UI_MS });
  await expect(kindCard(e, "terminal")).not.toContainText(WORKTREE_PENDING_NOTE);
  await screenshot(e.page, t, "enabled");
  evidence(t, { disabledBefore: true, enabledAfter: true });
});

test("side-tabs-shared-across-panels", async () => {
  const t = "side-tabs-shared-across-panels";
  const e = await setupP10(tr);
  const { a } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  await e.page.getByTestId("side-new-tab").click();
  await kindCard(e, "terminal").click();
  await e.page.getByTestId("side-new-tab").click();
  const set = await sideTabsOf(e.page);
  expect(set.map((x) => x.kind)).toEqual(["terminal", "new"]);

  // The app keeps one dock panel per thread (a restored layout prunes duplicates), so a
  // cmd-click on A's row focuses its panel: still one panel, one shared set.
  await e.page.getByTestId("thread-row").filter({ hasText: "chat-a" }).first().click({ modifiers: ["Meta"] });
  await expect(threadPanelOf(e.page, a.id)).toHaveCount(1);
  expect(await sideTabsOf(e.page)).toEqual(set);

  // Closing A's dock panel changes nothing in its set: reopening the chat shows the same tabs.
  const dockTabs = await tabCount(e.page);
  await e.page.getByTestId("composer-input").first().focus();
  await e.page.keyboard.press("Meta+KeyW");
  await expect.poll(() => tabCount(e.page), { timeout: UI_MS }).toBe(dockTabs - 1);
  await expect(threadPanelOf(e.page, a.id)).toHaveCount(0);
  await openThreadPanel(e.page, a);
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual(set);
  await screenshot(e.page, t, "set-kept");
  evidence(t, { panelsForA: 1, set: set.length, keptAfterClose: true });
});

test("side-tabs-keys", async () => {
  const t = "side-tabs-keys";
  const e = await setupP10(tr);
  const { a } = await twoChats(e);
  const panel = await openThreadPanel(e.page, a);
  await openColumn(e.page);
  await e.page.getByTestId("side-new-tab").click(); // focus is now inside the column
  const dockBefore = await tabCount(e.page);
  expect(await sideTabsOf(e.page)).toHaveLength(1);

  await e.page.keyboard.press("Meta+KeyT");
  await expect.poll(async () => (await sideTabsOf(e.page)).length, { timeout: UI_MS }).toBe(2);
  expect(await tabCount(e.page)).toBe(dockBefore);
  await screenshot(e.page, t, "column-t");
  await e.page.keyboard.press("Meta+KeyW");
  await expect.poll(async () => (await sideTabsOf(e.page)).length, { timeout: UI_MS }).toBe(1);
  expect(await tabCount(e.page)).toBe(dockBefore);
  // Focus stayed in the column, so a second close still routes there.
  await e.page.keyboard.press("Meta+KeyW");
  await expect.poll(async () => (await sideTabsOf(e.page)).length, { timeout: UI_MS }).toBe(0);
  expect(await tabCount(e.page)).toBe(dockBefore);
  await e.page.getByTestId("side-new-tab").click();
  await screenshot(e.page, t, "column-w");

  // Focus in the composer: both keys are the dock's. ⌘T opens a draft (which the column then follows).
  await panel.getByTestId("composer-input").focus();
  await e.page.keyboard.press("Meta+KeyT");
  await expect.poll(() => tabCount(e.page), { timeout: UI_MS }).toBe(dockBefore + 1);
  expect(await sideTabsOf(e.page)).toEqual([]);
  await e.page.keyboard.press("Meta+KeyW");
  await expect.poll(() => tabCount(e.page), { timeout: UI_MS }).toBe(dockBefore);
  await expect.poll(async () => (await sideTabsOf(e.page)).length, { timeout: UI_MS }).toBe(1);
  await screenshot(e.page, t, "dock-keys");
  evidence(t, { dockBefore, columnRouted: true, dockRouted: true });
});

test("side-tabs-closed-column-mounts-nothing", async () => {
  const t = "side-tabs-closed-column-mounts-nothing";
  const e = await setupP10(tr);
  const { a } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  await e.page.getByTestId("side-new-tab").click();
  await kindCard(e, "terminal").click();
  await expect(e.page.getByTestId("side-terminal")).toHaveCount(1);
  const set = await sideTabsOf(e.page);

  await e.page.getByTestId("toggle-side-panel").click();
  await settled(e.page);
  await expect(e.page.getByTestId("side-panel")).toHaveAttribute("data-open", "false");
  for (const id of ["side-tab", "side-terminal", "side-new-tab-page", "side-new-tab", "side-empty"]) {
    await expect(e.page.getByTestId(id), `${id} while closed`).toHaveCount(0);
  }
  await screenshot(e.page, t, "closed");
  await e.page.getByTestId("toggle-side-panel").click();
  await settled(e.page);
  expect(await sideTabsOf(e.page)).toEqual(set);
  await expect(e.page.getByTestId("side-terminal")).toHaveCount(1);
  evidence(t, { mountedWhileClosed: 0, restoredOnOpen: true });
});

test("side-tabs-rekey-while-closed", async () => {
  const t = "side-tabs-rekey-while-closed";
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await e.page.keyboard.press("Meta+KeyT");
  const draft = draftPanel(e.page);
  await expect(draft).toBeVisible({ timeout: UI_MS });
  await openColumn(e.page);
  await e.page.getByTestId("side-new-tab").click();
  await kindCard(e, "terminal").click();
  const before = await sideTabsOf(e.page);
  await e.page.getByTestId("toggle-side-panel").click();
  await settled(e.page);
  await expect(e.page.getByTestId("side-tab")).toHaveCount(0);

  await draft.getByTestId("composer-input").fill("echo rekey closed");
  await draft.getByTestId("composer-send").click();
  const threadPanel = e.page.locator('[data-testid="chat-panel"][data-panel-kind="thread"]');
  await expect(threadPanel.getByTestId("message-assistant")).toHaveText("You said: echo rekey closed", { timeout: UI_MS });
  await openColumn(e.page);
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual(before);
  await screenshot(e.page, t, "reopened");
  evidence(t, { tabId: before[0]!.id, keptThroughPromotion: true });
});

test("side-tabs-draft-closed-unsent", async () => {
  const t = "side-tabs-draft-closed-unsent";
  const e = await setupP10(tr);
  // One chat only: with a second one open, dockview itself may activate that chat when the draft closes.
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const a = await threadOf(e.page, e.projectId, "chat-a");
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  await e.page.getByTestId("side-new-tab").click();
  await kindCard(e, "terminal").click();
  const terminalA = await liveSideTerminal(e.page);
  const setA = await sideTabsOf(e.page);

  // A is open; a board becomes active, then a draft opens and closes unsent: the board is the
  // active panel again, and the column must still follow A (not fall to the empty state).
  // Out of the column first: with A's terminal focused, cmd-T would open a column tab.
  await threadPanelOf(e.page, a.id).getByTestId("composer-input").focus();
  await e.page.keyboard.press("Meta+KeyB");
  await expect(e.page.getByTestId("board-panel").first()).toBeVisible({ timeout: UI_MS });
  await e.page.keyboard.press("Meta+KeyT");
  const draft = draftPanel(e.page);
  await expect(draft).toBeVisible({ timeout: UI_MS });
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual([]);
  // The draft gets a terminal of its own: closing the draft unsent must end its PTY (Task 3).
  await kindCard(e, "terminal").click();
  await expect(e.page.getByTestId("side-tab")).toHaveCount(1);
  const draftTerminal = await liveSideTerminal(e.page);
  expect(new Set((await terminals(e.page)).map((x) => x.terminalId))).toEqual(new Set([terminalA, draftTerminal]));
  await draft.getByTestId("composer-input").focus();
  const dockBefore = await tabCount(e.page);
  await e.page.keyboard.press("Meta+KeyW");
  await expect.poll(() => tabCount(e.page), { timeout: UI_MS }).toBe(dockBefore - 1);
  await expect(e.page.getByTestId("side-empty")).toHaveCount(0);
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual(setA);
  await expect.poll(async () => (await terminals(e.page)).map((x) => x.terminalId), { timeout: UI_MS }).toEqual([terminalA]);
  expect(await liveSideTerminal(e.page)).toBe(terminalA);
  await screenshot(e.page, t, "back-on-a");
  evidence(t, { followsLastChat: true, setA: setA.length, draftTerminalEnded: true });
});

test("side-tabs-last-chat-panel-closed", async () => {
  const t = "side-tabs-last-chat-panel-closed";
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const a = await threadOf(e.page, e.projectId, "chat-a");
  const panel = await openThreadPanel(e.page, a);
  await openColumn(e.page);
  await e.page.getByTestId("side-new-tab").click();
  await kindCard(e, "terminal").click();
  const set = await sideTabsOf(e.page);
  await panel.getByTestId("composer-input").focus();
  await e.page.keyboard.press("Meta+KeyW");
  await expect(threadPanelOf(e.page, a.id)).toHaveCount(0);
  await expect.poll(() => tabCount(e.page), { timeout: UI_MS }).toBe(0);
  // No chat is open: the empty state, and no tab of the closed chat (nothing to add PTYs to).
  await expect(e.page.getByTestId("side-empty")).toHaveText(SIDE_EMPTY_COPY, { timeout: UI_MS });
  expect(await sideTabsOf(e.page)).toEqual([]);
  await expect(e.page.getByTestId("side-new-tab")).toHaveCount(0);
  await e.page.getByTestId("side-panel").focus();
  const ptysBefore = (await terminals(e.page)).length;
  await e.page.keyboard.press("Meta+KeyT");
  await settled(e.page);
  expect(await sideTabsOf(e.page)).toEqual([]);
  expect((await terminals(e.page)).length).toBe(ptysBefore);
  await screenshot(e.page, t, "dock-empty");
  // The set was kept in memory: reopening the chat shows its tabs again.
  await openThreadPanel(e.page, a);
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual(set);
  evidence(t, { emptyWhenNoChatOpen: true, keptForReopen: true });
});

// ---------------------------------------------------------------- Task 2 carry-overs

test("side-tabs-arrow-keys", async () => {
  const t = "side-tabs-arrow-keys";
  const e = await setupP10(tr);
  const { a } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  for (let i = 0; i < 3; i++) await e.page.getByTestId("side-new-tab").click();
  const ids = (await sideTabsOf(e.page)).map((x) => x.id);
  expect(ids).toHaveLength(3);
  const selected = async () => (await sideTabsOf(e.page)).findIndex((x) => x.selected);
  const focused = () => e.page.evaluate(() => document.activeElement?.getAttribute("data-tab-id") ?? null);
  await e.page.getByTestId("side-tab").nth(2).focus();

  // Arrows wrap, Home and End jump; the selected tab takes the focus each time.
  const steps: { key: string; want: number }[] = [
    { key: "ArrowRight", want: 0 },
    { key: "ArrowLeft", want: 2 },
    { key: "ArrowLeft", want: 1 },
    { key: "Home", want: 0 },
    { key: "End", want: 2 },
    { key: "ArrowLeft", want: 1 },
  ];
  for (const s of steps) {
    await e.page.keyboard.press(s.key);
    await expect.poll(selected, { timeout: UI_MS }).toBe(s.want);
    expect(await focused(), `focus after ${s.key}`).toBe(ids[s.want]);
  }
  await screenshot(e.page, t, "after-arrows");

  // On a tab's close button the same keys move nothing.
  await e.page.getByTestId("side-tab-close").nth(1).focus();
  for (const key of ["ArrowLeft", "ArrowRight", "Home", "End"]) {
    await e.page.keyboard.press(key);
    expect(await selected(), `selection after ${key} on a close button`).toBe(1);
    expect(
      await e.page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? null),
      `focus after ${key} on a close button`,
    ).toBe("side-tab-close");
  }
  evidence(t, { tabs: ids.length, steps: steps.map((s) => s.key), closeButtonKeysIgnored: true });
});

test("side-tabs-worktree-fallback-enables", async () => {
  const t = "side-tabs-worktree-fallback-enables";
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await newChatIn(e.page, e.projectId);
  await e.page.getByTestId("new-chat-menu").click();
  await e.page.getByTestId("new-chat-worktree").click();
  const draft = draftPanel(e.page);
  await expect(draft.getByTestId("composer-worktree-toggle")).toHaveAttribute("aria-pressed", "true", { timeout: UI_MS });
  await openColumn(e.page);
  await e.page.getByTestId("side-new-tab").click();
  await expect(kindCard(e, "terminal")).toHaveAttribute("aria-disabled", "true");
  const set = await sideTabsOf(e.page);

  // The first message goes, then the worktree chat stops being the active panel: a board, then a
  // second draft. The column reaches the worktree chat again only through its recent-chats fallback.
  await draft.getByTestId("composer-input").fill("echo worktree fallback");
  await draft.getByTestId("composer-send").click();
  await e.page.keyboard.press("Meta+KeyB");
  await expect(e.page.getByTestId("board-panel").first()).toBeVisible({ timeout: UI_MS });
  await e.page.keyboard.press("Meta+KeyT");
  const second = draftPanel(e.page);
  await expect(second).toBeVisible({ timeout: UI_MS });
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual([]);
  // The hidden worktree panel became its thread (only a visible panel is in the DOM: read its tab).
  let threadId: string | undefined;
  await expect.poll(() => (threadId = threadIdsTitled(e.dataDir, "echo worktree fallback").at(-1)) !== undefined, { timeout: UI_MS }).toBe(true);
  await expect(tabOf(e.page, threadId!)).toHaveCount(1, { timeout: UI_MS });
  const dockBefore = await tabCount(e.page);
  await second.getByTestId("composer-input").focus();
  await e.page.keyboard.press("Meta+KeyW");
  await expect.poll(() => tabCount(e.page), { timeout: UI_MS }).toBe(dockBefore - 1);
  // The board is active again: the column follows the worktree chat through the fallback alone.
  await expect(activeTab(e.page)).toHaveAttribute("data-kind", "board");
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual(set);
  await expect(kindCard(e, "terminal")).toHaveAttribute("aria-disabled", "false", { timeout: UI_MS });
  await expect(kindCard(e, "terminal")).not.toContainText(WORKTREE_PENDING_NOTE);
  await screenshot(e.page, t, "enabled-via-fallback");
  evidence(t, { enabledAfterFallback: true });
});

// ---------------------------------------------------------------- Task 3: terminal tabs

/** Opens a terminal tab in the column's chat (from the launcher, else through "+") and waits for it. */
async function openTerminalTab(e: P10Env): Promise<string> {
  if ((await e.page.getByTestId("side-new-tab-page").count()) === 0) await e.page.getByTestId("side-new-tab").click();
  await kindCard(e, "terminal").click();
  const id = await liveSideTerminal(e.page);
  await waitForPrompt(sideTerminal(e.page));
  return id;
}

/** Runs `echo "CWD:$(pwd -P):END"` in the column's terminal and returns the path it printed. */
async function printedCwd(e: P10Env, expected: string): Promise<string> {
  const view = sideTerminal(e.page);
  await run(view, 'echo "CWD:$(pwd -P):END"');
  const marker = `CWD:${expected}:END`;
  await expect.poll(async () => (await joinedRows(view)).includes(marker), { timeout: UI_MS }).toBe(true);
  return expected;
}

test("side-terminal-cwd", async () => {
  const t = "side-terminal-cwd";
  const e = await setupP10(tr);
  const { a } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  await openTerminalTab(e);
  const root = realpathSync(e.repo);
  await printedCwd(e, root);
  await screenshot(e.page, t, "root-checkout");

  // A worktree chat's terminal runs in its worktree.
  const created = await createWorktreeChatRpc(e.page, e.projectId, "wt-side");
  if (!created.ok) throw new Error(`worktree chat not created: ${created.tag}`);
  await openThreadPanel(e.page, { id: created.id, title: "wt-side" });
  const row = worktreeOfThread(e.dataDir, created.id);
  expect(row, "the worktree chat's worktree").toBeDefined();
  const wt = realpathSync(row!.path);
  expect(wt).not.toBe(root);
  await openTerminalTab(e);
  await printedCwd(e, wt);
  await screenshot(e.page, t, "worktree");
  const servers = await terminals(e.page);
  expect(servers.map((x) => x.threadId).sort()).toEqual([a.id, created.id].sort());
  evidence(t, { rootCheckout: root, worktree: wt });
});

test("side-terminal-output-while-away", async () => {
  const t = "side-terminal-output-while-away";
  const e = await setupP10(tr);
  const { a, b } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  const id = await openTerminalTab(e);
  const doneDir = mkdtempSync(join(tmpdir(), "aftermath-p11-"));
  tr.cleanups.push(() => rmSync(doneDir, { recursive: true, force: true }));
  const done = join(doneDir, "ticks-done");
  await run(sideTerminal(e.page), `for i in 1 2 3; do echo tick-$i; sleep 1; done; : > '${done}'`);
  await openThreadPanel(e.page, b);
  // Away: A's terminal view is unmounted (B has no terminal tab), while its shell keeps writing.
  await expect(sideTerminal(e.page)).toHaveCount(0);
  await screenshot(e.page, t, "away-on-b");
  await expect.poll(() => existsSync(done), { timeout: UI_MS }).toBe(true);
  await expect(sideTerminal(e.page)).toHaveCount(0);

  await openThreadPanel(e.page, a);
  expect(await liveSideTerminal(e.page)).toBe(id);
  for (const line of ["tick-1", "tick-2", "tick-3"]) await waitForLine(sideTerminal(e.page), line);
  await screenshot(e.page, t, "back-on-a");
  evidence(t, { terminalId: id, unmountedWhileAway: true, ticksSeen: 3 });
});

test("side-terminal-close-ends-pty", async () => {
  const t = "side-terminal-close-ends-pty";
  const e = await setupP10(tr);
  const { a } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  const baseline = (await terminals(e.page)).length;
  const first = await openTerminalTab(e);
  const second = await openTerminalTab(e);
  expect(first).not.toBe(second);
  const opened = await terminals(e.page);
  expect(opened).toHaveLength(baseline + 2);
  const pids = opened.filter((x) => x.terminalId === first || x.terminalId === second).map((x) => x.pid);
  expect(pids).toHaveLength(2);
  await screenshot(e.page, t, "two-terminals");

  await e.page.getByTestId("side-tab-close").nth(1).click();
  await expect(e.page.getByTestId("side-tab")).toHaveCount(1);
  await e.page.getByTestId("side-tab-close").first().click();
  await expect(e.page.getByTestId("side-tab")).toHaveCount(0);
  await expect.poll(async () => (await terminals(e.page)).length, { timeout: UI_MS }).toBe(baseline);
  await waitPidsDead(pids, UI_MS);
  await screenshot(e.page, t, "closed");
  evidence(t, { baseline, opened: opened.length, after: baseline, shellsDead: pids.length });
});

test("side-terminal-survives-hide", async () => {
  const t = "side-terminal-survives-hide";
  const e = await setupP10(tr);
  const { a } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  const id = await openTerminalTab(e);
  await run(sideTerminal(e.page), "echo before-hide");
  await waitForLine(sideTerminal(e.page), "before-hide");

  await e.page.getByTestId("toggle-side-panel").click();
  await settled(e.page);
  await expect(e.page.getByTestId("side-panel")).toHaveAttribute("data-open", "false");
  await expect(sideTerminal(e.page)).toHaveCount(0);
  expect((await terminals(e.page)).map((x) => x.terminalId)).toEqual([id]);
  await screenshot(e.page, t, "hidden");

  await e.page.getByTestId("toggle-side-panel").click();
  await settled(e.page);
  expect(await liveSideTerminal(e.page)).toBe(id);
  await waitForLine(sideTerminal(e.page), "before-hide");
  await run(sideTerminal(e.page), "echo after-hide");
  await waitForLine(sideTerminal(e.page), "after-hide");
  await screenshot(e.page, t, "shown-again");
  evidence(t, { terminalId: id, sameIdAfterShow: true, liveAfterShow: true });
});

test("side-terminal-open-race", async () => {
  const t = "side-terminal-open-race";
  const e = await setupP10(tr);
  await installSocketHook(e.page);
  await connected(e.page);
  const { a, b } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  const baselineIds = new Set((await terminals(e.page)).map((x) => x.terminalId));
  const baseline = baselineIds.size;

  // 1. In flight: A's open has left for the server when B becomes the active chat.
  await armSwitchOnOpen(e.page, b.title);
  await kindCard(e, "terminal").click();
  await expect(threadPanelOf(e.page, b.id).getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  await expect.poll(async () => (await terminals(e.page)).length, { timeout: UI_MS }).toBe(baseline + 1);
  const landed = (await terminals(e.page)).find((x) => !baselineIds.has(x.terminalId))!;
  expect(landed.threadId, "the PTY runs for the chat that asked").toBe(a.id);
  // The answer arrived with no terminal view mounted (A's view was gone), and it landed anyway:
  // the client holds no open entry while the column is still on B.
  await expect.poll(async () => (await answerFacts(e.page)).viewsAtAnswer, { timeout: UI_MS }).toBe(0);
  await expect.poll(() => terminalOpening(e.page), { timeout: UI_MS }).toBe(0);
  // B has nothing: no tab, no terminal view.
  expect(await sideTabsOf(e.page)).toEqual([]);
  await expect(sideTerminal(e.page)).toHaveCount(0);
  await screenshot(e.page, t, "on-b-after-race");
  await openThreadPanel(e.page, a);
  expect(await liveSideTerminal(e.page), "A's tab holds the PTY opened in flight").toBe(landed.terminalId);
  expect(await terminals(e.page)).toHaveLength(baseline + 1);

  // 2. The same task: B's card and the switch to A before React renders B's terminal at all.
  await openThreadPanel(e.page, b);
  await e.page.evaluate((title) => {
    document.querySelector<HTMLElement>('[data-testid="side-kind-card"][data-kind="terminal"]')!.click();
    [...document.querySelectorAll<HTMLElement>('[data-testid="thread-row"]')]
      .find((r) => (r.textContent ?? "").includes(title))!
      .click();
  }, a.title);
  await expect(threadPanelOf(e.page, a.id).getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  expect(await liveSideTerminal(e.page)).toBe(landed.terminalId);
  await openThreadPanel(e.page, b);
  const bTerminal = await liveSideTerminal(e.page);
  const all = await terminals(e.page);
  expect(all).toHaveLength(baseline + 2);
  expect(all.find((x) => x.terminalId === bTerminal)?.threadId).toBe(b.id);
  expect(all.find((x) => x.terminalId === landed.terminalId)?.threadId).toBe(a.id);
  await screenshot(e.page, t, "b-own-terminal");
  evidence(t, { baseline, inFlight: { threadIsA: true, bHadNone: true }, sameTask: { threadIsB: true }, serverCount: all.length });
});

test("side-terminal-survives-respawn", async () => {
  const t = "side-terminal-survives-respawn";
  test.setTimeout(RESPAWN_TEST_MS);
  const e = await setupP10(tr);
  const logs: string[] = [];
  e.page.on("console", (m) => logs.push(m.text()));
  await installSocketHook(e.page);
  await connected(e.page);
  const { a } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  const first = await openTerminalTab(e);

  // A socket drop loses the answer to a second open: on reconnect the open's stray sweep closes
  // the PTY that answer named, and must spare the first tab's terminal (a column terminal).
  await armDropOnOpen(e.page);
  await e.page.getByTestId("side-new-tab").click();
  await kindCard(e, "terminal").click();
  const second = await liveSideTerminal(e.page, RESPAWN_MS);
  expect(second).not.toBe(first);
  await expect.poll(async () => (await terminals(e.page)).map((x) => x.terminalId).sort(), { timeout: UI_MS }).toEqual([first, second].sort());
  const strays = logs.filter((l) => l.includes("terminal strays closed:"));
  expect(strays, "the sweep ran and closed only the lost open's PTY").toEqual(["[aftermath] terminal strays closed: 1"]);
  await e.page.getByTestId("side-tab").first().click();
  expect(await liveSideTerminal(e.page)).toBe(first);
  await run(sideTerminal(e.page), "echo after-drop");
  await waitForLine(sideTerminal(e.page), "after-drop");
  await screenshot(e.page, t, "after-drop");

  // A server respawn ends every PTY: the tabs stay, showing the exited state; a new tab opens a fresh one.
  process.kill(await serverPid(e.page));
  const banner = e.page.getByTestId("connection-banner");
  await expect(banner).toBeVisible({ timeout: RESPAWN_MS });
  await expect(banner).toHaveCount(0, { timeout: RESPAWN_MS });
  await expect(sideTerminal(e.page).getByTestId("terminal-exited")).toBeVisible({ timeout: UI_MS });
  await expect(sideTerminal(e.page)).toHaveAttribute("data-terminal-id", first);
  expect((await sideTabsOf(e.page)).map((x) => x.kind)).toEqual(["terminal", "terminal"]);
  const fresh = await openTerminalTab(e);
  expect((await terminals(e.page)).map((x) => x.terminalId)).toEqual([fresh]);
  await screenshot(e.page, t, "after-respawn");
  evidence(t, { first, second, strayLines: strays.length, survivedSweep: true, exitedAfterRespawn: true });
});

// ---------------------------------------------------------------- Task 3 fix round 1

test("side-terminal-close-mid-open", async () => {
  const t = "side-terminal-close-mid-open";
  const e = await setupP10(tr);
  await installSocketHook(e.page);
  await connected(e.page);
  const { a } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  const baselineIds = (await terminals(e.page)).map((x) => x.terminalId).sort();

  // 1. The tab closes while its open is in flight: the PTY the server opens is closed on arrival.
  await armClickOnOpen(e.page, '[data-testid="side-tab-close"]');
  await kindCard(e, "terminal").click();
  await expect(e.page.getByTestId("side-tab")).toHaveCount(0);
  await expect.poll(async () => (await answerFacts(e.page)).pid, { timeout: UI_MS }).not.toBeNull();
  const tabPid = (await answerFacts(e.page)).pid!;
  await expect.poll(async () => (await terminals(e.page)).map((x) => x.terminalId).sort(), { timeout: UI_MS }).toEqual(baselineIds);
  await waitPidsDead([tabPid], UI_MS);
  await screenshot(e.page, t, "tab-closed-mid-open");

  // 2. A draft closes unsent while its terminal's open is in flight.
  await threadPanelOf(e.page, a.id).getByTestId("composer-input").focus();
  await e.page.keyboard.press("Meta+KeyT");
  await expect(draftPanel(e.page)).toBeVisible({ timeout: UI_MS });
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual([]);
  await armClickOnOpen(e.page, '[data-testid="dock-tab"][data-active="true"] [data-testid="dock-tab-close"]');
  await kindCard(e, "terminal").click();
  await expect(draftPanel(e.page)).toHaveCount(0, { timeout: UI_MS });
  await expect.poll(async () => (await answerFacts(e.page)).pid, { timeout: UI_MS }).not.toBeNull();
  const draftPid = (await answerFacts(e.page)).pid!;
  await expect.poll(async () => (await terminals(e.page)).map((x) => x.terminalId).sort(), { timeout: UI_MS }).toEqual(baselineIds);
  await waitPidsDead([draftPid], UI_MS);
  expect(await sideTabsOf(e.page)).toEqual([]);
  await screenshot(e.page, t, "draft-closed-mid-open");
  evidence(t, { baseline: baselineIds.length, tabCase: { spawned: true, closed: true }, draftCase: { spawned: true, closed: true } });
});

test("side-terminal-failed-open-kept", async () => {
  const t = "side-terminal-failed-open-kept";
  const e = await setupP10(tr);
  await installSocketHook(e.page);
  await connected(e.page);
  const { a, b } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  // The project folder goes missing: an open fails with "Project folder is missing".
  const moved = `${e.repo}-moved`;
  renameSync(e.repo, moved);
  tr.cleanups.push(() => {
    if (existsSync(moved)) renameSync(moved, e.repo);
  });
  await countOpenSends(e.page);
  await kindCard(e, "terminal").click();
  await expect(sideTerminal(e.page)).toHaveAttribute("data-state", "failed", { timeout: UI_MS });
  await expect(e.page.getByTestId("terminal-failed")).toHaveText(FOLDER_MISSING_COPY);
  expect(await openSends(e.page)).toBe(1);

  // Away and back: the failure is still shown, and nothing was opened again.
  await openThreadPanel(e.page, b);
  await expect(sideTerminal(e.page)).toHaveCount(0);
  await openThreadPanel(e.page, a);
  await expect(sideTerminal(e.page)).toHaveAttribute("data-state", "failed");
  await expect(e.page.getByTestId("terminal-failed")).toHaveText(FOLDER_MISSING_COPY);
  expect(await openSends(e.page)).toBe(1);
  await screenshot(e.page, t, "failure-kept");

  // A retry is the owner's call: close the tab, open a new one (the folder is back by then).
  renameSync(moved, e.repo);
  await e.page.getByTestId("side-tab-close").click();
  const id = await openTerminalTab(e);
  expect(await openSends(e.page)).toBe(2);
  evidence(t, { failureKeptAcrossSwitch: true, opensBeforeRetry: 1, retryTerminal: id.length > 0 });
});

/** A live dock terminal (cmd-J from A's composer) and a column terminal running `sleep`; their ids and the side shell's pid. */
async function dockAndSideTerminals(page: Page, dataDir: string, kindCardOf: () => Locator, threadId: string) {
  await panelOfThread(page, threadId).getByTestId("composer-input").focus();
  const dockPanel = await openTerminalViaKey(page);
  const dockId = (await dockPanel.getAttribute("data-terminal-id"))!;
  // The new renderer restores the dock from the saved layout: wait until it holds the terminal.
  await waitForSavedLayout(dataDir, (row) => JSON.stringify(row.body).includes(dockId), RELOAD_MS);
  await openThreadPanelById(page, threadId);
  await openColumn(page);
  if ((await page.getByTestId("side-new-tab-page").count()) === 0) await page.getByTestId("side-new-tab").click();
  await kindCardOf().click();
  const sideId = await liveSideTerminal(page);
  await waitForPrompt(sideTerminal(page));
  await run(sideTerminal(page), "sleep 1000");
  const sidePid = (await terminals(page)).find((x) => x.terminalId === sideId)!.pid;
  return { dockId, sideId, sidePid };
}
const panelOfThread = (page: Page, threadId: string) => threadPanelOf(page, threadId);
async function openThreadPanelById(page: Page, threadId: string): Promise<void> {
  await page.locator(`[data-testid="dock-tab"][data-thread-id="${threadId}"]`).click();
  await expect(threadPanelOf(page, threadId).getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
}

/** After a new renderer: the dock terminal is re-adopted and live, the column's PTY is gone. */
async function expectOnlyDockTerminal(page: Page, ids: { dockId: string; sidePid: number }): Promise<void> {
  await expect.poll(async () => (await terminals(page)).map((x) => x.terminalId), { timeout: RELOAD_MS }).toEqual([ids.dockId]);
  await waitPidsDead([ids.sidePid], RELOAD_MS);
  const tab = page.locator(`[data-testid="dock-tab"][data-terminal-id="${ids.dockId}"]`);
  await expect(tab).toHaveCount(1, { timeout: RELOAD_MS });
  await tab.click();
  await expect(terminalPanel(page, ids.dockId)).toHaveAttribute("data-state", "live", { timeout: RELOAD_MS });
}

test("side-terminal-renderer-reload-no-orphan", async () => {
  const t = "side-terminal-renderer-reload-no-orphan";
  const e = await setupP10(tr);
  const { a } = await twoChats(e);
  await openThreadPanel(e.page, a);
  const ids = await dockAndSideTerminals(e.page, e.dataDir, () => kindCard(e, "terminal"), a.id);
  await screenshot(e.page, t, "before-reload");

  // A new renderer on the same server (a dev reload, a renderer crash): its column holds nothing.
  await e.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.reload());
  await connected(e.page);
  await expectOnlyDockTerminal(e.page, ids);
  await screenshot(e.page, t, "after-reload");
  evidence(t, { dockKept: true, sideShellDead: true, serverTerminals: 1 });
});

test("side-terminal-window-reopen-no-orphan", async () => {
  const t = "side-terminal-window-reopen-no-orphan";
  // The packaged probe: a hidden E2E app quits when its window closes, the probe stays in the Dock
  // like the owner's app (macOS), so close + `activate` is the real reopen path.
  const h = homeOf(tr);
  const launched = await launchApp({ SHELL: "/bin/zsh" }, { home: h.home, target: "packaged" });
  tr.apps.push(launched);
  await connected(launched.page);
  await expectProbeHidden(launched);
  await setWindowSize(launched.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const repo = repoOf(tr);
  const projectId = await addProjectRpc(launched.page, repo);
  const a = await threadOf(launched.page, projectId, "chat-a");
  await openThreadPanel(launched.page, a);
  const card = () => launched.page.locator('[data-testid="side-kind-card"][data-kind="terminal"]');
  const ids = await dockAndSideTerminals(launched.page, launched.dataDir, card, a.id);
  await screenshot(launched.page, t, "before-close");

  await launched.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
  await expect.poll(() => launched.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0);
  // The server and its PTYs outlive the window.
  expect(pidAlive(ids.sidePid), "the side shell while the window is closed").toBe(true);
  const reopened = launched.app.waitForEvent("window", { timeout: RELOAD_MS });
  await launched.app.evaluate(({ app }) => {
    app.emit("activate");
  });
  const page = await reopened;
  await connected(page);
  await expectProbeHidden({ ...launched, page });
  await expectOnlyDockTerminal(page, ids);
  await screenshot(page, t, "after-reopen");
  evidence(t, { path: "window close + activate (packaged probe)", dockKept: true, sideShellDead: true, serverTerminals: 1 });
});

// ---------------------------------------------------------------- Task 4: holds (fix round 1)

/** The two unseen-past-TTL tests wait out the server's detached TTL once: setup plus the wait. */
const PAST_TTL_TEST_MS = UNSEEN_PAST_TTL_MS + 90_000;
/** The hidden flood: 50 MB of `y` lines, far more than every ring and socket buffer on the way. */
const FLOOD_BYTES = 50_000_000;
/**
 * How long the flood may take to finish. The PTY itself is the bottleneck: node-pty alone, on an
 * idle M4 with no Aftermath in the way, takes 13.6 s for this flood (10 M reads of a few bytes);
 * under the 4-worker lane it took past the 30 s default test timeout (full run 3).
 */
const FLOOD_MS = 90_000;
/** The flood test: setup, the flood and the replay afterwards. */
const FLOOD_TEST_MS = FLOOD_MS + 60_000;

test("side-terminal-unseen-past-ttl", async () => {
  test.setTimeout(PAST_TTL_TEST_MS);
  const t = "side-terminal-unseen-past-ttl";
  const e = await setupP10(tr);
  const { a, b } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  const first = await openTerminalTab(e);
  await run(sideTerminal(e.page), "echo unseen-first");
  await waitForLine(sideTerminal(e.page), "unseen-first");
  const second = await openTerminalTab(e);
  // A dock terminal too: shown, then left in the background behind chat B's tab.
  await threadPanelOf(e.page, a.id).getByTestId("composer-input").focus();
  const dockPanel = await openTerminalViaKey(e.page);
  const dockId = (await dockPanel.getAttribute("data-terminal-id"))!;
  await waitForPrompt(dockPanel);
  await run(dockPanel, "echo dock-before");
  await waitForLine(dockPanel, "dock-before");
  // ⌘J again from inside it: a second dock terminal opens as a tab of the same group, so the
  // first one is a background dock tab from here on.
  const coverPanel = await openTerminalViaKey(e.page);
  const coverId = (await coverPanel.getAttribute("data-terminal-id"))!;
  await expect(dockPanel).not.toBeVisible();
  await openThreadPanel(e.page, b);
  // B has no column tab: A's two column views are unmounted.
  await expect(sideTerminal(e.page)).toHaveCount(0);
  expect(await sideHolds(e.page), "both column PTYs held while unseen").toBe(2);
  await screenshot(e.page, t, "unseen-on-b");

  await sleep(UNSEEN_PAST_TTL_MS);
  const alive = (await terminals(e.page)).map((x) => x.terminalId).sort();
  expect(alive, "every PTY outlived the detached TTL").toEqual([first, second, dockId, coverId].sort());

  // Back on A: the first (never shown since) column tab replays and its shell still answers.
  await openThreadPanel(e.page, a);
  await e.page.getByTestId("side-tab").first().click();
  expect(await liveSideTerminal(e.page)).toBe(first);
  await waitForLine(sideTerminal(e.page), "unseen-first");
  await run(sideTerminal(e.page), "echo unseen-back");
  await waitForLine(sideTerminal(e.page), "unseen-back");
  await screenshot(e.page, t, "first-tab-back");
  // And the dock terminal.
  await terminalTab(e.page, dockId).click();
  await expect(dockPanel).toHaveAttribute("data-state", "live", { timeout: UI_MS });
  await waitForLine(dockPanel, "dock-before");
  await run(dockPanel, "echo dock-back");
  await waitForLine(dockPanel, "dock-back");
  await screenshot(e.page, t, "dock-back");
  evidence(t, { unseenMs: UNSEEN_PAST_TTL_MS, columnTabsAlive: 2, dockTerminalAlive: true, holdsWhileUnseen: 2 });
});

test("side-terminal-flood-while-unseen", async () => {
  test.setTimeout(FLOOD_TEST_MS);
  const t = "side-terminal-flood-while-unseen";
  const e = await setupP10(tr);
  const { a } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  const flooder = await openTerminalTab(e);
  const doneDir = mkdtempSync(join(tmpdir(), "aftermath-p11-"));
  tr.cleanups.push(() => rmSync(doneDir, { recursive: true, force: true }));
  const done = join(doneDir, "flood-done");
  // The flood starts a moment after the command, once the tab is no longer shown.
  await run(sideTerminal(e.page), `sleep 2; yes | head -c ${FLOOD_BYTES}; : > '${done}'`);
  const quiet = await openTerminalTab(e);
  await expect(sideTerminal(e.page)).toHaveAttribute("data-terminal-id", quiet);
  const before = await receivedUnits(e.page, flooder);
  expect(before, "the received-output counter exists").toBeGreaterThanOrEqual(0);
  await expect.poll(() => existsSync(done), { timeout: FLOOD_MS }).toBe(true);
  const after = await receivedUnits(e.page, flooder);
  expect(after - before, "no byte of the unseen flood reached the renderer").toBe(0);
  expect(await sideHolds(e.page)).toBe(2);
  await screenshot(e.page, t, "flood-done-unseen");

  // Back to the flooder: its view replays the ring's tail and the shell answers.
  await e.page.getByTestId("side-tab").first().click();
  expect(await liveSideTerminal(e.page)).toBe(flooder);
  await run(sideTerminal(e.page), "echo after-flood");
  await waitForLine(sideTerminal(e.page), "after-flood");
  const pid = (await terminals(e.page)).find((x) => x.terminalId === flooder)?.pid;
  expect(pid !== undefined && pidAlive(pid), "the flooding shell is alive").toBe(true);
  await screenshot(e.page, t, "flooder-back");
  evidence(t, { floodBytes: FLOOD_BYTES, receivedWhileUnseen: after - before, receivedBefore: before, shellAnswered: true });
});

test("side-terminal-hold-released-on-exit", async () => {
  const t = "side-terminal-hold-released-on-exit";
  const e = await setupP10(tr);
  const { a } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  const exiting = await openTerminalTab(e);
  await run(sideTerminal(e.page), "sleep 2; exit");
  await openTerminalTab(e);
  // The unseen shell exits: its hold reports the exit and lets go by itself; the live tab stays held.
  await expect.poll(async () => (await terminals(e.page)).some((x) => x.terminalId === exiting), { timeout: UI_MS }).toBe(false);
  await expect.poll(() => sideHolds(e.page), { timeout: UI_MS }).toBe(1);
  await e.page.getByTestId("side-tab").first().click();
  await expect(sideTerminal(e.page)).toHaveAttribute("data-state", "exited", { timeout: UI_MS });
  await screenshot(e.page, t, "exited-tab");
  // Closing both tabs drops every hold.
  await e.page.getByTestId("side-tab-close").first().click();
  await e.page.getByTestId("side-tab-close").first().click();
  await expect(e.page.getByTestId("side-tab")).toHaveCount(0);
  await expect.poll(() => sideHolds(e.page), { timeout: UI_MS }).toBe(0);
  evidence(t, { holdsAfterExit: 1, holdsAfterClose: 0 });
});

// ---------------------------------------------------------------- Task 4 fix round 2: the handle never covers the dock

/** Enough turns that the chat scrolls several viewports. */
const SCROLL_CHAT_TURNS = 60;
/** A wheel notch's travel, and the least the chat must move for it to count as scrolled. */
const WHEEL_DY_PX = 400;
const SCROLLED_MIN_PX = 50;
/** The macOS overlay scrollbar's strip: the reach of the old handle over the dock. */
const DOCK_EDGE_STRIP_PX = 12;
/** The handle's hit zone (`side-panel.tsx` HANDLE_HIT_PX, the audit's minimum target). */
const HANDLE_HIT_PX = 24;
/** How far inside (or past) the zone's right edge a probe presses: inside the terminal's 8 px padding. */
const HANDLE_OVERLAP_PROBE_PX = 4;
/** The resize probe's drag. */
const RESIZE_PROBE_DRAG_PX = 40;

test("side-panel-handle-leaves-chat-scrollbar", async () => {
  const t = "side-panel-handle-leaves-chat-scrollbar";
  const e0 = await setupP10(tr);
  await closeApp(tr, e0);
  const { threadId } = seedLongThread(e0.dataDir, { ...LONG_THREAD_SEED, turns: SCROLL_CHAT_TURNS, projectId: e0.projectId });
  const launched = await launchTracked(tr, e0.h);
  const e: P10Env = { ...e0, launched, app: launched.app, page: launched.page };
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await e.page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`).first().click();
  const chat = threadPanelOf(e.page, threadId);
  await expect(chat.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  await openColumn(e.page);
  // The chat's scroller: its tallest scrollable element, marked for the locator.
  await expect
    .poll(
      () =>
        chat.evaluate((root) => {
          let best: HTMLElement | null = null;
          for (const el of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
            if (el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) {
              if (best === null || el.scrollHeight > best.scrollHeight) best = el;
            }
          }
          best?.setAttribute("data-e2e-scroller", "");
          return best !== null;
        }),
      { timeout: UI_MS },
    )
    .toBe(true);
  const log = chat.locator("[data-e2e-scroller]");
  const columnWidth = await widthOf(panelOf(e));
  const columnX = await xOf(panelOf(e));
  const scrollTop = () => log.evaluate((el) => el.scrollTop);
  const room = await log.evaluate((el) => el.scrollHeight - el.clientHeight);
  expect(room, "the chat scrolls").toBeGreaterThan(WHEEL_DY_PX * 2);
  await log.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect.poll(async () => room - (await scrollTop()), { timeout: UI_MS }).toBeLessThan(SCROLLED_MIN_PX);

  // The chat's rightmost pixel column: in the strip the old handle covered, next to the column.
  const box = (await log.boundingBox())!;
  const x = box.x + box.width - 1;
  expect(columnX - x, "the chat's last pixel lies in the dock's edge strip").toBeLessThanOrEqual(DOCK_EDGE_STRIP_PX);
  const yMid = box.y + box.height / 2;
  const hit = await e.page.evaluate(
    ([px, py]) => {
      const el = document.elementFromPoint(px as number, py as number);
      return { inLog: el?.closest("[data-e2e-scroller]") != null, handle: el?.closest('[data-testid="side-panel-resize"]') != null };
    },
    [x, yMid],
  );
  expect(hit, "the chat, not the handle, is under its rightmost pixel").toEqual({ inLog: true, handle: false });

  // Wheel there: the chat scrolls up.
  await e.page.mouse.move(x, yMid);
  const beforeWheel = await scrollTop();
  await e.page.mouse.wheel(0, -WHEEL_DY_PX);
  await expect.poll(async () => beforeWheel - (await scrollTop()), { timeout: UI_MS }).toBeGreaterThan(SCROLLED_MIN_PX);
  const afterWheel = await scrollTop();

  // Drag the scrollbar's thumb there towards the top: the chat scrolls up, the column stays.
  const thumb = await log.evaluate((el) => (el.scrollTop + el.clientHeight / 2) / el.scrollHeight);
  await e.page.mouse.move(x, box.y + box.height * thumb);
  await e.page.mouse.down();
  await e.page.mouse.move(x, box.y + 4, { steps: 8 });
  await e.page.mouse.up();
  await settled(e.page);
  const afterDrag = await scrollTop();
  expect(afterWheel - afterDrag, "the scrollbar drag scrolled the chat up").toBeGreaterThan(SCROLLED_MIN_PX);
  expect(Math.abs((await widthOf(panelOf(e))) - columnWidth), "the column kept its width").toBeLessThanOrEqual(PX_TOLERANCE);
  await screenshot(e.page, t, "after-drag");

  // The column's side of the handle: a terminal tab's text starts where the 24 px zone ends; a
  // press in the zone's last 8 px (over the terminal's own padding) resizes, a press past it is xterm's.
  await openTerminalTab(e);
  const handleBox = (await e.page.getByTestId("side-panel-resize").boundingBox())!;
  expect(Math.abs(handleBox.width - HANDLE_HIT_PX)).toBeLessThanOrEqual(PX_TOLERANCE);
  const handleRight = handleBox.x + handleBox.width;
  const textX = await sideTerminal(e.page).locator(".xterm-screen").evaluate((el) => el.getBoundingClientRect().x);
  expect(Math.abs(textX - handleRight), "terminal text starts at the handle's edge").toBeLessThanOrEqual(PX_TOLERANCE);
  const termBox = (await sideTerminal(e.page).boundingBox())!;
  const yTerm = termBox.y + termBox.height / 2;
  const under = (px: number) =>
    e.page.evaluate(
      ([qx, qy]) => {
        const el = document.elementFromPoint(qx as number, qy as number);
        return { handle: el?.closest('[data-testid="side-panel-resize"]') != null, xterm: el?.closest(".xterm") != null };
      },
      [px, yTerm],
    );
  const overlapX = handleRight - HANDLE_OVERLAP_PROBE_PX;
  const pastX = handleRight + HANDLE_OVERLAP_PROBE_PX;
  expect(await under(overlapX), "the zone's last pixels are the handle's").toEqual({ handle: true, xterm: false });
  expect(await under(pastX), "past the zone is xterm").toEqual({ handle: false, xterm: true });
  // A drag from the overlap resizes the column.
  const widthBefore = await widthOf(panelOf(e));
  await e.page.mouse.move(overlapX, yTerm);
  await e.page.mouse.down();
  await e.page.mouse.move(overlapX - RESIZE_PROBE_DRAG_PX, yTerm, { steps: 6 });
  await e.page.mouse.up();
  await settled(e.page);
  const widthAfter = await widthOf(panelOf(e));
  expect(widthAfter - widthBefore, "a drag from the overlap widened the column").toBeGreaterThanOrEqual(RESIZE_PROBE_DRAG_PX - PX_TOLERANCE);
  // A click past the zone lands in xterm: the keyboard goes to the shell.
  await e.page.getByTestId("side-tab").first().focus();
  await e.page.mouse.click(pastX, yTerm);
  await expect.poll(() => e.page.evaluate(() => document.activeElement?.closest(".xterm") != null), { timeout: UI_MS }).toBe(true);
  await screenshot(e.page, t, "terminal-past-handle");
  evidence(t, { thumbAt: thumb, columnWidth, chatRightPx: x, columnLeftPx: columnX, room, scrollTop: { bottom: beforeWheel, afterWheel, afterDrag }, hit, terminalTextOffsetPx: textX - columnX, handleRightPx: handleRight, resize: { widthBefore, widthAfter } });
});

// ---------------------------------------------------------------- final review fix wave

/** `TERMINAL_MAX_OPEN` (`packages/contracts/src/terminal.ts`). */
const TERMINAL_MAX_OPEN = 16;
/** The size a filler PTY opens with. */
const FILLER_SIZE = { cols: 80, rows: 24 } as const;
const focusedTestId = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? (document.activeElement === document.body ? "body" : null));

test("side-tabs-mouse-close-keeps-keys", async () => {
  const t = "side-tabs-mouse-close-keeps-keys";
  const e = await setupP10(tr);
  const { a } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  for (let i = 0; i < 3; i++) await e.page.getByTestId("side-new-tab").click();
  const dockBefore = await tabCount(e.page);
  expect(await sideTabsOf(e.page)).toHaveLength(3);

  // A mouse close keeps the keyboard in the column: focus never drops to the body.
  await e.page.getByTestId("side-tab-close").nth(2).click();
  await expect.poll(async () => (await sideTabsOf(e.page)).length, { timeout: UI_MS }).toBe(2);
  await expect.poll(async () => (await focusFacts(e.page)).insideSidePanel, { timeout: UI_MS }).toBe(true);
  const focusAfterMouseClose = await focusedTestId(e.page);
  // So ⌘W closes the next column tab, never the chat's dock tab.
  await e.page.keyboard.press("Meta+KeyW");
  await expect.poll(async () => (await sideTabsOf(e.page)).length, { timeout: UI_MS }).toBe(1);
  expect(await tabCount(e.page)).toBe(dockBefore);
  await screenshot(e.page, t, "mouse-close-then-key");

  // Maximised, the dock is hidden and inert: ⌘T / ⌘W are the column's wherever focus is.
  await e.page.getByTestId("side-panel-maximise").click();
  await expect(panelOf(e)).toHaveAttribute("data-maximised", "true");
  await e.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  expect(await focusedTestId(e.page)).toBe("body");
  await e.page.keyboard.press("Meta+KeyT");
  await expect.poll(async () => (await sideTabsOf(e.page)).length, { timeout: UI_MS }).toBe(2);
  expect(await tabCount(e.page)).toBe(dockBefore);
  await e.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await e.page.keyboard.press("Meta+KeyW");
  await expect.poll(async () => (await sideTabsOf(e.page)).length, { timeout: UI_MS }).toBe(1);
  expect(await tabCount(e.page)).toBe(dockBefore);
  await screenshot(e.page, t, "maximised-keys");

  // Under a modal (the Spotlight) the maximised column takes no ⌘T / ⌘W, and the hidden dock neither.
  const columnBefore = (await sideTabsOf(e.page)).length;
  await openSpotlight(e.page);
  await e.page.keyboard.press("Meta+KeyT");
  await e.page.keyboard.press("Meta+KeyW");
  await settled(e.page);
  expect((await sideTabsOf(e.page)).length, "column tabs under the Spotlight").toBe(columnBefore);
  expect(await tabCount(e.page), "dock tabs under the Spotlight").toBe(dockBefore);
  await expect(e.page.getByTestId("spotlight")).toBeVisible();
  await screenshot(e.page, t, "maximised-under-spotlight");
  await e.page.keyboard.press("Escape");
  evidence(t, { dockBefore, focusAfterMouseClose, columnRoutedAfterMouseClose: true, maximisedRoutedFromBody: true, keysIgnoredUnderModal: true });
});

test("side-tabs-draft-worktree-locked", async () => {
  const t = "side-tabs-draft-worktree-locked";
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await newChatIn(e.page, e.projectId);
  await e.page.getByTestId("new-chat").click();
  const draft = draftPanel(e.page);
  const toggle = draft.getByTestId("composer-worktree-toggle");
  await expect(toggle).toHaveAttribute("aria-pressed", "false", { timeout: UI_MS });
  await expect(toggle).toHaveAttribute("aria-disabled", "false");
  await openColumn(e.page);
  await openTerminalTab(e);

  // A root-checkout shell runs in the column: the draft cannot turn into a worktree chat under it.
  await expect(toggle).toHaveAttribute("aria-disabled", "true", { timeout: UI_MS });
  await toggle.click({ force: true });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  // The click closed its tooltip: leave the toggle, then hover it again.
  await e.page.mouse.move(WIDE_WINDOW.width / 2, WIDE_WINDOW.height / 2);
  await e.page.keyboard.press("Escape");
  await toggle.hover();
  const tip = e.page.getByRole("tooltip").first();
  await expect(tip).toBeVisible({ timeout: UI_MS });
  const tipText = ((await tip.textContent()) ?? "").trim();
  expect(tipText).toContain("side panel");
  await screenshot(e.page, t, "locked");
  await e.page.keyboard.press("Escape");

  // Its terminal closed, the toggle works again.
  await e.page.getByTestId("side-tab-close").first().click();
  await expect(e.page.getByTestId("side-tab")).toHaveCount(0);
  await expect(toggle).toHaveAttribute("aria-disabled", "false", { timeout: UI_MS });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await screenshot(e.page, t, "unlocked");
  evidence(t, { lockedWhileTerminal: true, tooltip: tipText, unlockedAfterClose: true });
});

test("side-terminal-worktree-removal-offers-close", async () => {
  const t = "side-terminal-worktree-removal-offers-close";
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const created = await createWorktreeChatRpc(e.page, e.projectId, "wt-held");
  if (!created.ok) throw new Error(`worktree chat not created: ${created.tag}`);
  const thread = { id: created.id, title: "wt-held" };
  const row = worktreeOfThread(e.dataDir, created.id)!;
  let panel = await openThreadPanel(e.page, thread);
  await openColumn(e.page);
  const held = await openTerminalTab(e);
  // The chat's dock tab closes: the column terminal stays held, out of sight.
  await panel.getByTestId("composer-input").focus();
  await e.page.keyboard.press("Meta+KeyW");
  await expect(threadPanelOf(e.page, created.id)).toHaveCount(0);
  expect((await terminals(e.page)).map((x) => x.terminalId)).toContain(held);

  panel = await openThreadPanel(e.page, thread);
  await panel.getByTestId("chat-worktree-menu").click();
  await e.page.getByTestId("chat-worktree-remove").click();
  const dialog = e.page.getByTestId("chat-remove-confirm-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });

  // Under a modal dialog the side keys do nothing.
  const sidebarOpen = await sidebarOf(e).getAttribute("data-open");
  const columnOpen = await panelOf(e).getAttribute("data-open");
  await e.page.keyboard.press(TOGGLE_COMBOS.sidePanel);
  await e.page.keyboard.press(TOGGLE_COMBOS.sidebar);
  await settled(e.page);
  expect(await sidebarOf(e).getAttribute("data-open")).toBe(sidebarOpen);
  expect(await panelOf(e).getAttribute("data-open")).toBe(columnOpen);
  await expect(dialog).toBeVisible();
  await screenshot(e.page, t, "dialog-keys-ignored");

  await e.page.getByTestId("chat-remove-confirm-dialog-confirm").click();
  const note = panel.getByTestId("chat-worktree-note");
  await expect(note).toContainText("side panel", { timeout: UI_MS });
  const noteText = ((await note.textContent()) ?? "").trim();
  expect(existsSync(row.path), "refused: the folder stays").toBe(true);
  const offer = panel.getByTestId("chat-worktree-close-terminals");
  await expect(offer).toBeVisible();
  await screenshot(e.page, t, "refused-with-offer");
  await offer.click();
  await expect.poll(() => existsSync(row.path), { timeout: UI_MS }).toBe(false);
  await expect.poll(async () => (await terminals(e.page)).filter((x) => x.threadId === created.id).length, { timeout: UI_MS }).toBe(0);
  expect((await sideTabsOf(e.page)).map((x) => x.kind)).not.toContain("terminal");
  await screenshot(e.page, t, "removed");
  evidence(t, { held, refusal: noteText, folderRemoved: true, columnTerminalsClosed: true, sideKeysIgnoredUnderDialog: true });
});

/** `hup-$((6*7))` prints `hup-42`: the typed line never matches the printed one. */
const HUP_MARK_A = 6;
const HUP_MARK_B = 7;
const HUP_MARK = `hup-${HUP_MARK_A * HUP_MARK_B}`;

test("side-terminal-limit-offers-close", async () => {
  const t = "side-terminal-limit-offers-close";
  const e = await setupP10(tr);
  const { a, b } = await twoChats(e);
  const panelA = await openThreadPanel(e.page, a);
  await openColumn(e.page);
  // A's shells ignore the hangup, as a busy or trapping shell does: each close then takes the
  // server's kill grace, and the server still counts the shell toward the limit until it is gone
  // (full run 3: under load B's terminal reopened at the limit before A's shells had exited).
  const heldA: string[] = [];
  for (let i = 0; i < 2; i++) {
    heldA.push(await openTerminalTab(e));
    await run(sideTerminal(e.page), `trap '' HUP; echo "hup-$((${HUP_MARK_A}*${HUP_MARK_B}))"`);
    await waitForLine(sideTerminal(e.page), HUP_MARK);
  }
  // A's dock tab closes: its two column shells stay held, out of sight.
  await panelA.getByTestId("composer-input").focus();
  await e.page.keyboard.press("Meta+KeyW");
  await expect(threadPanelOf(e.page, a.id)).toHaveCount(0);
  // Every remaining slot is taken by shells nobody shows.
  const fill = TERMINAL_MAX_OPEN - (await terminals(e.page)).length;
  for (let i = 0; i < fill; i++) {
    const opened = await rawRpc(e.page, "OpenTerminal", { projectId: e.projectId, ...FILLER_SIZE });
    if (!opened.ok) throw new Error(`filler terminal ${i} failed: ${opened.tag}`);
  }
  expect(await terminals(e.page)).toHaveLength(TERMINAL_MAX_OPEN);

  await openThreadPanel(e.page, b);
  if ((await e.page.getByTestId("side-new-tab-page").count()) === 0) await e.page.getByTestId("side-new-tab").click();
  await kindCard(e, "terminal").click();
  await expect(sideTerminal(e.page)).toHaveAttribute("data-state", "failed", { timeout: UI_MS });
  await expect(e.page.getByTestId("terminal-failed")).toHaveText("Too many terminals open");
  const relief = e.page.getByTestId("terminal-limit-relief");
  await expect(relief).toBeVisible();
  const reliefText = ((await relief.textContent()) ?? "").trim();
  expect(reliefText).toContain(String(heldA.length));
  await screenshot(e.page, t, "limit-offer");
  await relief.click();
  // A's held shells end, and B's tab opens its terminal.
  const liveB = await liveSideTerminal(e.page);
  const ids = (await terminals(e.page)).map((x) => x.terminalId);
  for (const id of heldA) expect(ids).not.toContain(id);
  expect(ids).toContain(liveB);
  await screenshot(e.page, t, "freed");
  await openThreadPanel(e.page, a);
  expect((await sideTabsOf(e.page)).map((x) => x.kind)).not.toContain("terminal");
  evidence(t, { heldA, fill, relief: reliefText, liveB, closedChatTerminalsEnded: true });
});

test("side-panel-axe", async () => {
  const t = "side-panel-axe";
  const e = await setupP10(tr);
  const { a } = await twoChats(e);
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  const scan = async (state: string) => {
    const all = await axeViolations(e.page, ['[data-testid="side-panel"]']);
    const blocking = all.filter((v) => v.impact === "serious" || v.impact === "critical");
    expect(blocking, `axe on the column (${state})`).toEqual([]);
    return all;
  };
  const results: Record<string, unknown> = {};
  // The launcher (no tab yet): no tablist and no tabpanel role.
  await expect(e.page.getByTestId("side-new-tab-page")).toBeVisible({ timeout: UI_MS });
  await expect(panelOf(e).locator('[role="tablist"]')).toHaveCount(0);
  await expect(panelOf(e).locator('[role="tabpanel"]')).toHaveCount(0);
  results.launcher = await scan("launcher");

  // Two tabs, one a live terminal: only tabs inside the tablist; the panel is named by its tab.
  await openTerminalTab(e);
  await e.page.getByTestId("side-new-tab").click();
  await openTerminalTab(e);
  await expect(panelOf(e).locator('[role="tablist"] [data-testid="side-tab-close"]')).toHaveCount(0);
  const owned = await panelOf(e).locator('[role="tablist"]').evaluate((list) => Array.from(list.querySelectorAll("*")).filter((el) => el.matches("button, [role]") && el.getAttribute("role") !== "tab").length);
  expect(owned, "the tablist holds tabs only").toBe(0);
  const named = await panelOf(e).locator('[role="tabpanel"]').evaluate((p) => {
    const by = p.getAttribute("aria-labelledby");
    const tab = by === null ? null : document.getElementById(by);
    return { by, selected: tab?.getAttribute("aria-selected") ?? null, label: p.getAttribute("aria-label") };
  });
  expect(named.selected).toBe("true");
  expect(named.label).toBeNull();
  results.twoTabs = await scan("two tabs");
  await screenshot(e.page, t, "two-tabs");

  results.maximised = await (async () => {
    await e.page.getByTestId("side-panel-maximise").click();
    await expect(panelOf(e)).toHaveAttribute("data-maximised", "true");
    await settled(e.page);
    return scan("maximised");
  })();
  await screenshot(e.page, t, "maximised");
  await e.page.getByTestId("side-panel-maximise").click();

  // Delete on a focused tab closes it; the next tab takes the focus.
  const before = await sideTabsOf(e.page);
  await e.page.getByTestId("side-tab").first().focus();
  await e.page.keyboard.press("Delete");
  await expect.poll(async () => (await sideTabsOf(e.page)).length, { timeout: UI_MS }).toBe(before.length - 1);
  await expect.poll(async () => (await focusFacts(e.page)).insideSidePanel, { timeout: UI_MS }).toBe(true);
  await e.page.getByTestId("side-tab").first().focus();
  await e.page.keyboard.press("Backspace");
  await expect(e.page.getByTestId("side-tab")).toHaveCount(0, { timeout: UI_MS });
  evidence(t, { violations: results, tabsOnlyInTablist: true, tabpanelNamedBy: named.by, deleteCloses: true });
});

test("side-sidebar-key-keeps-focus", async () => {
  const t = "side-sidebar-key-keeps-focus";
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await e.page.getByTestId("new-chat").focus();
  await e.page.keyboard.press(TOGGLE_COMBOS.sidebar);
  await expectWidth(e, sidebarOf(e), 0);
  await expect.poll(() => focusedTestId(e.page), { timeout: UI_MS }).toBe("toggle-sidebar");
  await e.page.keyboard.press(TOGGLE_COMBOS.sidebar);
  await expectWidth(e, sidebarOf(e), SIDEBAR_WIDTH_PX);
  evidence(t, { focusAfterCollapse: "toggle-sidebar" });
});

test("side-panel-overlay-leaves-composer", async () => {
  const t = "side-panel-overlay-leaves-composer";
  const e = await setupP10(tr);
  await setWindowSize(e.app, WINDOW_MIN_WIDTH_PX, WIDE_WINDOW.height);
  await expect.poll(() => innerWidth(e.page), { timeout: UI_MS }).toBe(WINDOW_MIN_WIDTH_PX);
  const a = await threadOf(e.page, e.projectId, "overlay chat");
  const chat = await openThreadPanel(e.page, a);
  await expect(sidebarOf(e)).toHaveAttribute("data-open", "true");
  await openColumn(e.page);
  await expect(panelOf(e)).toHaveAttribute("data-overlay", "true");
  const column = (await panelOf(e).boundingBox())!;
  const chatBox = (await chat.boundingBox())!;
  // The chat ends where the column starts: its scrollbar edge and its composer stay uncovered.
  expect(chatBox.x + chatBox.width - column.x, "the chat's right edge is not under the column").toBeLessThanOrEqual(PX_TOLERANCE);
  expect(chatBox.width, "the dock keeps its floor").toBeGreaterThanOrEqual(OVERLAY_DOCK_FLOOR_PX - PX_TOLERANCE);
  // A disabled send (empty composer) takes no pointer events: type first, so the probe sees it.
  await chat.getByTestId("composer-input").fill("reach me");
  const send = chat.getByTestId("composer-send");
  const sendBox = (await send.boundingBox())!;
  const hit = await e.page.evaluate(
    ([x, y]) => document.elementFromPoint(x as number, y as number)?.closest('[data-testid="composer-send"]') != null,
    [sendBox.x + sendBox.width / 2, sendBox.y + sendBox.height / 2],
  );
  expect(hit, "the send button is reachable").toBe(true);
  const edgeHit = await e.page.evaluate(
    ([x, y]) => document.elementFromPoint(x as number, y as number)?.closest('[data-testid="chat-panel"]') != null,
    [chatBox.x + chatBox.width - 2, chatBox.y + chatBox.height / 2],
  );
  expect(edgeHit, "the chat's right edge (its scrollbar) is reachable").toBe(true);
  await screenshot(e.page, t, "overlay-with-chat");
  evidence(t, { windowWidth: WINDOW_MIN_WIDTH_PX, columnWidth: column.width, chatWidth: chatBox.width, sendReachable: hit, edgeReachable: edgeHit });
});

test("side-tabs-failed-terminal-keeps-worktree-toggle", async () => {
  const t = "side-tabs-failed-terminal-keeps-worktree-toggle";
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  // Every terminal slot is taken: the draft's column terminal cannot open.
  const fill = TERMINAL_MAX_OPEN - (await terminals(e.page)).length;
  for (let i = 0; i < fill; i++) {
    const opened = await rawRpc(e.page, "OpenTerminal", { projectId: e.projectId, ...FILLER_SIZE });
    if (!opened.ok) throw new Error(`filler terminal ${i} failed: ${opened.tag}`);
  }
  await newChatIn(e.page, e.projectId);
  await e.page.getByTestId("new-chat").click();
  const draft = draftPanel(e.page);
  const toggle = draft.getByTestId("composer-worktree-toggle");
  await expect(toggle).toHaveAttribute("aria-pressed", "false", { timeout: UI_MS });
  await openColumn(e.page);
  if ((await e.page.getByTestId("side-new-tab-page").count()) === 0) await e.page.getByTestId("side-new-tab").click();
  await kindCard(e, "terminal").click();
  await expect(sideTerminal(e.page)).toHaveAttribute("data-state", "failed", { timeout: UI_MS });
  // A failed open ran no shell anywhere: the toggle stays free.
  await expect(toggle).toHaveAttribute("aria-disabled", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await screenshot(e.page, t, "failed-tab-toggle-free");
  evidence(t, { fill, tabFailed: true, toggleLocked: false });
});

test("side-panel-overlay-drag-no-app-render", async () => {
  const t = "side-panel-overlay-drag-no-app-render";
  const e = await setupP10(tr);
  await setWindowSize(e.app, WINDOW_MIN_WIDTH_PX, WIDE_WINDOW.height);
  await expect.poll(() => innerWidth(e.page), { timeout: UI_MS }).toBe(WINDOW_MIN_WIDTH_PX);
  const a = await threadOf(e.page, e.projectId, "drag chat");
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  await expect(panelOf(e)).toHaveAttribute("data-overlay", "true");
  const insetVar = () => e.page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--side-dock-inset").trim());
  const before = await insetVar();
  // No app render: the main area's own attributes never change during the drag (React state
  // would rewrite its inline style); only the root's CSS variable moves.
  await e.page.evaluate(() => {
    const el = document.querySelector('[data-testid="main-dock"]')!;
    const w = window as unknown as { __e2eDockMutations: number };
    w.__e2eDockMutations = 0;
    new MutationObserver((records) => (w.__e2eDockMutations += records.length)).observe(el, { attributes: true });
  });
  const styleBefore = await e.page.getByTestId("main-dock").getAttribute("style");
  await dragHandle(e, DRAG_LEFT_PX / 5);
  await expect.poll(insetVar, { timeout: UI_MS }).toBe(`${RIGHT_WIDTH_MIN_PX}px`);
  const mutations = await e.page.evaluate(() => (window as unknown as { __e2eDockMutations: number }).__e2eDockMutations);
  expect(mutations, "main-dock attribute writes during the drag").toBe(0);
  expect(await e.page.getByTestId("main-dock").getAttribute("style")).toBe(styleBefore);
  const column = (await panelOf(e).boundingBox())!;
  const dock = (await e.page.getByTestId("dock").boundingBox())!;
  expect(Math.abs(dock.x + dock.width - column.x)).toBeLessThanOrEqual(PX_TOLERANCE);
  await screenshot(e.page, t, "after-drag");
  evidence(t, { insetBefore: before, insetAfter: `${RIGHT_WIDTH_MIN_PX}px`, mainDockMutations: mutations });
});

// ------------------------------------------------------------------ Tasks: the agent's task list

/** `TASKS_EMPTY_COPY` (apps/web/src/side/tasks/tasks-tab.tsx). */
const TASKS_EMPTY_COPY = "The agent hasn't made a task list in this chat yet.";
/** `STREAM_RELEASE_DELAY_MS` (apps/web/src/data/use-thread.ts): a hidden panel's stream is let go after this. */
const STREAM_RELEASE_DELAY_MS = 10_000;
/** The Tasks tests that run several turns or wait out a stream release: past the default 30 s. */
const TASKS_TEST_MS = 90_000;
/** The launcher's cards, in registry order (`SIDE_KINDS`, apps/web/src/side/side-kinds.tsx). */
const LAUNCHER_KINDS = ["terminal", "device", "tasks", "browser", "editor", "changes", "notes", "metrics"];

/** The Tasks view's rows as `status:text`, in order. */
const taskRows = (page: Page): Promise<string[]> =>
  page.getByTestId("side-task").evaluateAll((els) =>
    els.map((el) => `${el.getAttribute("data-status")}:${el.querySelector('[data-testid="side-task-text"]')?.textContent ?? ""}`),
  );

/** The tool rows' header lines of a chat panel. */
const toolRowTexts = (panel: Locator): Promise<string[]> => panel.getByTestId("tool-row").evaluateAll((els) => els.map((el) => el.textContent ?? ""));

test("side-tasks-launcher-empty", async () => {
  const t = "side-tasks-launcher-empty";
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const a = await threadOf(e.page, e.projectId, "tasks empty chat");
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  // The launcher lists every registered kind (Browser after Tasks, then Editor), Tasks enabled.
  await expect(e.page.getByTestId("side-new-tab-page")).toBeVisible({ timeout: UI_MS });
  const kinds = await e.page.getByTestId("side-kind-card").evaluateAll((els) => els.map((el) => el.getAttribute("data-kind")));
  expect(kinds).toEqual(LAUNCHER_KINDS);
  await expect(kindCard(e, "tasks")).toHaveAttribute("aria-disabled", "false");
  await expect(kindCard(e, "tasks")).toContainText("Tasks");
  await screenshot(e.page, t, "launcher");

  // A chat whose agent wrote no list: the card opens the tab on one plain sentence.
  await kindCard(e, "tasks").click();
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual([expect.objectContaining({ kind: "tasks", selected: true })]);
  await expect(e.page.getByTestId("side-tasks-empty")).toHaveText(TASKS_EMPTY_COPY);
  await expect(e.page.getByTestId("side-task")).toHaveCount(0);
  await screenshot(e.page, t, "empty");
  evidence(t, { launcherKinds: kinds, emptyCopy: TASKS_EMPTY_COPY });
});

test("side-tasks-auto-open-live", async () => {
  const t = "side-tasks-auto-open-live";
  test.setTimeout(TASKS_TEST_MS);
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const a = await threadOf(e.page, e.projectId, "tasks live chat");
  const panel = await openThreadPanel(e.page, a);
  await openColumn(e.page);
  // The owner looks at a New tab page; the agent's list must not take the column from it.
  await e.page.getByTestId("side-new-tab").click();
  await expect(e.page.getByTestId("side-new-tab-page")).toBeVisible({ timeout: UI_MS });
  const [newTab] = await sideTabsOf(e.page);

  // The first list, written while the turn runs, opens a Tasks tab in the background.
  await panel.getByTestId("composer-input").fill("todo-start");
  await panel.getByTestId("composer-input").press("Enter");
  await expect.poll(() => sideTabsOf(e.page), { timeout: TURN_MS }).toEqual([newTab, expect.objectContaining({ kind: "tasks", selected: false })]);
  await expect(e.page.getByTestId("side-new-tab-page")).toBeVisible();
  // Focus stays in the chat: nothing in the column took it.
  const focusInColumn = await e.page.evaluate(() => document.getElementById("side-panel")?.contains(document.activeElement) ?? false);
  expect(focusInColumn, "focus moved into the side panel").toBe(false);
  await expect(panel.getByTestId("composer-input")).toBeFocused();
  await screenshot(e.page, t, "background-tab");
  // The chat's tool row names the list's progress, not the bare tool name.
  await expect.poll(() => toolRowTexts(panel), { timeout: TURN_MS }).toEqual([expect.stringContaining("Updated tasks (0/3 done)")]);

  // The list: the running task by its activeForm, the rest pending.
  await e.page.locator('[data-testid="side-tab"][data-kind="tasks"]').click();
  await expect(e.page.getByTestId("side-tasks-count")).toHaveText("0 of 3 done", { timeout: UI_MS });
  expect(await taskRows(e.page)).toEqual(["in_progress:Reading the config", "pending:Write the parser", "pending:Run the tests"]);
  await expect(e.page.getByTestId("side-tasks-progress")).toHaveAttribute("aria-valuenow", "0");
  await screenshot(e.page, t, "list-start");

  // Live: the next calls update the mounted view in place (the same element, no remount).
  await e.page.getByTestId("side-tasks").evaluate((el) => el.setAttribute("data-e2e-mark", "kept"));
  // `todo-start` streams its text slowly (the list lands mid-turn): a send before it ends is ThreadBusy.
  // Every later send is an `rpcTurn`, which waits for its own turn's end.
  await expect(panel.getByTestId("turn-running")).toHaveCount(0, { timeout: TURN_MS });
  await rpcTurn(e.page, e.dataDir, a.id, "todo-step");
  await expect(e.page.getByTestId("side-tasks-count")).toHaveText("1 of 3 done", { timeout: UI_MS });
  expect(await taskRows(e.page)).toEqual(["completed:Read the config", "in_progress:Writing the parser", "pending:Run the tests"]);
  const done = e.page.locator('[data-testid="side-task"][data-status="completed"] [data-testid="side-task-text"]').first();
  expect(await done.evaluate((el) => getComputedStyle(el).textDecorationLine)).toBe("line-through");
  await screenshot(e.page, t, "list-step");
  await rpcTurn(e.page, e.dataDir, a.id, "todo-finish");
  await expect(e.page.getByTestId("side-tasks-count")).toHaveText("3 of 3 done", { timeout: UI_MS });
  expect(await taskRows(e.page)).toEqual(["completed:Read the config", "completed:Write the parser", "completed:Run the tests"]);
  await expect(e.page.getByTestId("side-tasks-progress")).toHaveAttribute("aria-valuenow", "3");
  await expect(e.page.getByTestId("side-tasks")).toHaveAttribute("data-e2e-mark", "kept");
  await expect.poll(() => e.page.getByTestId("side-tasks-progress-fill").evaluate((el) => el.style.width)).toBe("100%");
  await expect.poll(() => toolRowTexts(panel), { timeout: UI_MS }).toEqual([
    expect.stringContaining("Updated tasks (0/3 done)"),
    expect.stringContaining("Updated tasks (1/3 done)"),
    expect.stringContaining("Updated tasks (3/3 done)"),
  ]);
  await screenshot(e.page, t, "list-done");

  // Reduced motion: the bar's width moves with no transition (a duration rounded to nothing).
  await setReducedMotion(e.page, true);
  const reducedDuration = await e.page.getByTestId("side-tasks-progress-fill").evaluate((el) => getComputedStyle(el).transitionDuration);
  expect(Number.parseFloat(reducedDuration)).toBeLessThan(0.01);
  await setReducedMotion(e.page, false);

  // A malformed list (no row is a task) never wipes the list shown; its row keeps the bare name.
  await rpcTurn(e.page, e.dataDir, a.id, "todo-bad");
  await expect.poll(() => toolRowTexts(panel), { timeout: UI_MS }).toHaveLength(4);
  expect((await toolRowTexts(panel))[3]).toContain("TodoWrite");
  await expect(e.page.getByTestId("side-tasks-count")).toHaveText("3 of 3 done");
  expect(await taskRows(e.page)).toEqual(["completed:Read the config", "completed:Write the parser", "completed:Run the tests"]);
  // `todos: []` is a deliberate clear: the empty state.
  await rpcTurn(e.page, e.dataDir, a.id, "todo-clear");
  await expect(e.page.getByTestId("side-tasks-empty")).toHaveText(TASKS_EMPTY_COPY, { timeout: UI_MS });
  await expect.poll(async () => (await toolRowTexts(panel)).at(-1), { timeout: UI_MS }).toContain("Updated tasks (0/0 done)");
  await screenshot(e.page, t, "cleared");

  // A Tasks tab the owner closed stays closed: a later list in this session opens nothing.
  await e.page.locator('[data-testid="side-tab-close"]').nth(1).click();
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual([expect.objectContaining({ kind: "new" })]);
  await rpcTurn(e.page, e.dataDir, a.id, "todo-start");
  // Only list rows are counted: nothing else (a grouped command) may shift the tally.
  const listRows = async () => (await toolRowTexts(panel)).filter((x) => x.includes("tasks (") || x.includes("TodoWrite"));
  await expect.poll(listRows, { timeout: UI_MS }).toHaveLength(6);
  expect((await sideTabsOf(e.page)).map((x) => x.kind)).toEqual(["new"]);
  evidence(t, { background: true, focusInColumn, counts: ["0 of 3 done", "1 of 3 done", "3 of 3 done"], reducedDuration, malformedKept: true, clearEmpties: true, closedStaysClosed: true });
});

test("side-tasks-open-for-own-chat", async () => {
  const t = "side-tasks-open-for-own-chat";
  test.setTimeout(TASKS_TEST_MS);
  const e = await setupP10(tr);
  const { a, b } = await twoChats(e);
  // B is in focus; A's hidden panel has let its stream go (`STREAM_RELEASE_DELAY_MS`, use-thread.ts)
  // before A's agent writes a list, so the tab can only open from A's catch-up when A is shown.
  await sleep(STREAM_RELEASE_DELAY_MS + 1_000);
  await rpcTurn(e.page, e.dataDir, a.id, "todo-start");
  await openColumn(e.page);
  // B's set is untouched and B stays the chat in focus.
  await sleep(500);
  expect(await sideTabsOf(e.page)).toEqual([]);
  await expect(e.page.getByTestId("side-new-tab-page")).toBeVisible();
  await expect(activeTab(e.page)).toContainText(b.title);
  // A's set gained the Tasks tab; with no other tab there it is A's active one.
  await openThreadPanel(e.page, a);
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual([expect.objectContaining({ kind: "tasks", selected: true })]);
  await expect(e.page.getByTestId("side-tasks-count")).toHaveText("0 of 3 done", { timeout: UI_MS });
  await screenshot(e.page, t, "a-tasks");
  evidence(t, { otherChatUntouched: true, openedForOwnChat: true, afterStreamRelease: true });
});

test("side-tasks-task-tools", async () => {
  const t = "side-tasks-task-tools";
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const a = await threadOf(e.page, e.projectId, "task tools chat");
  const panel = await openThreadPanel(e.page, a);
  await openColumn(e.page);
  // TaskCreate adds tasks, TaskUpdate changes them by the id the create's result named.
  await rpcTurn(e.page, e.dataDir, a.id, "task-tools");
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual([expect.objectContaining({ kind: "tasks", selected: true })]);
  await expect(e.page.getByTestId("side-tasks-count")).toHaveText("1 of 2 done", { timeout: UI_MS });
  expect(await taskRows(e.page)).toEqual(["completed:Read the config", "in_progress:Running the tests"]);
  const rows = await toolRowTexts(panel);
  expect(rows[0]).toContain("Added task Read the config");
  expect(rows[2]).toContain("Updated task #1 (completed)");
  await screenshot(e.page, t, "task-tools");
  evidence(t, { rows: await taskRows(e.page) });
});

// ------------------------------------------------------------------ The "Open" page (owner design, 2026-12-15)

test("side-open-page", async () => {
  const t = "side-open-page";
  const e = await setupP10(tr);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const a = await threadOf(e.page, e.projectId, "open page chat");
  await openThreadPanel(e.page, a);
  await openColumn(e.page);
  const launcher = e.page.getByTestId("side-new-tab-page");
  await expect(launcher).toBeVisible({ timeout: UI_MS });
  await expect(launcher.getByRole("heading")).toHaveText(NEW_TAB_PAGE_HEADING);
  await expect(launcher).toContainText("for this chat");
  await expect(e.page.getByTestId("side-launcher-search")).toHaveAttribute("placeholder", "Open a tool, file or URL");
  await expect(launcher).toContainText("Pin a tool to keep it in the tab bar");

  // Eight cards in registry order, each with its key; nothing open yet reads plainly.
  const kinds = await e.page.getByTestId("side-kind-card").evaluateAll((els) => els.map((el) => el.getAttribute("data-kind")));
  expect(kinds).toEqual(LAUNCHER_KINDS);
  expect(await e.page.getByTestId("side-kind-shortcut").allTextContents()).toEqual(["⌘1", "⌘2", "⌘3", "⌘4", "⌘5", "⌘6", "⌘7", "⌘8"]);
  const status = (kind: string) => kindCard(e, kind).getByTestId("side-kind-status");
  await expect(status("terminal")).toHaveText("No sessions");
  await expect(status("terminal")).toHaveAttribute("data-live", "false");
  await expect(status("device")).toHaveText("No device");
  await expect(status("editor")).toHaveText("No files open");
  await expect(status("notes")).toHaveText("Card and chat notes");
  await expect(e.page.getByTestId("side-recent")).toHaveCount(0);
  await screenshot(e.page, t, "launcher");

  // ⌘1 turns the page into a Terminal; back on a New tab, the card counts the live shell and the
  // Recently opened list holds it.
  await launcher.getByRole("heading").click();
  await e.page.keyboard.press("Meta+Digit1");
  await expect.poll(() => sideTabsOf(e.page), { timeout: UI_MS }).toEqual([expect.objectContaining({ kind: "terminal", selected: true })]);
  await expect(e.page.getByTestId("side-terminal")).toHaveCount(1);
  await e.page.getByTestId("side-new-tab").click();
  await expect(launcher).toBeVisible({ timeout: UI_MS });
  await expect(status("terminal")).toHaveText(/^1 session( · \S+)?$/, { timeout: UI_MS });
  await expect(status("terminal")).toHaveAttribute("data-live", "true");
  await expect(e.page.getByTestId("side-recent")).toHaveCount(1);
  await expect(e.page.getByTestId("side-recent").first()).toContainText("now");
  await screenshot(e.page, t, "live-and-recent");

  // Search: typing filters the tools; Escape clears it.
  const search = e.page.getByTestId("side-launcher-search");
  await search.fill("note");
  await expect(e.page.getByTestId("side-kind-card")).toHaveCount(1);
  await expect(kindCard(e, "notes")).toBeVisible();
  await screenshot(e.page, t, "search");
  await search.press("Escape");
  await expect(e.page.getByTestId("side-kind-card")).toHaveCount(LAUNCHER_KINDS.length);

  // Pinning Notes keeps it as a tab in the strip, in the background: the page stays shown.
  await kindCard(e, "notes").hover();
  await e.page.locator('[data-testid="side-kind-pin"][data-kind="notes"]').click();
  await expect.poll(async () => (await sideTabsOf(e.page)).map((x) => x.kind), { timeout: UI_MS }).toEqual(["terminal", "new", "notes"]);
  await expect(e.page.locator('[data-testid="side-kind-pin"][data-kind="notes"]')).toHaveAttribute("aria-pressed", "true");
  await expect(launcher).toBeVisible();

  // A recent row reopens what it names.
  await e.page.getByTestId("side-recent").first().click();
  await expect.poll(async () => (await sideTabsOf(e.page)).map((x) => x.kind), { timeout: UI_MS }).toEqual(["terminal", "terminal", "notes"]);
  await e.page.getByTestId("side-new-tab").click();
  await expect(launcher).toBeVisible({ timeout: UI_MS });
  await expect(status("terminal")).toHaveText(/^2 sessions/, { timeout: UI_MS });

  // Every theme: the same page, one shot each.
  for (const theme of DS_THEMES) {
    await applyTheme(e.page, theme);
    await expect(launcher).toBeVisible();
    await screenshot(e.page, t, `theme-${theme.id}`);
  }
  // Unpinned again, so no later test of this file starts with a pinned tool.
  await e.page.locator('[data-testid="side-kind-pin"][data-kind="notes"]').click();
  evidence(t, { kinds, tabs: await sideTabsOf(e.page) });
});
