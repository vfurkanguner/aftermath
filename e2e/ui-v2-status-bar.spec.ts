// Status bar (Goal 1 item 6).
// On the real built app with the demo workspace.
//  - status-bar-layout: 32 px on the chrome under the rounded panel, aligned to its edges (UI v3
//    StatusBarSlack: from 8 px from the window's left edge to 8 px from the window's, 2 px above its foot),
//    in Inter. The usage chip shows the same 5-hour share as the sidebar's 5-hour bar; refresh,
//    keep awake, shortcuts, terminals, MCP servers and machines are there with their counts; no
//    update chip without a newer release. Each item names itself in a tooltip.
//  - status-bar-actions: shortcuts opens the Spotlight's commands; keep awake opens Settings ›
//    General's Power row; MCP servers opens Settings › MCP servers; machines opens Settings ›
//    Machines; the usage chip opens the usage popover (each account's meters), whose "Open usage" opens Usage.
//  - status-bar-themes: the bar in every theme, in the theme's muted text colour.
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent.
import { expect, type Page, test } from "@playwright/test";
import { SECOND_ACCOUNT, seedDemoWorkspace } from "./helpers/demo-seed";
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
  const panel = (await page.getByTestId("shell-panel").boundingBox())!;
  expect(box.height).toBe(32);
  // Aligned to the panel's edges, on the chrome under it.
  expect(Math.round(box.x)).toBe(Math.round(panel.x));
  expect(Math.round(box.x + box.width)).toBe(Math.round(panel.x + panel.width));
  expect(Math.round(win.h - (box.y + box.height))).toBe(2);
  // Under the sidebar and the content (they end where it starts).
  for (const l of [page.getByTestId("shell-panel"), page.locator("main").first()]) {
    const b = (await l.boundingBox())!;
    expect(Math.round(b.y + b.height)).toBeLessThanOrEqual(Math.round(box.y));
  }
  // Inter (bundled with the app), whatever the interface font is.
  expect(await bar.evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(/^Inter,/);
  // The bundled face has loaded (the CSP lets the app's own font files through).
  await expect
    .poll(() => page.evaluate(() => [...document.fonts].some((f) => f.family.replace(/"/g, "") === "Inter" && f.style === "normal" && f.status === "loaded")))
    .toBe(true);

  // The usage chip: always there (the only way into Usage now the sidebar has no 5-hour bar); it leads
  // with what is left of the selected Claude account's 5-hour window, a bare percent or "—".
  const usage = bar.getByTestId("status-usage");
  await expect(usage).toBeVisible();
  await expect(page.getByTestId("sidebar").getByTestId("usage-five-hour-text")).toHaveCount(0);
  await expect(usage.getByTestId("usage-five-hour-text")).toHaveText(/^(\d+%|—)$/);
  await expect(usage.getByTestId("status-usage-percent")).toHaveText(/^(\d+%|—)$/);
  // No reading yet in the demo: a bare dash, with no "left" after it.
  if ((await usage.getByTestId("status-usage-percent").textContent()) === "—") await expect(usage).not.toContainText("left");
  else await expect(usage).toContainText("left");
  // The demo has a Claude account only: its logo, then its share.
  await expect(usage.getByTestId("status-usage-logo")).toHaveCount(1);
  await expect(usage.getByTestId("status-usage-logo")).toHaveAttribute("data-kind", "claude");
  await expectHint(page, "status-usage", "Claude usage left in this 5-hour window");

  await expect(bar.getByTestId("status-refresh")).toBeVisible();
  await expect(bar.getByTestId("status-keep-awake")).toBeVisible();
  await expect(bar.getByTestId("status-shortcuts")).toBeVisible();
  await expect(bar.getByTestId("status-terminals-count")).toHaveText(/^\d+$/, { timeout: UI_MS });
  await expect(bar.getByTestId("status-mcp-count")).toHaveText(/^\d+$/, { timeout: UI_MS });
  await expect(bar.getByTestId("status-machines-count")).toHaveText(/^\d+$/, { timeout: UI_MS });
  // A dev build checks no release: no update to show.
  await expect(bar.getByTestId("status-update")).toHaveCount(0);
  // Every item is at least the 24 px hit target.
  for (const id of ["status-refresh", "status-keep-awake", "status-shortcuts", "status-terminals", "status-mcp", "status-machines"]) {
    const b = (await bar.getByTestId(id).boundingBox())!;
    expect(b.height, id).toBeGreaterThanOrEqual(24);
    expect(b.width, id).toBeGreaterThanOrEqual(24);
  }

  await expectHint(page, "status-refresh", "Refresh");
  await expectHint(page, "status-keep-awake", /^Keep this Mac awake while agents run/);
  await expectHint(page, "status-shortcuts", "Keyboard shortcuts ⌘/");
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
  const shortcuts = page.getByTestId("keyboard-shortcuts");
  await expect(shortcuts.getByTestId("keyboard-shortcut")).toHaveCount(16, { timeout: UI_MS });
  await screenshot(page, "status-bar-actions", "shortcuts");
  await shortcuts.getByTestId("keyboard-shortcuts-search").fill("split");
  await expect(shortcuts.getByTestId("keyboard-shortcut")).toHaveText([/^Split right/, /^Split down/]);
  await page.keyboard.press("Escape");
  await expect(shortcuts).toHaveCount(0, { timeout: UI_MS });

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

  await bar.getByTestId("status-usage").click();
  const pop = page.getByTestId("status-usage-popover");
  await expect(pop).toBeVisible({ timeout: UI_MS });
  // Above the chip, growing upward from the bar.
  const popBox = (await pop.boundingBox())!;
  expect(popBox.y + popBox.height).toBeLessThanOrEqual((await bar.boundingBox())!.y);
  // Every signed-in account is listed, in a list that scrolls; one with no reading yet says so.
  await expect(pop.getByTestId("status-usage-accounts-list")).toHaveCSS("overflow-y", "auto");
  const work = pop.locator(`[data-testid="status-usage-account"][data-account-id="${SECOND_ACCOUNT.id}"]`);
  await expect(work.getByTestId("status-usage-no-reading")).toHaveText("No usage reading yet");
  await screenshot(page, "status-bar-actions", "usage-popover");
  await pop.getByTestId("open-usage").click();
  await expect(pop).toBeHidden({ timeout: UI_MS });
  await expect(page.getByTestId("usage-panel")).toBeVisible({ timeout: UI_MS });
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
