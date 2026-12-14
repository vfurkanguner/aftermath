// Status bar (docs/superpowers/specs/2026-12-13-ui-v2-board-cards.md, Goal 1 item 6; design
// docs/design/ui-v2/StatusBar.dc.html). On the real built app with the demo workspace.
//  - status-bar-layout: 30 px, the full window width at its bottom, under the rail, the sidebar
//    and the content. "Used" shows the same 5-hour share as the sidebar's 5-hour bar; refresh,
//    keep awake, shortcuts, terminals, MCP servers and machines are there with their counts; no
//    update chip without a self-update repo. Each item names itself in a tooltip.
//  - status-bar-actions: shortcuts opens the Spotlight's commands; keep awake opens Settings ›
//    General's Power row; MCP servers opens Settings › MCP servers; machines opens Settings ›
//    Machines; Used opens Usage.
//  - status-bar-themes: the bar in every theme, in the theme's muted text colour.
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent.
import { expect, type Page, test } from "@playwright/test";
import { seedDemoWorkspace } from "./helpers/demo-seed";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { closeApp, disposeTracker, homeOf, launchTracked, newTracker, UI_MS, type P10Env } from "./helpers/phase10";
import { createReporter } from "./helpers/report";

const { screenshot, evidence, record, writeReport } = createReporter("ui-v2-status-bar");
const tr = newTracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

/** The demo workspace, launched. */
async function setup(): Promise<Page> {
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  seedDemoWorkspace(h.dataDir, h.home);
  const { page } = await launchTracked(tr, h);
  await expect(page.getByTestId("status-bar")).toBeVisible({ timeout: UI_MS });
  return page;
}

/** Hovers `testId` and expects its tooltip to read `text`. */
async function expectHint(page: Page, testId: string, text: string | RegExp): Promise<void> {
  await page.getByTestId(testId).hover();
  const tip = page.getByRole("tooltip").first();
  await expect(tip).toBeVisible({ timeout: UI_MS });
  await expect(tip).toHaveText(text);
  await page.mouse.move(400, 300);
  // Escape closes a tooltip a hidden window's pointer-leave has not (as phase-11 does).
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toHaveCount(0, { timeout: UI_MS });
}

test("status-bar-layout", async () => {
  const page = await setup();
  const bar = page.getByTestId("status-bar");
  const box = (await bar.boundingBox())!;
  const win = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
  expect(box.height).toBe(30);
  expect(box.x).toBe(0);
  expect(box.width).toBe(win.w);
  expect(Math.round(box.y + box.height)).toBe(win.h);
  // Under the rail, the sidebar and the content (they end where it starts).
  for (const l of [page.getByTestId("rail"), page.locator("main").first()]) {
    const b = (await l.boundingBox())!;
    expect(Math.round(b.y + b.height)).toBeLessThanOrEqual(Math.round(box.y));
  }

  // "Used": the sidebar's 5-hour share, as a bare percent ("42% used" → "42%", "—" → "—").
  const usage = bar.getByTestId("status-usage");
  if ((await usage.count()) > 0) {
    const sidebar = (await page.getByTestId("usage-five-hour-text").textContent())?.trim() ?? "";
    await expect(bar.getByTestId("status-usage-percent")).toHaveText(sidebar.replace(" used", ""));
    await expect(usage).toContainText("Used");
    await expect(usage.locator("svg")).toHaveCount(1);
    await expectHint(page, "status-usage", "Claude usage this 5-hour window");
  }

  await expect(bar.getByTestId("status-refresh")).toBeVisible();
  await expect(bar.getByTestId("status-keep-awake")).toBeVisible();
  await expect(bar.getByTestId("status-shortcuts")).toBeVisible();
  await expect(bar.getByTestId("status-terminals-count")).toHaveText(/^\d+$/, { timeout: UI_MS });
  await expect(bar.getByTestId("status-mcp-count")).toHaveText(/^\d+$/, { timeout: UI_MS });
  await expect(bar.getByTestId("status-machines-count")).toHaveText(/^\d+$/, { timeout: UI_MS });
  // No self-update repo in a scratch home: no update to show.
  await expect(bar.getByTestId("status-update")).toHaveCount(0);
  // Every item is at least the 24 px hit target.
  for (const id of ["status-refresh", "status-keep-awake", "status-shortcuts", "status-terminals", "status-mcp", "status-machines"]) {
    const b = (await bar.getByTestId(id).boundingBox())!;
    expect(b.height, id).toBeGreaterThanOrEqual(24);
    expect(b.width, id).toBeGreaterThanOrEqual(24);
  }

  await expectHint(page, "status-refresh", "Refresh");
  await expectHint(page, "status-keep-awake", /^Keep this Mac awake while agents run/);
  await expectHint(page, "status-shortcuts", "Keyboard shortcuts");
  await expectHint(page, "status-terminals", /^Terminal sessions: \d+$/);
  await expectHint(page, "status-mcp", /^MCP servers connected: \d+$/);
  await expectHint(page, "status-machines", /^Machines busy: \d+$/);
  await page.mouse.move(0, 0);

  // Refresh runs and settles (Usage's Check now, then the counts again).
  await bar.getByTestId("status-refresh").click();
  await expect(bar.getByTestId("status-refresh")).toBeEnabled({ timeout: UI_MS });
  await bar.screenshot({ path: test.info().outputPath("status-bar.png") });
  await screenshot(page, "status-bar-layout", "window");
  evidence("status-bar-layout", { height: box.height, width: box.width, window: win });
});

test("status-bar-actions", async () => {
  const page = await setup();
  const bar = page.getByTestId("status-bar");

  await bar.getByTestId("status-shortcuts").click();
  const spotlight = page.getByTestId("spotlight");
  await expect(spotlight).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("spotlight-input")).toHaveValue(">");
  await page.keyboard.press("Escape");
  await expect(spotlight).toHaveCount(0, { timeout: UI_MS });

  await bar.getByTestId("status-keep-awake").click();
  await expect(page.getByTestId("settings-power")).toBeVisible({ timeout: UI_MS });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("settings-power")).toHaveCount(0, { timeout: UI_MS });

  await bar.getByTestId("status-mcp").click();
  await expect(page.locator('[data-testid="settings-tab"][data-tab="mcp"]')).toHaveAttribute("aria-selected", "true", { timeout: UI_MS });
  await page.keyboard.press("Escape");

  await bar.getByTestId("status-machines").click();
  await expect(page.locator('[data-testid="settings-tab"][data-tab="machines"]')).toHaveAttribute("aria-selected", "true", { timeout: UI_MS });
  await page.keyboard.press("Escape");

  if ((await bar.getByTestId("status-usage").count()) > 0) {
    await bar.getByTestId("status-usage").click();
    await expect(page.getByTestId("usage-panel")).toBeVisible({ timeout: UI_MS });
  }
  evidence("status-bar-actions", { ok: true });
});

test("status-bar-themes", async () => {
  test.setTimeout(120_000);
  const page = await setup();
  const bar = page.getByTestId("status-bar");
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    const { color, muted } = await bar.evaluate((el) => {
      const probe = document.createElement("span");
      probe.style.color = "var(--text-muted)";
      el.append(probe);
      const muted = getComputedStyle(probe).color;
      probe.remove();
      return { color: getComputedStyle(el).color, muted };
    });
    expect(color, theme.id).toBe(muted);
    await bar.screenshot({ path: test.info().outputPath(`status-bar-${theme.id}.png`) });
  }
  evidence("status-bar-themes", { themes: DS_THEMES.length });
});
