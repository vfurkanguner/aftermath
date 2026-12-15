// Release updates (card 2026-12-15, "Release updates from GitHub Releases replace self-update").
// The app's one update path is the public GitHub Releases; the rail's update tile is active only
// while a newer release is available. A dev build (the one these tests launch) checks no release,
// so here it is always "no update": the tile must be inactive and the install RPC a no-op. The
// active path (a newer release, verify, swap, relaunch) is covered by the server's unit tests
// (packages/server/src/release-update) and the tile's states by apps/web/src/shell/rail-bottom.test.tsx.
//  - release-update-tile-inactive: the tile is dimmed, has no dot, is aria-disabled and labelled
//    "Up to date"; its tooltip says "Up to date"; a click opens nothing; the status bar shows no
//    update chip.
//  - release-update-install-noop: the owner's InstallReleaseUpdate without an update answers and
//    changes nothing: the app keeps running and the tile stays inactive.
//  - release-update-no-old-section: Settings › General has no section of the removed rebuild-from-main
//    mechanism (no source repo field).
//
// Safety: scratch homes only (`homeOf`), hidden windows, the scripted agent.
import { expect, type Page, test } from "@playwright/test";
import { seedDemoWorkspace } from "./helpers/demo-seed";
import { rawRpc } from "./helpers/observe";
import { closeApp, disposeTracker, homeOf, launchTracked, newTracker, UI_MS, type P10Env } from "./helpers/phase10";
import { closeSettings, openSettings } from "./helpers/phase9";
import { createReporter } from "./helpers/report";

const { screenshot, record, writeReport } = createReporter("release-update");
const tr = newTracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

/** The demo workspace, launched (a dev build: no release check, so no update). */
async function setup(): Promise<Page> {
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  seedDemoWorkspace(h.dataDir, h.home);
  const { page } = await launchTracked(tr, h);
  await expect(page.getByTestId("rail")).toBeVisible({ timeout: UI_MS });
  return page;
}

/** The tile as it is without an update. */
async function expectInactive(page: Page): Promise<void> {
  const tile = page.getByTestId("rail").getByTestId("rail-update");
  await expect(tile).toBeVisible({ timeout: UI_MS });
  await expect(tile).toHaveAttribute("data-update", "false");
  await expect(tile).toHaveAttribute("aria-disabled", "true");
  await expect(tile).toHaveAttribute("aria-label", "Up to date");
  await expect(tile.getByTestId("rail-update-dot")).toHaveCount(0);
}

test("release-update-tile-inactive", async () => {
  test.setTimeout(120_000);
  const page = await setup();
  await expectInactive(page);
  const tile = page.getByTestId("rail").getByTestId("rail-update");
  // Dimmed: drawn at half opacity, unlike the lit tile.
  const opacity = await tile.evaluate((el) => Number(getComputedStyle(el).opacity));
  expect(opacity).toBeLessThan(1);

  // The tooltip still shows on hover (aria-disabled, not disabled) and says it is up to date.
  await tile.hover();
  const tip = page.getByRole("tooltip").first();
  await expect(tip).toBeVisible({ timeout: UI_MS });
  await expect(tip).toContainText("Up to date");
  await screenshot(page, "release-update-tile-inactive", "tooltip");
  await page.mouse.move(600, 400);

  // A click does nothing: no Settings, the tile unchanged.
  // Playwright refuses an aria-disabled target; a forced click is the owner's click anyway.
  await tile.click({ force: true });
  await expect(page.getByTestId("settings-panel")).toHaveCount(0);
  await expectInactive(page);

  // The status bar's update chip shows only with an update.
  await expect(page.getByTestId("status-bar")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("status-bar").getByTestId("status-update")).toHaveCount(0);
});

test("release-update-install-noop", async () => {
  test.setTimeout(120_000);
  const page = await setup();
  await expectInactive(page);
  // The owner's "Restart to update" with no update: answered, nothing downloads or restarts.
  const exit = await rawRpc(page, "InstallReleaseUpdate", {});
  expect(exit.ok).toBe(true);
  // Still the same running app: the rail and the tile, as they were.
  await expect(page.getByTestId("rail")).toBeVisible({ timeout: UI_MS });
  await expectInactive(page);
  await screenshot(page, "release-update-install-noop", "after");
});

test("release-update-no-old-section", async () => {
  test.setTimeout(120_000);
  const page = await setup();
  const panel = await openSettings(page, "general");
  // The removed mechanism's section (its source repo field, its "rebuild from main" line) is gone.
  await expect(panel.getByText(/self.?update/i)).toHaveCount(0);
  await expect(panel.getByText(/rebuild from main|source repo/i)).toHaveCount(0);
  await screenshot(page, "release-update-no-old-section", "general");
  await closeSettings(page);
});
