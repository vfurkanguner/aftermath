// Metrics 2 (roadmap C4), on the real built app: the side panel's Metrics tab and the seeded
// "Daily board report" task. The merge queue's and the harness's writes (a merged card, a stuck
// card) go straight into the database while the app is closed, through 0058's triggers, as in
// phase-13-board-metrics.spec.ts; the relaunch's first scheduler tick seeds the report task.
//
// How this can fail (written before the code):
// - the Metrics kind is missing from the side panel's launcher, or its tab never loads the numbers;
// - the Today / 7 days / 30 days switch does not change the period, or loses the numbers;
// - a number does not open the cards behind it (or opens the wrong ones);
// - the report task is not seeded for a project with cards, or BoardReports does not find it;
// - Run now makes no report, or the panel does not show it (headline and text);
// - the report's switch does not turn the scheduled task off.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { rawRpc } from "./helpers/observe";
import { launchTracked } from "./helpers/phase10";
import {
  closeApp,
  disposeTracker,
  newTracker,
  openColumn,
  openThreadPanel,
  p11,
  setupP10,
  setWindowSize,
  threadOf,
  UI_MS,
  WIDE_WINDOW,
  type P10Env,
} from "./helpers/phase11";

const { screenshot, record, writeReport } = p11;
const tr = newTracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

type Reports = {
  reports: { id: string; headline: string; text: string; merged: { title: string }[]; stuck: { title: string; reason: string; action: string }[] }[];
  task: { id: string; enabled: boolean; words: string } | null;
};

async function reportsOf(page: Page, projectId: string): Promise<Reports> {
  const r = await rawRpc(page, "BoardReports", { projectId });
  expect(r.ok, "BoardReports").toBe(true);
  return (r as { ok: true; value: Reports }).value;
}

