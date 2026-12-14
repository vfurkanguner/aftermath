// Sidebar rail v2 (docs/superpowers/specs/2026-12-13-ui-v2-board-cards.md, Goal 1; artboards
// current-V2HomeWorkspaces, current-V2HomeBell). On the real built app with the demo workspace
// (scripted agent), one chat waiting for approval.
//  - rail-v2-layout: top to bottom the logo, a picker tile per workspace (Personal only here), the
//    "+" that creates an organization, All, a tile per project, Add project; at the bottom
//    Machines, Search, Skills, Plugins, Scheduled, From terminal, the bell, Settings and the
//    self-update tile (no dot without an update; it opens Settings › General's self-update
//    section). Scheduled and From terminal live in the rail only: the sidebar panel has no rows for
//    them (Sidebar panel v2). There is no workspace menu: the "+" opens "Create an organization".
//    A project tile narrows the sidebar panel to that project; All brings
//    every project back.
//  - rail-v2-bell: the bell counts the waiting chat; its popover opens upward; its row opens the chat
//    and, when another project was picked in the rail, moves the pick to the chat's project.
//  - rail-v2-themes: the rail in every theme.
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent; the waiting turn is
// interrupted before the app closes.
import { expect, type Locator, type Page, test } from "@playwright/test";
import { seedDemoWorkspace, type DemoSeed } from "./helpers/demo-seed";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { rawRpc } from "./helpers/observe";
import { FRAME_GAP, FRAME_RADIUS, measureWindowFrame } from "./helpers/window-frame";
import { closeApp, createThread, disposeTracker, homeOf, launchTracked, newTracker, UI_MS, type P10Env } from "./helpers/phase10";
import { createReporter } from "./helpers/report";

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
async function setup(waiting: boolean): Promise<{ page: Page; seed: DemoSeed; waitingId: string | null }> {
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  const seed = seedDemoWorkspace(h.dataDir, h.home);
  const { page } = await launchTracked(tr, h);
  await expect(page.getByTestId("rail")).toBeVisible({ timeout: UI_MS });
  if (!waiting) return { page, seed, waitingId: null };
  const t = await createThread(page, seed.projectIds.comet!, "Rail waiting chat", { permissionMode: "ask" });
  await expect(row(page, t.id)).toBeVisible({ timeout: UI_MS });
  await row(page, t.id).click();
  const panel = page.locator(`[data-testid="chat-panel"][data-thread-id="${t.id}"]`);
  await expect(panel.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });
  await panel.getByTestId("composer-input").fill("ask approval demo");
  await panel.getByTestId("composer-send").click();
  await expect(row(page, t.id)).toHaveAttribute("data-status", "awaiting-approval", { timeout: TURN_MS });
  return { page, seed, waitingId: t.id };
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
    rail.getByTestId("rail-all"),
    rail.getByTestId("rail-project").first(),
    rail.getByTestId("rail-add-project"),
    rail.getByTestId("open-machines"),
    rail.getByTestId("open-spotlight"),
    rail.getByTestId("rail-skills"),
    rail.getByTestId("rail-plugins"),
    rail.getByTestId("open-scheduled"),
    rail.getByTestId("open-from-terminal"),
    rail.getByTestId("rail-needs-you"),
    rail.getByTestId("open-settings"),
    rail.getByTestId("rail-self-update"),
  ];
  const ys: number[] = [];
  for (const l of order) {
    await expect(l).toBeVisible({ timeout: UI_MS });
    ys.push(await topOf(l));
  }
  expect([...ys].sort((a, b) => a - b)).toEqual(ys);
  // A tile per project, no local/cloud marker; Personal's picker tile is current.
  const projects = Object.values(seed.projectIds);
  await expect(rail.getByTestId("rail-project")).toHaveCount(projects.length);
  await expect(rail.getByTestId("rail-workspace")).toHaveAttribute("data-workspace-id", "personal");
  await expect(rail.getByTestId("rail-workspace")).toHaveAttribute("aria-pressed", "true");
  // Scheduled and From terminal are rail entries only; the panel has no rows for them.
  const sidebar = page.getByTestId("sidebar");
  await expect(sidebar.getByTestId("open-scheduled")).toHaveCount(0);
  await expect(sidebar.getByTestId("open-from-terminal")).toHaveCount(0);
  await expect(sidebar.getByText("From terminal", { exact: true })).toHaveCount(0);
  await expect(sidebar.getByText("Scheduled", { exact: true })).toHaveCount(0);
  await expect(rail.getByTestId("open-from-terminal")).toHaveAttribute("aria-label", /^From terminal/);
  await screenshot(page, "rail-v2-layout", "rail");

  // The self-update tile: no source repo set in a scratch home, so no update and no dot. It opens
  // Settings › General, where the self-update section is.
  const update = rail.getByTestId("rail-self-update");
  await expect(update).toHaveAttribute("data-update", "false");
  await expect(update.getByTestId("rail-self-update-dot")).toHaveCount(0);
  await update.click();
  await expect(page.getByTestId("settings-self-update")).toBeVisible({ timeout: UI_MS });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("settings-self-update")).toBeHidden({ timeout: UI_MS });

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

  // A project tile narrows the panel to that project; All brings every project back.
  const comet = seed.projectIds.comet!;
  await rail.locator(`[data-testid="rail-project"][data-project-id="${comet}"]`).click();
  await expect(page.getByTestId("sidebar-panel")).toHaveAttribute("data-view", "project", { timeout: UI_MS });
  await expect(page.getByTestId("sidebar-project-header")).toHaveAttribute("data-project-id", comet);
  await expect(rail.locator(`[data-testid="rail-project"][data-project-id="${comet}"]`)).toHaveAttribute("aria-pressed", "true");
  await screenshot(page, "rail-v2-layout", "one-project");
  await rail.getByTestId("rail-all").click();
  await expect(page.getByTestId("sidebar-panel")).toHaveAttribute("data-view", "all", { timeout: UI_MS });
  await expect(page.getByTestId("sidebar-all-count")).toHaveText(new RegExp(`^${projects.length} projects?( ·|$)`));
  evidence("rail-v2-layout", { projects: projects.length, order: order.length });
});

