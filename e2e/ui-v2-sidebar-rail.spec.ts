// Sidebar rail v2 (Goal 1; artboards
// current-V2HomeWorkspaces, current-V2HomeBell). On the real built app with the demo workspace
// (scripted agent), one chat waiting for approval.
//  - rail-v2-layout: top to bottom the logo, a picker tile per workspace (Personal only here) and
//    the "+" that creates an organization; at the bottom Machines, Search, Skills, Plugins,
//    Scheduled, the bell, Settings and the update tile (inactive without an update: no dot, dimmed,
//    "Up to date", and a click does nothing). No project tiles, All, Add project or From terminal
//    (owner 2026-12-15): projects are the panel's Projects accordions (each opens and closes; the
//    "+" on Projects adds one), and From terminal opens from ⌘K. There is no workspace menu: the
//    "+" opens "Create an organization".
//  - rail-v2-bell: the bell counts the waiting chat; its popover opens upward; its row opens the chat,
//    whose row shows in the panel (which always lists the whole workspace).
//  - rail-v2-themes: the rail in every theme (and the card's top row: the traffic lights and the
//    sidebar toggle inside it).
//  - rail-v2-traffic-lights: the macOS traffic lights inside the sidebar card's top-left corner and
//    the sidebar toggle at its top-right (owner 2026-12-15); hidden, the toggle just right of the
//    lights above the dock's tabs; the same at a small and a large window size.
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent; the waiting turn is
// interrupted before the app closes.
import { showSidebarTab } from "./helpers/sidebar-tab";
import { type ElectronApplication, expect, type Locator, type Page, test } from "@playwright/test";
import { seedDemoWorkspace, type DemoSeed } from "./helpers/demo-seed";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { rawRpc } from "./helpers/observe";
import { clearLightsOverlay, expectTopRow, FRAME_GAP, FRAME_RADIUS, measureTopRow, measureWindowFrame, showLightsOverlay } from "./helpers/window-frame";
import { closeApp, createThread, disposeTracker, homeOf, launchTracked, newTracker, UI_MS, type P10Env } from "./helpers/phase10";
import { createReporter } from "./helpers/report";
import { openFromTerminal } from "./helpers/spotlight";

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
    rail.getByTestId("open-scheduled"),
    rail.getByTestId("rail-needs-you"),
    rail.getByTestId("open-settings"),
    rail.getByTestId("rail-update"),
  ];
  const ys: number[] = [];
  for (const l of order) {
    await expect(l).toBeVisible({ timeout: UI_MS });
    ys.push(await topOf(l));
  }
  expect([...ys].sort((a, b) => a - b)).toEqual(ys);
  // No project tiles, All, Add project or From terminal in the rail: Personal's picker tile is current.
  for (const gone of ["rail-project", "rail-all", "rail-add-project", "open-from-terminal", "from-terminal-count", "sidebar-project"]) {
    await expect(rail.getByTestId(gone)).toHaveCount(0);
  }
  await expect(rail.getByTestId("rail-workspace")).toHaveAttribute("data-workspace-id", "personal");
  await expect(rail.getByTestId("rail-workspace")).toHaveAttribute("aria-pressed", "true");
  // The panel lists every project as an accordion under Projects, with the "+" that adds one.
  const projects = Object.values(seed.projectIds);
  await expect(page.getByTestId("sidebar-project")).toHaveCount(projects.length);
  await showSidebarTab(page, "projects");
  await expect(page.getByTestId("sidebar-projects").getByTestId("add-project")).toBeVisible();
  // Scheduled is a rail entry only; From terminal is nowhere in the sidebar (⌘K and Home open it).
  const sidebar = page.getByTestId("sidebar");
  await expect(sidebar.getByTestId("open-scheduled")).toHaveCount(0);
  await expect(sidebar.getByTestId("open-from-terminal")).toHaveCount(0);
  await expect(sidebar.getByText("From terminal", { exact: true })).toHaveCount(0);
  await expect(sidebar.getByText("Scheduled", { exact: true })).toHaveCount(0);
  await screenshot(page, "rail-v2-layout", "rail");

  // The update tile: a dev build checks no release, so no update: inactive, no dot, "Up to date",
  // and a click opens nothing.
  const update = rail.getByTestId("rail-update");
  await expect(update).toHaveAttribute("data-update", "false");
  await expect(update).toHaveAttribute("aria-disabled", "true");
  await expect(update).toHaveAttribute("aria-label", "Up to date");
  await expect(update.getByTestId("rail-update-dot")).toHaveCount(0);
  // Playwright refuses an aria-disabled target; a forced click is the owner's click anyway.
  await update.click({ force: true });
  await expect(page.getByTestId("settings-panel")).toHaveCount(0);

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
    await page.getByTestId("open-usage").click();
    // The panel always lists the whole workspace: the waiting chat's row is there, whatever is open.
    await expect(row(page, waitingId!)).toBeVisible({ timeout: UI_MS });
    await bell.click();
    const pop = page.getByTestId("rail-needs-you-popover");
    await expect(pop).toBeVisible({ timeout: UI_MS });
    // Beside the rail, bottom-aligned with the bell, so it grows upward from it.
    const popBox = (await pop.boundingBox())!;
    const bellBox = (await bell.boundingBox())!;
    const railBox = (await page.getByTestId("rail").boundingBox())!;
    expect(popBox.x).toBeGreaterThanOrEqual(railBox.x + railBox.width - 1);
    expect(Math.abs(popBox.y + popBox.height - (bellBox.y + bellBox.height))).toBeLessThanOrEqual(8);
    expect(popBox.y).toBeLessThan(bellBox.y);
    // The rail now sits inside the sidebar card (overflow hidden, 22 px corners): the popover is
    // not clipped by it. What is drawn at the popover's centre and near its right edge is the popover.
    const unclipped = await pop.evaluate((el) => {
      const b = el.getBoundingClientRect();
      const at = (x: number, y: number) => el.contains(document.elementFromPoint(x, y));
      return at(b.left + b.width / 2, b.top + b.height / 2) && at(b.right - 4, b.top + b.height / 2);
    });
    expect(unclipped, "the needs-you popover shows whole, over the sidebar card").toBe(true);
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

