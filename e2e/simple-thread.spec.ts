// A simpler thread, on the real built app: the agent's words stay on show, all its work is one live
// line, and the line opens to a plain row for each thing done; a task list has the line's place.
//
// How this can fail (written before the code was run): a command shows beside the words; the line
// opens by itself when something fails; the box closes or loses its rows as steps land; a waiting
// turn still looks at work.
import { dirname } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { disposeP13, newP13Tracker, UI_MS } from "./helpers/phase13";
import { addProject, launchChat, makeGitRepo, send } from "./helpers/project";
import { createReporter } from "./helpers/report";

const { screenshot: take, record, writeReport } = createReporter("simple-thread");
/** The newest frame, with the seconds that just rolled in. */
const screenshot = async (page: Page, name: string, step: string): Promise<void> => {
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => setTimeout(() => requestAnimationFrame(done), 400))));
  await take(page, name, step);
};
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
const activity = (page: Page) => page.getByTestId("turn-activity");
const box = (page: Page) => page.getByTestId("turn-steps-box");

test("all-the-work-is-one-line", async () => {
  const page = await open();
  await send(page, "simple-work");

  // Its words stay; its work is one line under them, in plain words and closed.
  await expect(activity(page)).toContainText("Running the queue checks", { timeout: UI_MS });
  await expect(page.getByTestId("message-assistant")).toContainText("I am moving it onto the job.");
  await expect(page.getByTestId("turn-running")).toHaveCount(1);
  await expect(page.getByTestId("tool-row")).toHaveCount(0);
  await expect(page.getByText("pnpm test queue")).toHaveCount(0);
  await screenshot(page, "all-the-work-is-one-line", "working");

  // Checks that did not pass open nothing: the agent is on it.
  await expect(activity(page)).toContainText("Reading retry.ts", { timeout: UI_MS });
  await expect(box(page)).toHaveCount(0);
  await page.getByTestId("turn-steps-live").click();
  await expect(box(page)).toContainText("Read 2 files");
  await expect(box(page)).toContainText("queue.ts");
  await screenshot(page, "all-the-work-is-one-line", "opened");

  // It stays open as the work goes on.
  await expect(activity(page)).toContainText("Running the queue checks", { timeout: 20_000 });
  await expect(box(page)).toContainText("Read 2 files");

  // Done: one quiet line over the words and the answer; what failed before it was fixed is not told.
  await expect(page.getByTestId("turn-running")).toHaveCount(0, { timeout: UI_MS });
  await expect(page.getByTestId("message-assistant")).toContainText("A job keeps its time limit when it is tried again.");
  await expect(box(page)).toHaveCount(0);
  await expect(page.getByTestId("turn-steps-toggle")).toContainText("Worked for");
  await screenshot(page, "all-the-work-is-one-line", "done");
  await page.getByTestId("turn-steps-toggle").click();
  await expect(box(page)).toContainText("Read 2 files");
  await screenshot(page, "all-the-work-is-one-line", "done-opened");
});

test("a-task-list-is-the-line", async () => {
  const page = await open();
  await send(page, "simple-tasks");
  const card = page.getByTestId("turn-tasks");
  await expect(card).toContainText("Updating the checks", { timeout: UI_MS });
  await expect(card).toContainText("2 of 4");
  await expect(page.locator('[data-testid="turn-task"][data-state="done"]')).toHaveCount(2);
  await screenshot(page, "a-task-list-is-the-line", "working");
  await expect(page.getByTestId("composer-stop")).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId("turn-running")).toHaveCount(0, { timeout: UI_MS });
  await expect(page.getByTestId("message-assistant")).toContainText("Invoices show the tax now.");
});

test("it-says-when-it-waits-for-you", async () => {
  const page = await open();
  await page.getByTestId("permission-toggle").click();
  await expect(page.getByTestId("permission-toggle")).toHaveText("Ask");
  await send(page, "edit-inside");
  await expect(page.getByTestId("turn-awaiting-approval")).toHaveText("Waiting for your approval", { timeout: UI_MS });
  await expect(page.getByTestId("turn-running").locator("svg path").first()).toBeVisible();
  await expect(activity(page)).toHaveCount(0);
  await screenshot(page, "it-says-when-it-waits-for-you", "waiting");
  await page.getByTestId("approval-approve").click();
  await expect(page.getByTestId("turn-running")).toHaveCount(0, { timeout: UI_MS });
});
