// The sidebar without a rail (SidebarSlack.dc.html). On the real built app with the demo workspace
// (scripted agent), one chat waiting for approval.
//  - rail-v2-layout: the sidebar holds what the rail beside it held (owner 2026-12: the rail moved
//    in): the header with the workspace menu, the bell and search; the Board card; New chat,
//    Automations, Skills and Plugins; the footer's GitHub, Machines, Docs and Settings spread to
//    both edges over the account. No rail, and nothing of From terminal (⌘K and Home open it).
//    Each entry opens its place, and the place in front is lit.
//  - rail-v2-bell: the bell counts the waiting chat; its popover opens under it; its row opens the
//    chat, whose row shows in the panel.
//  - rail-v2-themes: the sidebar in every theme, inside the one rounded panel (UI v3), and the top
//    bar (the traffic lights and the sidebar toggle).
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
import { openCreateOrganization } from "./helpers/workspace-menu";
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
  await expect(page.getByTestId("sidebar")).toBeVisible({ timeout: UI_MS });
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
  const sidebar = page.getByTestId("sidebar");
  await expect(page.getByTestId("rail")).toHaveCount(0);
  // Top to bottom, in the design's order.
  const order = ["sidebar-workspace-menu", "sidebar-board", "new-chat", "open-scheduled", "sidebar-skills", "sidebar-recent", "open-machines", "sidebar-account"];
  const ys: number[] = [];
  for (const id of order) {
    await expect(sidebar.getByTestId(id)).toBeVisible({ timeout: UI_MS });
    ys.push(await topOf(sidebar.getByTestId(id)));
  }
  expect([...ys].sort((a, b) => a - b)).toEqual(ys);
  await expect(sidebar.getByTestId("open-scheduled")).toHaveText(/^Automations/);
  // The header: the workspace, then the bell and search at its right end.
  const xOf = async (id: string) => (await sidebar.getByTestId(id).boundingBox())!;
  const [head, bell, search] = [await xOf("sidebar-workspace-menu"), await xOf("sidebar-needs-you"), await xOf("open-spotlight")];
  expect(bell.x).toBeGreaterThanOrEqual(head.x + head.width);
  expect(search.x).toBeGreaterThan(bell.x);
  // The footer's four places: the first and the last at the row's edges, even gaps between.
  const places: { x: number; width: number }[] = [];
  for (const id of ["sidebar-pull-requests", "open-machines", "sidebar-docs", "open-settings"]) places.push(await xOf(id));
  const gaps = places.slice(1).map((p, i) => Math.round(p.x - (places[i]!.x + places[i]!.width)));
  expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(1);
  const side = (await sidebar.boundingBox())!;
  const left = places[0]!.x - side.x;
  const right = side.x + side.width - (places[3]!.x + places[3]!.width);
  expect(Math.abs(left - right)).toBeLessThanOrEqual(2);
  // The panel lists every project as a folding group, by project, with the "+" that adds one.
  const projects = Object.values(seed.projectIds);
  await showSidebarTab(page, "projects");
  await expect(page.locator('[data-testid="sidebar-project"]:not([data-general])')).toHaveCount(projects.length, { timeout: UI_MS });
  await expect(page.getByTestId("sidebar-projects").getByTestId("add-project")).toBeVisible();
  await expect(sidebar.getByTestId("open-from-terminal")).toHaveCount(0);
  await expect(sidebar.getByText("From terminal", { exact: true })).toHaveCount(0);
  await screenshot(page, "rail-v2-layout", "sidebar");

  // Each entry opens its place, and the one in front is lit.
  let before: string | null = null;
  for (const id of ["open-scheduled", "sidebar-skills", "sidebar-pull-requests", "sidebar-docs"]) {
    await sidebar.getByTestId(id).click();
    await expect(sidebar.getByTestId(id), id).toHaveAttribute("aria-current", "page", { timeout: UI_MS });
    if (before !== null) await expect(sidebar.getByTestId(before)).not.toHaveAttribute("aria-current", "page");
    before = id;
  }
  await screenshot(page, "rail-v2-layout", "docs-in-front");
  await sidebar.getByTestId("open-spotlight").click();
  await expect(page.getByTestId("spotlight")).toBeVisible({ timeout: UI_MS });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("spotlight")).toHaveCount(0, { timeout: UI_MS });

  // The update is the status bar's: a dev build checks no release, so there is no update pill.
  await expect(page.getByTestId("status-bar").getByTestId("status-update")).toHaveCount(0);

  // Create an organization is the workspace menu's.
  const dialog = await openCreateOrganization(page);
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
  await expect(accordion.getByTestId("sidebar-project-threads")).toBeHidden();
  await toggle.click();
  await expect(accordion).toHaveAttribute("data-open", "true");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(accordion.getByTestId("thread-row").first()).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("sidebar-panel")).toHaveAttribute("data-view", "all");
  await expect(page.getByTestId("sidebar-all-count")).toHaveText(new RegExp(`^${projects.length} projects?( ·|$)`));
  await screenshot(page, "rail-v2-layout", "project-accordion");

  // From terminal: a ⌘K command (the owner's), with no sidebar entry.
  await openFromTerminal(page);
  await expect(page.locator('[data-testid="dock-tab"][data-kind="from-terminal"]')).toHaveCount(1);
  evidence("rail-v2-layout", { projects: projects.length, order: order.length });
});

