// Release updates (card 2026-12-15, "Release updates from GitHub Releases replace self-update").
// The app's one update path is the public GitHub Releases; the update is the status bar's pill
// (UI v3: it left the rail), shown only while a newer release is available. A dev build (the one
// these tests launch) checks no release, so here it is always "no update": no pill, and the
// install RPC a no-op. The active path (a newer release, verify, swap, relaunch) is covered by the
// server's unit tests (packages/server/src/release-update) and the states by
// apps/web/src/shell/rail-update.test.ts (`updateTile`).
//  - release-update-tile-inactive: no update pill in the status bar, and no update tile in the
//    rail.
//  - release-update-install-noop: the owner's InstallReleaseUpdate without an update answers and
//    changes nothing: the app keeps running and there is still no pill.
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
  await expect(page.getByTestId("sidebar")).toBeVisible({ timeout: UI_MS });
  return page;
}

/** No update: the status bar shows no update pill. */
async function expectInactive(page: Page): Promise<void> {
  await expect(page.getByTestId("status-bar")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("status-bar").getByTestId("status-refresh")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("status-bar").getByTestId("status-update")).toHaveCount(0);
}

test("release-update-tile-inactive", async () => {
  test.setTimeout(120_000);
  const page = await setup();
  await expectInactive(page);
  await page.getByTestId("status-bar").screenshot({ path: test.info().outputPath("status-bar.png") });
  await screenshot(page, "release-update-tile-inactive", "status-bar");
});

test("release-update-install-noop", async () => {
  test.setTimeout(120_000);
  const page = await setup();
  await expectInactive(page);
  // The owner's "Restart to update" with no update: answered, nothing downloads or restarts.
  const exit = await rawRpc(page, "InstallReleaseUpdate", {});
  expect(exit.ok).toBe(true);
  // Still the same running app: the sidebar and the status bar, as they were.
  await expect(page.getByTestId("sidebar")).toBeVisible({ timeout: UI_MS });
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

// A dev build has no updates: the page's own preview hook (diagnostics runs only) shows each state.
test("release-update-toast-states", async () => {
  test.setTimeout(120_000);
  const page = await setup();
  const toast = page.getByTestId("update-toast");
  const show = (view: unknown) => page.evaluate((v) => (window as unknown as { __aftermathUpdate: (v: unknown) => void }).__aftermathUpdate(v), view);
  await expect(toast).toHaveCount(0);

  await show({ state: "downloading", version: "9.9.9", received: 74 * 1024 * 1024, total: 120 * 1024 * 1024 });
  await expect(toast).toContainText("Downloading Aftermath 9.9.9");
  await expect(toast.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "62");
  await expect(toast).toContainText("74 of 120 MB");
  await screenshot(page, "release-update-toast-states", "downloading");

  await show({ state: "failed", version: "9.9.9", cause: "download", message: "ECONNRESET" });
  await expect(toast).toContainText("The update didn’t download");
  await toast.getByTestId("update-toast-details-toggle").click();
  await expect(toast.getByTestId("update-toast-details")).toHaveText("ECONNRESET");
  await expect(toast.getByTestId("update-toast-go")).toHaveText("Try again");
  await screenshot(page, "release-update-toast-states", "failed");

  await show({ state: "available", version: "9.9.9", downloaded: true });
  await expect(toast).toContainText("Aftermath 9.9.9 is ready");
  await expect(toast.getByTestId("update-toast-go")).toHaveText("Restart");
  await screenshot(page, "release-update-toast-states", "ready");
  await toast.getByTestId("update-toast-later").click();
  await expect(toast).toHaveCount(0);
});

// A tab that breaks shows it in the tab alone, and comes back with Reload tab.
test("tab-crash-stays-in-the-tab", async () => {
  test.setTimeout(120_000);
  const page = await setup();
  await page.getByTestId("thread-row").first().click();
  const panel = page.locator('[data-panel-kind="thread"]');
  await expect(panel).toBeVisible({ timeout: UI_MS });
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("aftermath:crash-tab", { detail: "chat" })));
  const crashed = page.getByTestId("tab-crashed");
  await expect(crashed).toContainText("This tab stopped working");
  await expect(crashed).toContainText("The thread itself is safe");
  await expect(page.getByTestId("sidebar")).toBeVisible();
  await screenshot(page, "tab-crash-stays-in-the-tab");
  await crashed.getByTestId("tab-crashed-reload").click();
  await expect(panel).toBeVisible({ timeout: UI_MS });
  await expect(crashed).toHaveCount(0);
});