/** Waits until the sidebar's width transition (and the toggle's) has finished. */
const settledSidebar = async (page: Page, open: boolean): Promise<void> => {
  const sidebar = page.getByTestId("sidebar");
  await expect(sidebar).toHaveAttribute("data-open", open ? "true" : "false");
  await expect
    .poll(() => page.evaluate(() => document.getAnimations().length), { timeout: UI_MS })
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
    facts[size.name] = { lights: open.lightsPosition, toggleOpen: open.toggle, toggleHidden: hidden.toggle, card: open.card };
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
    // The window frame: the rail lies inside the sidebar card (one card with the panel), paints
    // no fill of its own, and the card wears the theme's --sidebar, 8 px in from the window.
    await expect
      .poll(async () => {
        const f = await measureWindowFrame(page);
        return { railBg: f.sidebar.railBg, cardBg: f.sidebar.bg === f.sidebar.sidebarToken, radius: f.sidebar.radius, left: f.sidebar.left, top: f.sidebar.top };
      }, { message: `${theme.id}: the rail in the sidebar card`, timeout: UI_MS })
      .toEqual({ railBg: "rgba(0, 0, 0, 0)", cardBg: true, radius: FRAME_RADIUS, left: FRAME_GAP, top: FRAME_GAP });
    const inCard = await page.evaluate(() => {
      const card = document.querySelector('[data-testid="sidebar-card"]')!;
      const r = document.querySelector('[data-testid="rail"]')!;
      return r.parentElement === card;
    });
    expect(inCard, `${theme.id}: the rail is the sidebar card's first column`).toBe(true);
    expectTopRow(await measureTopRow(app, page), true, `${theme.id}: the card's top row`);
    await rail.screenshot({ path: test.info().outputPath(`rail-${theme.id}.png`) });
  }
  evidence("rail-v2-themes", { themes: DS_THEMES.length });
});