test("rail-v2-bell", async () => {
  test.setTimeout(150_000);
  const { page, waitingId } = await setup(true);
  try {
    const bell = page.getByTestId("sidebar-needs-you");
    await expect(bell).toHaveAttribute("data-count", "1", { timeout: UI_MS });
    await expect(bell.getByTestId("sidebar-needs-you-count")).toHaveText("1");
    // Open another place first, so opening the waiting chat is visible.
    await openUsageFromStatusBar(page);
    // The panel always lists the whole workspace: the waiting chat's row is there, whatever is open.
    await expect(row(page, waitingId!)).toBeVisible({ timeout: UI_MS });
    await bell.click();
    const pop = page.getByTestId("sidebar-needs-you-popover");
    await expect(pop).toBeVisible({ timeout: UI_MS });
    // Under the bell, inside the window.
    const popBox = (await pop.boundingBox())!;
    const bellBox = (await bell.boundingBox())!;
    expect(popBox.y).toBeGreaterThanOrEqual(bellBox.y + bellBox.height);
    expect(popBox.x).toBeGreaterThanOrEqual(0);
    // The popover lies over the rounded panel (overflow hidden, 14 px corners) and is not clipped
    // by it. What is drawn at the popover's centre and near its right edge is the popover.
    const unclipped = await pop.evaluate((el) => {
      const b = el.getBoundingClientRect();
      const at = (x: number, y: number) => el.contains(document.elementFromPoint(x, y));
      return at(b.left + b.width / 2, b.top + b.height / 2) && at(b.right - 4, b.top + b.height / 2);
    });
    expect(unclipped, "the needs-you popover shows whole, over the panel").toBe(true);
    await screenshot(page, "rail-v2-bell", "popover");
    const waitingRow = pop.locator(`[data-testid="sidebar-needs-you-row"][data-thread-id="${waitingId}"]`);
    await expect(waitingRow).toContainText("Rail waiting chat");
    await expect(waitingRow).toContainText("Wants to");
    await waitingRow.click();
    await expect(pop).toBeHidden({ timeout: UI_MS });
    // Opening it makes its row current in the panel.
    await expect(row(page, waitingId!)).toHaveAttribute("aria-current", "true", { timeout: UI_MS });
    // With the sidebar hidden the bell moves beside the toggle in the top bar.
    await expect(page.getByTestId("top-bar-needs-you")).toHaveCount(0);
    await page.getByTestId("toggle-sidebar").click();
    await expect(page.getByTestId("top-bar-needs-you-count")).toHaveText("1", { timeout: UI_MS });
    await page.getByTestId("top-bar-needs-you").click();
    await expect(page.locator(`[data-testid="sidebar-needs-you-row"][data-thread-id="${waitingId}"]`)).toBeVisible({ timeout: UI_MS });
    await screenshot(page, "rail-v2-bell", "sidebar-hidden");
    // Allow shows the whole call first; allowing it there answers the thread and empties the list.
    const item = page.locator(`[data-testid="sidebar-needs-you-item"][data-thread-id="${waitingId}"]`);
    await item.getByTestId("sidebar-needs-you-action").click();
    await expect(item.getByTestId("sidebar-needs-you-ask").locator("pre")).not.toBeEmpty();
    await screenshot(page, "rail-v2-bell", "allow");
    await item.getByTestId("sidebar-needs-you-allow").click();
    await expect(page.getByTestId("sidebar-needs-you-empty")).toBeVisible({ timeout: UI_MS });
    await page.keyboard.press("Escape");
    await expect(row(page, waitingId!)).not.toHaveAttribute("data-status", "awaiting-approval", { timeout: UI_MS });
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
    await page.getByTestId("sidebar").screenshot({ path: test.info().outputPath(`top-row-open-${size.name}.png`) });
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
  const sidebar = page.getByTestId("sidebar");
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    await expect(sidebar.getByTestId("sidebar-workspace-menu")).toBeVisible();
    // The window frame: the one rounded panel with the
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
    expectTopRow(await measureTopRow(app, page), true, `${theme.id}: the top bar`);
    await sidebar.screenshot({ path: test.info().outputPath(`sidebar-${theme.id}.png`) });
  }
  evidence("rail-v2-themes", { themes: DS_THEMES.length });
});
