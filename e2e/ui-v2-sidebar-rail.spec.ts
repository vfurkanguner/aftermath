// Sidebar rail v2 (Goal 1; artboards
// current-V2HomeWorkspaces, current-V2HomeBell). On the real built app with the demo workspace
// (scripted agent), one chat waiting for approval.
//  - rail-v2-layout: top to bottom the logo, a picker tile per workspace (Personal only here) and
//    the "+" that creates an organization; at the bottom Machines, Search, Skills, Plugins, the
//    bell and Settings (UI v3 RailSlack: Scheduled moved to the sidebar, the update to the status
//    bar, which shows no update pill without a newer release). No project tiles, All, Add project or From terminal
//    (owner 2026-12-15): projects are the panel's Projects accordions (each opens and closes; the
//    "+" on Projects adds one), and From terminal opens from ⌘K. There is no workspace menu: the
//    "+" opens "Create an organization".
//  - rail-v2-bell: the bell counts the waiting chat; its popover opens upward; its row opens the chat,
//    whose row shows in the panel (which always lists the whole workspace).
//  - rail-v2-themes: the rail in every theme, on the chrome beside the one rounded panel (UI v3),
//    and the top bar (the traffic lights and the sidebar toggle).
//  - rail-v2-traffic-lights: the macOS traffic lights in the window's 32 px top bar, 16 px from
//    its left edge, the sidebar toggle 14 px right of them, open or hidden (UI v3); the same at a
//    small and a large window size.
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent; the waiting turn is
// interrupted before the app closes.
import { showSidebarTab } from "./helpers/sidebar-tab";
import { type ElectronApplication, expect, type Locator, type Page, test } from "@playwright/test";
import { seedDemoWorkspace, type DemoSeed } from "./helpers/demo-seed";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { rawRpc } from "./helpers/observe";
import { clearLightsOverlay, expectTopRow, expectWindowFrame, measureTopRow, measureWindowFrame, showLightsOverlay } from "./helpers/window-frame";
import { closeApp, createThread, disposeTracker, homeOf, launchTracked, newTracker, UI_MS, type P10Env } from "./helpers/phase10";
import { createReporter } from "./helpers/report";
import { openFromTerminal } from "./helpers/spotlight";
import { openUsageFromStatusBar } from "./helpers/dock";

const { screenshot, evidence, record, writeReport } = createReporter("ui-v2-rail");
const tr = newTracker();
const TURN_MS = 30_000;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

