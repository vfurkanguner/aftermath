// Sidebar rail v2 (docs/superpowers/specs/2026-12-13-ui-v2-board-cards.md, Goal 1; artboards
// current-V2HomeWorkspaces, current-V2HomeBell). On the real built app with the demo workspace
// (scripted agent), one chat waiting for approval.
//  - rail-v2-layout: top to bottom the logo, the workspace tile (caret badge), All, a tile per
//    project, Add project; at the bottom Machines, Search, Skills, Plugins, Scheduled, From
//    terminal, the bell, Settings and the self-update tile (no dot without an update; it opens
//    Settings › General's self-update section). Scheduled and From terminal live in the rail only: the sidebar
//    panel has no rows for them (Sidebar panel v2). Hovering the workspace tile opens its menu with "Create an organization" and
//    "Organization settings". A project tile narrows the sidebar panel to that project; All brings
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
  // A tile per project, no local/cloud marker; the workspace tile carries its caret badge.
  const projects = Object.values(seed.projectIds);
  await expect(rail.getByTestId("rail-project")).toHaveCount(projects.length);
  await expect(rail.getByTestId("rail-workspace-caret")).toBeVisible();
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

  // Hover opens the workspace menu.
  await rail.getByTestId("rail-workspace").hover();
  const menu = page.getByTestId("rail-workspace-menu");
  await expect(menu).toBeVisible({ timeout: UI_MS });
  // A hover menu takes no focus (typing elsewhere goes on there), and the click that follows the
  // hover keeps it open instead of toggling it shut.
  expect(await menu.evaluate((el) => el.contains(document.activeElement))).toBe(false);
  await rail.getByTestId("rail-workspace").click();
  await page.waitForTimeout(300);
  await expect(menu).toBeVisible();
  await expect(menu.getByTestId("rail-workspace-item")).toContainText(["Personal"]);
  await expect(menu.getByTestId("rail-workspace-item").first()).toContainText("Only you · local boards");
  await expect(menu.getByTestId("rail-workspace-item").first()).toHaveAttribute("aria-current", "true");
  await expect(menu.getByTestId("rail-create-organization")).toHaveText("Create an organization");
  await expect(menu.getByTestId("rail-organization-settings")).toHaveText("Organization settings");
  // Creating an organization works (ui-v2-workspaces covers it); its settings are not usable yet.
  await expect(menu.getByTestId("rail-create-organization")).not.toHaveAttribute("data-disabled", "");
  await expect(menu.getByTestId("rail-organization-settings")).toHaveAttribute("data-disabled", "");
  // Beside the rail, to its right. A menu opening to the right slides in from the left
  // (styles.css, am-slide-from-left), so the position is read once the slide has settled.
  const railBox = (await rail.boundingBox())!;
  await expect
    .poll(async () => (await menu.boundingBox())?.x ?? 0, { timeout: UI_MS })
    .toBeGreaterThanOrEqual(railBox.x + railBox.width - 1);
  await screenshot(page, "rail-v2-layout", "workspace-menu");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden({ timeout: UI_MS });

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
    await rail.screenshot({ path: test.info().outputPath(`rail-${theme.id}.png`) });
  }
  evidence("rail-v2-themes", { themes: DS_THEMES.length });
});
