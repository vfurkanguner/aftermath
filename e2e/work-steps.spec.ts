// A running turn's work as one plain list the live line ends (owner 2026-12-27, canvas "Work steps").
// On the real built app with the scripted agent.
//  - work-steps-live-list: kinds of work, what they were about, the running call only in the live
//    line, a failure open on its first lines, Stop at the end of the live line.
//  - work-steps-motion: a step that arrives moves once; opening the thread again and Reduce Motion do not.
//
// How this can fail (written before the code was run): the running call shows twice or not at all;
// a finished one never gets its row; history moves; the live line jumps as steps arrive.
import { dirname } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { disposeP13, newP13Tracker, UI_MS } from "./helpers/phase13";
import { addProject, launchChat, makeGitRepo, send } from "./helpers/project";
import { createReporter } from "./helpers/report";
import { openSteps } from "./helpers/steps";

const { screenshot, record, writeReport } = createReporter("work-steps");
const tr = newP13Tracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const open = async (): Promise<Page> => {
  const launched = await launchChat();
  tr.apps.push(launched);
  const repo = makeGitRepo();
  tr.dirs.push(dirname(repo));
  await addProject(launched, repo);
  await expect(launched.page.getByTestId("draft-thread")).toBeVisible({ timeout: UI_MS });
  return launched.page;
};

/** Notes the test id of every row a script moves. */
const watchRows = (page: Page): Promise<void> =>
  page.evaluate(() => {
    const w = window as unknown as { __rows: string[] };
    w.__rows = [];
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, frames, options) {
      const id = this.getAttribute("data-testid");
      if (id !== null) w.__rows.push(id);
      return animate.call(this, frames, options);
    };
  });
const STEP_ROWS = ["tool-row", "step-batch", "command-group", "reasoning"];
const rowsMoved = async (page: Page): Promise<string[]> => (await page.evaluate(() => (window as unknown as { __rows: string[] }).__rows)).filter((id) => STEP_ROWS.includes(id));

test("work-steps-live-list", async () => {
  test.setTimeout(90_000);
  const page = await open();
  await send(page, "work-steps");
  const list = page.getByTestId("turn-steps-card");
  const live = page.getByTestId("turn-running");
  const activity = page.getByTestId("turn-activity");

  // The running search is said once, by the live line.
  await expect(activity).toHaveText("Searching “runOn”", { timeout: UI_MS });
  await expect(list).not.toContainText("runOn");
  await expect(list).toContainText("Linear Get issue AFT-712");
  await expect(list).toContainText("List open tabs");
  await expect(list.getByTestId("step-batch")).toContainText("Read 3 files queue.ts, board.ts, merge.ts");
  const before = (await live.boundingBox())!;
  await screenshot(page, "work-steps-live-list", "running");
  const reads = list.getByTestId("step-batch");
  await reads.getByRole("button").first().click();
  await expect(reads.getByTestId("tool-row").first()).toContainText("queue.ts packages/server/src/kanban");
  await screenshot(page, "work-steps-live-list", "opened");
  await reads.getByRole("button").first().click();

  // Done: it takes the live line's place in the list.
  await expect(list).toContainText("Searched “runOn”", { timeout: UI_MS });
  await expect(list).toContainText("Edited app.ts +2 −1");
  await expect(activity).toContainText("Running the checks");

  const failed = list.locator('[data-testid="tool-row"][data-state="error"]');
  await expect(failed).toContainText("The checks did not pass 1 failed, 47 passed", { timeout: UI_MS });
  await expect(failed.getByTestId("step-failure")).toContainText("FAIL  queue.test.ts > keeps the time limit");
  await expect(failed.getByTestId("step-failure")).not.toContainText("Exit code");
  await screenshot(page, "work-steps-live-list", "failed");
  await failed.getByTestId("step-failure").getByRole("button").click();
  await expect(failed.getByTestId("tool-output")).toContainText("Exit code 1");
  await failed.getByRole("button").first().click();
  await expect(failed.getByTestId("tool-output")).toHaveCount(0);

  // The marks share one column and the live line ends the list, close under it.
  const marks = await page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="turn-steps-card"] > * [data-slot="step-glyph"], [data-testid="turn-running"] > span:first-child')].map((el) => Math.round(el.getBoundingClientRect().left)),
  );
  expect(new Set(marks).size, `marks at ${marks.join(",")}`).toBe(1);
  const [a, b] = [(await list.boundingBox())!, (await live.boundingBox())!];
  expect(b.y - (a.y + a.height)).toBeLessThanOrEqual(6);
  expect(b.height).toBe(before.height);

  await page.getByTestId("turn-stop").click();
  await expect(live).toHaveCount(0, { timeout: UI_MS });
  await openSteps(page);
  await screenshot(page, "work-steps-live-list", "ended");
});

test("work-steps-motion", async () => {
  test.setTimeout(90_000);
  const page = await open();
  await watchRows(page);
  await send(page, "work-steps");
  await expect(page.getByTestId("turn-activity")).toHaveText("Searching “runOn”", { timeout: UI_MS });
  // The thought, Linear, the unnamed tool, the first read (the later two join its row).
  const arrived = (await rowsMoved(page)).length;
  expect(arrived).toBeGreaterThanOrEqual(3);
  expect(arrived).toBeLessThanOrEqual(5);
  await expect(page.locator('[data-testid="tool-row"][data-state="error"]')).toBeVisible({ timeout: UI_MS });
  const all = (await rowsMoved(page)).length;
  // The search, the edit, the checks: once each.
  expect(all - arrived).toBe(3);

  // Opening a row, or the thread again, moves no step.
  await page.getByTestId("step-batch").getByRole("button").first().click();
  await expect(page.getByTestId("step-batch").getByTestId("tool-row")).toHaveCount(3);
  await page.reload();
  await expect(page.getByTestId("turn-steps-card")).toBeVisible({ timeout: UI_MS });
  await watchRows(page);
  await page.getByTestId("turn-steps-earlier").click();
  await expect(page.getByTestId("turn-steps-earlier")).toHaveCount(0);
  expect(await rowsMoved(page)).toEqual([]);
  await page.getByTestId("turn-stop").click();
  await expect(page.getByTestId("turn-running")).toHaveCount(0, { timeout: UI_MS });

  await page.emulateMedia({ reducedMotion: "reduce" });
  await send(page, "work-steps");
  await expect(page.getByTestId("turn-activity")).toHaveText("Searching “runOn”", { timeout: UI_MS });
  expect(await rowsMoved(page)).toEqual([]);
});