const row = (page: Page, threadId: string): Locator => page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`);

/** The demo workspace, launched; with `waiting`, one chat waiting for approval. */
async function setup(waiting: boolean): Promise<{ app: ElectronApplication; page: Page; seed: DemoSeed; waitingId: string | null }> {
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  const seed = seedDemoWorkspace(h.dataDir, h.home);
  const { app, page } = await launchTracked(tr, h);
  await expect(page.getByTestId("rail")).toBeVisible({ timeout: UI_MS });
  if (!waiting) return { app, page, seed, waitingId: null };
  const t = await createThread(page, seed.projectIds.comet!, "Rail waiting chat", { permissionMode: "ask" });
  await expect(row(page, t.id)).toBeVisible({ timeout: UI_MS });
  await row(page, t.id).click();
  const panel = page.locator(`[data-testid="chat-panel"][data-thread-id="${t.id}"]`);
  await expect(panel.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  await panel.getByTestId("composer-input").fill("ask approval demo");
  await panel.getByTestId("composer-send").click();
  await expect(row(page, t.id)).toHaveAttribute("data-status", "awaiting-approval", { timeout: TURN_MS });
  return { app, page, seed, waitingId: t.id };
}

const topOf = async (l: Locator): Promise<number> => (await l.boundingBox())!.y;

test("rail-v2-layout", async () => {
  test.setTimeout(120_000);
  const { page, seed } = await setup(false);
  const rail = page.getByTestId("rail");
  // Top to bottom, in the card's order.
  const order = [
    rail.getByTestId("rail-logo"),
    rail.getByTestId("rail-workspace"),
    rail.getByTestId("rail-create-organization"),
    rail.getByTestId("open-machines"),
    rail.getByTestId("open-spotlight"),
    rail.getByTestId("rail-skills"),
    rail.getByTestId("rail-plugins"),
    rail.getByTestId("rail-needs-you"),
    rail.getByTestId("open-settings"),
  ];
  const ys: number[] = [];
  for (const l of order) {
    await expect(l).toBeVisible({ timeout: UI_MS });
    ys.push(await topOf(l));
  }
  expect([...ys].sort((a, b) => a - b)).toEqual(ys);
  // No project tiles, All, Add project or From terminal in the rail: Personal's picker tile is current.
  for (const gone of ["rail-project", "rail-all", "rail-add-project", "open-from-terminal", "from-terminal-count", "sidebar-project", "open-scheduled", "rail-update"]) {
    await expect(rail.getByTestId(gone)).toHaveCount(0);
  }
  await expect(rail.getByTestId("rail-workspace")).toHaveAttribute("data-workspace-id", "personal");
  await expect(rail.getByTestId("rail-workspace")).toHaveAttribute("aria-pressed", "true");
  // The panel lists every project as an accordion under Projects, with the "+" that adds one.
  const projects = Object.values(seed.projectIds);
  await expect(page.getByTestId("sidebar-project")).toHaveCount(projects.length);
  await showSidebarTab(page, "projects");
  await expect(page.getByTestId("sidebar-projects").getByTestId("add-project")).toBeVisible();
  // Scheduled is a sidebar row (UI v3, moved from the rail); From terminal is nowhere in the
  // sidebar (⌘K and Home open it).
  const sidebar = page.getByTestId("sidebar");
  await expect(sidebar.getByTestId("open-scheduled")).toHaveCount(1);
  await expect(sidebar.getByTestId("open-from-terminal")).toHaveCount(0);
  await expect(sidebar.getByText("From terminal", { exact: true })).toHaveCount(0);
  await screenshot(page, "rail-v2-layout", "rail");

  // The update is the status bar's: a dev build checks no release, so there is no update pill.
  await expect(page.getByTestId("status-bar").getByTestId("status-update")).toHaveCount(0);

  // No workspace menu: hovering or clicking the tile opens nothing; the "+" opens Create an organization.
  await rail.getByTestId("rail-workspace").hover();
  await rail.getByTestId("rail-workspace").click();
  await page.waitForTimeout(300);
  await expect(page.getByTestId("rail-workspace-menu")).toHaveCount(0);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await rail.getByTestId("rail-create-organization").click();
  const dialog = page.getByTestId("create-org-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await screenshot(page, "rail-v2-layout", "create-organization");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden({ timeout: UI_MS });

  // A project's accordion opens to its chats and closes again; the panel stays on the whole workspace.
  const comet = seed.projectIds.comet!;
  await showSidebarTab(page, "projects");
  const accordion = page.locator(`[data-testid="sidebar-project"][data-project-id="${comet}"]`);
  const toggle = accordion.getByTestId("sidebar-project-toggle");
  const was = (await accordion.getAttribute("data-open")) === "true";
  if (was) await toggle.click();
  await expect(accordion).toHaveAttribute("data-open", "false");
  await expect(accordion.getByTestId("sidebar-project-chats")).toHaveCount(0);
  await toggle.click();
  await expect(accordion).toHaveAttribute("data-open", "true");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(accordion.getByTestId("sidebar-project-chat").first()).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("sidebar-panel")).toHaveAttribute("data-view", "all");
  await expect(page.getByTestId("sidebar-all-count")).toHaveText(new RegExp(`^${projects.length} projects?( ·|$)`));
  await screenshot(page, "rail-v2-layout", "project-accordion");

  // From terminal: a ⌘K command (the owner's), with no rail entry.
  await openFromTerminal(page);
  await expect(page.locator('[data-testid="dock-tab"][data-kind="from-terminal"]')).toHaveCount(1);
  evidence("rail-v2-layout", { projects: projects.length, order: order.length });
});

test("rail-v2-bell", async () => {
  test.setTimeout(150_000);
  const { page, waitingId } = await setup(true);
  try {
    const bell = page.getByTestId("rail-needs-you");
    await expect(bell).toHaveAttribute("data-count", "1", { timeout: UI_MS });
    await expect(bell.getByTestId("rail-needs-you-count")).toHaveText("1");
    // Open another place first, so opening the waiting chat is visible.
    await openUsageFromStatusBar(page);
    // The panel always lists the whole workspace: the waiting chat's row is there, whatever is open.
    await expect(row(page, waitingId!)).toBeVisible({ timeout: UI_MS });
    await bell.click();
    const pop = page.getByTestId("rail-needs-you-popover");
    await expect(pop).toBeVisible({ timeout: UI_MS });
    // Right of the bell (10 px, RailSlack), bottom-aligned with it, so it grows upward from it.
    const popBox = (await pop.boundingBox())!;
    const bellBox = (await bell.boundingBox())!;
    expect(popBox.x).toBeGreaterThanOrEqual(bellBox.x + bellBox.width);
    expect(Math.abs(popBox.y + popBox.height - (bellBox.y + bellBox.height))).toBeLessThanOrEqual(8);
    expect(popBox.y).toBeLessThan(bellBox.y);
    // The popover lies over the rounded panel (overflow hidden, 14 px corners) and is not clipped
    // by it. What is drawn at the popover's centre and near its right edge is the popover.
    const unclipped = await pop.evaluate((el) => {
      const b = el.getBoundingClientRect();
      const at = (x: number, y: number) => el.contains(document.elementFromPoint(x, y));
      return at(b.left + b.width / 2, b.top + b.height / 2) && at(b.right - 4, b.top + b.height / 2);
    });
    expect(unclipped, "the needs-you popover shows whole, over the panel").toBe(true);
    await screenshot(page, "rail-v2-bell", "popover");
    const waitingRow = pop.locator(`[data-testid="rail-needs-you-row"][data-thread-id="${waitingId}"]`);
    await expect(waitingRow).toContainText("Rail waiting chat");
    await expect(waitingRow).toContainText("Waiting for approval");
    await waitingRow.click();
    await expect(pop).toBeHidden({ timeout: UI_MS });
    // Opening it makes its row current in the panel.
    await expect(row(page, waitingId!)).toHaveAttribute("aria-current", "true", { timeout: UI_MS });
    evidence("rail-v2-bell", { needsYou: 1 });
  } finally {
    if (waitingId !== null) await rawRpc(page, "InterruptTurn", { threadId: waitingId }).catch(() => undefined);
  }
});

/**
 * Waits until the sidebar's width transition (and the toggle's) has finished. Endless ambient
 * animations (UI v3 Home's drifting beams, `home-beam-drift`) never finish and are left out.
 */
const settledSidebar = async (page: Page, open: boolean): Promise<void> => {
  const sidebar = page.getByTestId("sidebar");
  await expect(sidebar).toHaveAttribute("data-open", open ? "true" : "false");
  await expect
    .poll(() => page.evaluate(() => document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).length), { timeout: UI_MS })
    .toBe(0);
};

test("rail-v2-traffic-lights", async () => {
  test.setTimeout(120_000);
  const { app, page } = await setup(false);
  const toggle = page.getByTestId("toggle-sidebar");
  const sizes = [
    { name: "small", width: 1000, height: 680 },
    { name: "large", width: 1600, height: 1000 },
  ];
  const facts: Record<string, unknown> = {};
  for (const size of sizes) {
    await app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0]!.setSize(s.width, s.height), size);
    await expect.poll(() => page.evaluate(() => window.innerWidth), { timeout: UI_MS }).toBe(size.width);
    await settledSidebar(page, true);
    const open = await measureTopRow(app, page);
    expectTopRow(open, true, `${size.name}, sidebar open`);
    // The toggle is the existing icon button, and its tooltip names the shortcut.
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    // The screenshots ring where the native lights were placed (page captures hold no window buttons).
    await showLightsOverlay(page, open);
    await page.getByTestId("rail").screenshot({ path: test.info().outputPath(`top-row-open-${size.name}.png`) });
    await screenshot(page, "rail-v2-traffic-lights", `open--${size.name}`);
    await clearLightsOverlay(page);
    await toggle.click();
    await settledSidebar(page, false);
    const hidden = await measureTopRow(app, page);
    expectTopRow(hidden, false, `${size.name}, sidebar hidden`);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await showLightsOverlay(page, hidden);
    await screenshot(page, "rail-v2-traffic-lights", `hidden--${size.name}`);
    await clearLightsOverlay(page);
    await toggle.click();
    await settledSidebar(page, true);
    // The toggle stays put whether the sidebar is open or hidden.
    expect(hidden.toggle, `${size.name}: the toggle does not move`).toEqual(open.toggle);
    facts[size.name] = { lights: open.lightsPosition, toggleOpen: open.toggle, toggleHidden: hidden.toggle, panel: open.panel };
  }
  evidence("rail-v2-traffic-lights", facts);
});

test("rail-v2-themes", async () => {
  test.setTimeout(120_000);
  const { app, page } = await setup(false);
  const rail = page.getByTestId("rail");
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    await expect(rail.getByTestId("rail-workspace")).toBeVisible();
    // The window frame: the rail on the chrome (no fill), then the one rounded panel with the
    // sidebar (the theme's --sidebar) and the content; the status bar under the panel.
    await expect
      .poll(async () => {
        try {
          expectWindowFrame(await measureWindowFrame(page), theme.id);
          return true;
        } catch (e) {
          return String(e);
        }
      }, { message: `${theme.id}: the window frame`, timeout: UI_MS })
      .toBe(true);
    const beside = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="shell-panel"]')!;
      const r = document.querySelector('[data-testid="rail"]')!;
      return r.nextElementSibling === panel && !panel.contains(r);
    });
    expect(beside, `${theme.id}: the rail stands beside the panel, outside it`).toBe(true);
    expectTopRow(await measureTopRow(app, page), true, `${theme.id}: the top bar`);
    await rail.screenshot({ path: test.info().outputPath(`rail-${theme.id}.png`) });
  }
  evidence("rail-v2-themes", { themes: DS_THEMES.length });
});
