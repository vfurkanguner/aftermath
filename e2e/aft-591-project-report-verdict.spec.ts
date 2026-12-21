// AFT-591: a project whose suite is not e2e (Rovenue: Playwright with its own reporters, its API's
// ERROR logs printed through the runner) is judged from its own report, or from its exit code when
// it writes none the board reads; when the board cannot judge, the reason it shows is the runner's
// own error, never the app's log line.
//
// How this can fail (written before the code):
// - a passing Playwright suite (exit 0) lands in "Test error" because no `report-1` report.json exists;
// - its failing tests are not listed (the Playwright report is not read), or it shows as an error;
// - the reason a real error shows is the API's "webhook job failed", not Playwright's own line.
//
// The E2E command is a stand-in (`tools/playwright-shaped.mjs <mode>`), run by the real board on the
// fixture project; no agent turn (`testTurn: never`). Evidence holds columns, badges and counts only.
import { expect, test } from "@playwright/test";
import { card, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { COPY_TESTS_FAILED, detailOf, disposeP13, newP13Tracker, p13, setupP13E2e, setWindowSize, TEST_RUN_MS, UI_MS, waitColumn, WINDOW_WIDE, type P13Env } from "./helpers/phase13";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

/** The board's test settings for the fixture project: the stand-in runner in `mode`, no agent turn. */
const useRunner = async (e: P13Env, mode: string): Promise<void> => {
  const exit = await rawRpc(e.page, "SetTestSettings", {
    projectId: e.projectId,
    e2eCommand: `node tools/playwright-shaped.mjs ${mode}`,
    testTurn: "never",
  });
  expect(exit.ok, `SetTestSettings ${JSON.stringify(exit)}`).toBe(true);
};

const drawerOf = async (e: P13Env, title: string) => {
  await card(e.page, title).getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  return drawer;
};

/** Every app log line the stand-in prints; none may be the reason the board shows. */
const APP_LOG = /webhook job failed|store credential/;

test("aft-591-playwright-json-pass", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  await useRunner(e, "json-pass");
  const title = "playwright json pass";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "test", 0);
  // Rovenue's shape: exit 0, a Playwright report, the API's ERROR lines in the output → Done.
  await waitColumn(e.page, title, "done", TEST_RUN_MS);
  const d = await detailOf(e, c.id);
  expect(d.card.badge).toBeNull();
  expect(d.lastError).toBeNull();
  expect(d.testReport).toMatchObject({ passed: 2, failed: 0, failures: [] });
  await screenshot(e.page, "aft-591-playwright-json-pass", "done");
  evidence("aft-591-playwright-json-pass", { column: "done", passed: 2, failed: 0 });
});

test("aft-591-playwright-json-fail", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  await useRunner(e, "json-fail");
  const title = "playwright json fail";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "test", 0);
  // A failing Playwright suite: failed (back to In progress), its failing test named from its report.
  await waitColumn(e.page, title, "in_progress", TEST_RUN_MS);
  await expect(card(e.page, title)).toHaveAttribute("data-badge", "tests-failed", { timeout: UI_MS });  const d = await detailOf(e, c.id);
  expect(d.lastError).toBe(COPY_TESTS_FAILED);
  expect(d.testReport).toMatchObject({ passed: 1, failed: 1 });
  expect(d.testReport!.failures).toHaveLength(1);
  expect(d.testReport!.failures[0]).toMatchObject({ name: "billing.spec.ts › checkout › refunds", message: "expect(received).toBe(expected)" });
  await screenshot(e.page, "aft-591-playwright-json-fail", "in-progress");
  evidence("aft-591-playwright-json-fail", { column: "in_progress", badge: "tests-failed", passed: 1, failed: 1 });
});

test("aft-591-exit-zero-no-report", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  await useRunner(e, "no-report");
  const title = "playwright list reporter only";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "test", 0);
  // No report the board reads (list + HTML reporters): exit 0 passes, never "Test error" with an API log.
  await waitColumn(e.page, title, "done", TEST_RUN_MS);
  const d = await detailOf(e, c.id);
  expect(d.card.badge).toBeNull();
  expect(d.lastError).toBeNull();
  expect(d.testReport).toMatchObject({ passed: 3, failed: 0 });
  evidence("aft-591-exit-zero-no-report", { column: "done", passed: 3 });
});

test("aft-613-undecodable-e2e-report-is-a-test-error-not-a-pass", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  await useRunner(e, "report-drift");
  const title = "e2e report schema drifted";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "test", 0);
  // e2e's report.json is there but the board cannot read it: Test error naming that, never Done.
  await expect(card(e.page, title)).toHaveAttribute("data-badge", "test-error", { timeout: TEST_RUN_MS });
  const d = await detailOf(e, c.id);
  expect(d.card.column).toBe("test");
  expect(d.lastError).toContain("report.json is there but the board cannot read it");
  const drawer = await drawerOf(e, title);
  await expect(drawer.getByTestId("drawer-last-error")).toContainText("the board cannot read it", { timeout: UI_MS });
  await screenshot(e.page, "aft-613-undecodable-e2e-report-is-a-test-error-not-a-pass", "drawer");
  evidence("aft-613-undecodable-e2e-report-is-a-test-error-not-a-pass", { column: "test", badge: "test-error" });
});

test("aft-591-runner-error-reason", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  await setWindowSize(e, WINDOW_WIDE);
  await useRunner(e, "runner-error");
  const title = "playwright web server timeout";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "test", 0);
  // The board cannot judge (exit 1, no report): Test error, with Playwright's own line as the reason.
  await expect(card(e.page, title)).toHaveAttribute("data-badge", "test-error", { timeout: TEST_RUN_MS });
  const d = await detailOf(e, c.id);
  expect(d.card.column).toBe("test");
  expect(d.lastError).toContain("Error: Timed out waiting 240000ms from config.webServer.");
  expect(d.lastError).not.toMatch(APP_LOG);
  const drawer = await drawerOf(e, title);
  const reason = drawer.getByTestId("drawer-last-error");
  await expect(reason).toContainText("Timed out waiting 240000ms from config.webServer.", { timeout: UI_MS });
  await expect(reason).not.toContainText("webhook job failed");
  await expect(reason).not.toContainText("store credential");
  await screenshot(e.page, "aft-591-runner-error-reason", "drawer");
  evidence("aft-591-runner-error-reason", { column: "test", badge: "test-error", reasonIsRunners: true });
});