/** The app closed: runs statements on its database, one by one (each fires the `cards` triggers). */
function writeDb(dataDir: string, statements: ReadonlyArray<readonly [string, ...(string | number)[]]>): void {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    for (const [sql, ...params] of statements) db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

/** Opens the chat's column on a new Metrics tab. */
async function openMetrics(page: Page): Promise<Locator> {
  await openColumn(page);
  if ((await page.getByTestId("side-kind-card").count()) === 0) await page.getByTestId("side-new-tab").click();
  await page.locator('[data-testid="side-kind-card"][data-kind="metrics"]').click();
  const tab = page.getByTestId("metrics-tab");
  await expect(tab).toBeVisible({ timeout: UI_MS });
  return tab;
}

const number = (tab: Locator, id: string): Locator => tab.locator(`[data-testid="metrics-number"][data-metric="${id}"]`);

test("metrics-tab-ranges-card-links-and-daily-report", async () => {
  test.setTimeout(120_000);
  let e: P10Env = await setupP10(tr);
  const create = async (title: string): Promise<string> => {
    const r = await rawRpc(e.page, "CreateCard", { projectId: e.projectId, column: "todo", title });
    expect(r.ok, `CreateCard ${title}`).toBe(true);
    return (r as { ok: true; value: { id: string } }).value.id;
  };
  const merged = await create("metrics2 merged card");
  const stuck = await create("metrics2 stuck card");

  // What the merge queue and the harness would write (no worker runs in this spec).
  await closeApp(tr, e);
  writeDb(e.dataDir, [
    ["UPDATE cards SET column_id = 'merge', rank = 'zz8' WHERE id = ?", merged],
    ["UPDATE cards SET merge_state = 'queued' WHERE id = ?", merged],
    ["UPDATE cards SET merge_state = 'merging' WHERE id = ?", merged],
    ["UPDATE cards SET merge_state = 'merged', merged_sha = 'abc1234' WHERE id = ?", merged],
    ["UPDATE cards SET column_id = 'done', rank = 'zz9' WHERE id = ?", merged],
    ["UPDATE cards SET attention = 'harness-error', last_error = 'sandbox denied' WHERE id = ?", stuck],
  ]);
  const launched = await launchTracked(tr, e.h);
  e = { ...e, launched, app: launched.app, page: launched.page };
  const page = e.page;
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);

  // The boot's tick seeds the project's report task (it has cards), on, every day at 09:00.
  await expect.poll(async () => (await reportsOf(page, e.projectId)).task, { timeout: UI_MS }).toMatchObject({ enabled: true, words: "Every day at 09:00" });
  const taskId = (await reportsOf(page, e.projectId)).task!.id;

  const thread = await threadOf(page, e.projectId, "metrics chat");
  await openThreadPanel(page, thread);
  const tab = await openMetrics(page);

  // 7 days by default: the numbers of the merged and the stuck card.
  await expect(tab).toHaveAttribute("data-load", "done", { timeout: UI_MS });
  await expect(tab).toHaveAttribute("data-range", "7d");
  await expect(number(tab, "merged").getByTestId("metrics-value")).toHaveText("1");
  await expect(number(tab, "stuck").getByTestId("metrics-value")).toHaveText("1");
  await expect(number(tab, "reverted").getByTestId("metrics-value")).toHaveText("0");
  await expect(number(tab, "yield").getByTestId("metrics-value")).toHaveText("100%");
  await expect(tab.locator('[data-testid="metrics-stall"][data-reason="harness-error"]')).toContainText("×1");

  // The period switch: Today, then 30 days; the numbers stay (both cards are from today).
  await page.getByTestId("metrics-range-today").click();
  await expect(tab).toHaveAttribute("data-range", "today");
  await expect(tab).toHaveAttribute("data-load", "done", { timeout: UI_MS });
  await expect(number(tab, "merged").getByTestId("metrics-value")).toHaveText("1");
  await page.getByTestId("metrics-range-30d").click();
  await expect(tab).toHaveAttribute("data-range", "30d");
  await expect(number(tab, "stuck").getByTestId("metrics-value")).toHaveText("1");

  // A number opens the cards behind it; another number switches the list.
  await number(tab, "merged").click();
  await expect(number(tab, "merged")).toHaveAttribute("aria-pressed", "true");
  const list = tab.getByTestId("metrics-cards");
  await expect(list.getByTestId("metrics-card")).toHaveCount(1);
  await expect(list.locator(`[data-testid="metrics-card"][data-card-id="${merged}"]`)).toContainText("metrics2 merged card");
  await number(tab, "stuck").click();
  await expect(list.getByTestId("metrics-card")).toHaveCount(1);
  await expect(list.locator(`[data-testid="metrics-card"][data-card-id="${stuck}"]`)).toContainText("metrics2 stuck card");
  // The stall reason opens its cards too.
  await tab.locator('[data-testid="metrics-stall"][data-reason="harness-error"]').click();
  await expect(list.locator(`[data-testid="metrics-card"][data-card-id="${stuck}"]`)).toBeVisible();
  await screenshot(page, "metrics-tab-ranges-card-links-and-daily-report", "numbers");

  // The daily report: none yet; the task's switch is on.
  const reports = page.getByTestId("metrics-reports");
  await expect(reports).toContainText("No report yet");
  const toggle = page.getByTestId("metrics-report-switch");
  await expect(toggle).toHaveAttribute("aria-checked", "true");

  // Run now: a report is stored (no agent turn) and the panel shows it after a refresh.
  const ran = await rawRpc(page, "RunScheduledTaskNow", { taskId });
  expect(ran.ok, "RunScheduledTaskNow").toBe(true);
  await expect.poll(async () => (await reportsOf(page, e.projectId)).reports.length, { timeout: UI_MS }).toBe(1);
  const stored = (await reportsOf(page, e.projectId)).reports[0]!;
  expect(stored.headline).toBe("1 merged, 1 stuck");
  expect(stored.merged.map((c) => c.title)).toEqual(["metrics2 merged card"]);
  expect(stored.stuck.map((c) => c.title)).toEqual(["metrics2 stuck card"]);
  await page.getByTestId("metrics-refresh").click();
  const card = reports.locator(`[data-testid="metrics-report"][data-report-id="${stored.id}"]`);
  await expect(card).toBeVisible({ timeout: UI_MS });
  await expect(card.getByTestId("metrics-report-headline")).toHaveText("1 merged, 1 stuck");
  await expect(card.getByTestId("metrics-report-text")).toContainText("Merged: “metrics2 merged card”.");
  await expect(card.getByTestId("metrics-report-text")).toContainText("“metrics2 stuck card”");
  await expect(card.getByTestId("metrics-report-text")).toContainText("Spent:");

  // The switch turns the scheduled task off (and the panel reads it back).
  await toggle.click();
  await expect.poll(async () => (await reportsOf(page, e.projectId)).task?.enabled, { timeout: UI_MS }).toBe(false);
  await expect(toggle).toHaveAttribute("aria-checked", "false", { timeout: UI_MS });
  await screenshot(page, "metrics-tab-ranges-card-links-and-daily-report", "report");
});