test("rail-v2-bell", async () => {
  test.setTimeout(150_000);
  const { page, seed, waitingId } = await setup(true);
  try {
    const bell = page.getByTestId("rail-needs-you");
    await expect(bell).toHaveAttribute("data-count", "1", { timeout: UI_MS });
    await expect(bell.getByTestId("rail-needs-you-count")).toHaveText("1");
    // Open another place first, so opening the waiting chat is visible.
    await page.getByTestId("open-usage").click();
    // Pick another project in the rail: the waiting chat (in comet) is not in the panel now.
    const comet = seed.projectIds.comet!;
    const other = Object.values(seed.projectIds).find((id) => id !== comet)!;
    const tile = (id: string) => page.locator(`[data-testid="rail-project"][data-project-id="${id}"]`);
    await tile(other).click();
    await expect(page.getByTestId("sidebar-project-header")).toHaveAttribute("data-project-id", other, { timeout: UI_MS });
    await expect(row(page, waitingId!)).toHaveCount(0);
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
    // Opening it moves the rail's pick to its project, so its row shows, current.
    await expect(tile(comet)).toHaveAttribute("aria-pressed", "true", { timeout: UI_MS });
    await expect(tile(other)).toHaveAttribute("aria-pressed", "false");
    await expect(row(page, waitingId!)).toHaveAttribute("aria-current", "true", { timeout: UI_MS });
    evidence("rail-v2-bell", { needsYou: 1 });
  } finally {
    if (waitingId !== null) await rawRpc(page, "InterruptTurn", { threadId: waitingId }).catch(() => undefined);
  }
});

test("rail-v2-themes", async () => {
  test.setTimeout(120_000);
  const { page } = await setup(false);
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
    await rail.screenshot({ path: test.info().outputPath(`rail-${theme.id}.png`) });
  }
  evidence("rail-v2-themes", { themes: DS_THEMES.length });
});
