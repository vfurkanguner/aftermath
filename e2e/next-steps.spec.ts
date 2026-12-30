import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, expect, type Locator, type Page } from "@playwright/test";
import type { Launched } from "./helpers/launch";
import { addProject, launchChat, makeGitRepo, send } from "./helpers/project";
import { createReporter } from "./helpers/report";

/*
 * The buttons under a thread's last reply go by what the reply is about: the agent's question gets
 * the answer it suggests, a job that failed gets "Find out why" and "Run it again". And an attached
 * image or video shows itself in the composer and the queue, not an icon.
 */

const { screenshot, record, writeReport } = createReporter("next-steps");

const UI_TIMEOUT_MS = 15_000;
const JOB_TIMEOUT_MS = 40_000;
const MEDIA = join(import.meta.dirname, "fixtures", "media");

let launched: Launched | undefined;
let repo: string | undefined;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  if (launched !== undefined && info.status !== "passed") await screenshot(launched.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await launched?.cleanup().catch(() => undefined);
  if (repo !== undefined) rmSync(dirname(repo), { recursive: true, force: true });
  launched = undefined;
  repo = undefined;
});
test.afterAll(() => writeReport());

async function open(): Promise<Page> {
  launched = await launchChat();
  repo = makeGitRepo();
  await addProject(launched, repo);
  return launched.page;
}

const buttons = (page: Page) => page.getByTestId("next-steps").getByRole("button");
const lastSent = (page: Page) => page.getByTestId("message-user").last();

test("next-steps-follow-the-reply", async () => {
  const page = await open();
  await send(page, "suggest");
  await expect(buttons(page)).toHaveText(["Run the tests"], { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "next-steps-follow-the-reply", "question");
  await buttons(page).first().click();
  await expect(lastSent(page)).toContainText("Run the tests", { timeout: UI_TIMEOUT_MS });
  // That reply asks nothing.
  await expect(page.getByText("You said: Run the tests")).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await expect(buttons(page)).toHaveCount(0);

  // One too long for its button is cut there, and goes to the composer to be read before it is sent.
  const asked = await page.getByTestId("message-user").count();
  await send(page, "suggest-long");
  await expect(buttons(page)).toHaveText(["Merge it into main, delete the copies and then install the…"], { timeout: UI_TIMEOUT_MS });
  await screenshot(page, "next-steps-follow-the-reply", "long");
  await buttons(page).first().click();
  await expect(page.getByTestId("composer-input")).toHaveValue("Merge it into main, delete the copies and then install the app on this Mac");
  await expect(page.getByTestId("message-user")).toHaveCount(asked + 1);
  await page.getByTestId("composer-input").fill("");

  await send(page, "job-fails");
  await expect(buttons(page)).toHaveText(["Find out why", "Run it again"], { timeout: JOB_TIMEOUT_MS });
  await screenshot(page, "next-steps-follow-the-reply", "failed-job");
});

/** The answer it suggests, then what can be done with its changes: one row, or one under the other. */
test("next-steps-share-the-row-of-the-changes", async () => {
  const page = await open();
  await send(page, "suggest-write");
  const row = page.getByTestId("turn-foot").getByRole("button");
  await expect(row).toHaveText(["Run the tests", "Review changes", "Undo"], { timeout: UI_TIMEOUT_MS });
  const lines = () => row.evaluateAll((all) => new Set(all.map((b) => Math.round(b.getBoundingClientRect().top))).size);
  expect(await lines()).toBe(1);
  await screenshot(page, "next-steps-share-the-row-of-the-changes", "row");
  // Where they do not all fit, none shares a line; and back.
  const foot = page.getByTestId("turn-foot");
  await foot.evaluate((el) => (el.style.width = "270px"));
  await expect.poll(lines).toBe(3);
  await screenshot(page, "next-steps-share-the-row-of-the-changes", "narrow");
  await foot.evaluate((el) => (el.style.width = ""));
  await expect.poll(lines).toBe(1);
});

/** Its picture is there: an image's pixels, or a video's first frame. */
const drawn = (thumb: Locator) =>
  thumb.evaluate((el) => (el instanceof HTMLImageElement ? el.naturalWidth > 0 : el instanceof HTMLVideoElement && el.videoWidth > 0 && el.readyState >= 2));

test("attached-media-show-themselves", async () => {
  const page = await open();
  const thumbs = page.getByTestId("attachment-thumb");
  await page.getByTestId("attach-input").setInputFiles([join(MEDIA, "photo.jpg"), join(MEDIA, "clip.webm")]);
  await expect(thumbs).toHaveCount(2);
  for (const i of [0, 1]) await expect.poll(() => drawn(thumbs.nth(i)), { timeout: UI_TIMEOUT_MS }).toBe(true);
  await screenshot(page, "attached-media-show-themselves", "composer");
});

test("queued-media-show-themselves", async () => {
  const page = await open();
  await send(page, "hang");
  await expect(page.getByRole("button", { name: "Stop", exact: false }).first()).toBeVisible({ timeout: UI_TIMEOUT_MS });
  await page.getByTestId("attach-input").setInputFiles([join(MEDIA, "photo.jpg"), join(MEDIA, "clip.webm")]);
  await expect(page.locator('[data-testid="attachment-chip"][data-state="ready"]')).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  await send(page, "echo later");
  const queued = page.getByTestId("queued-message-thumb");
  await expect(queued).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  for (const i of [0, 1]) await expect.poll(() => drawn(queued.nth(i)), { timeout: UI_TIMEOUT_MS }).toBe(true);
  await screenshot(page, "queued-media-show-themselves", "queue");
  // Taken back for editing: no local file any more, so the pictures come from the server.
  await page.getByTestId("queued-message-edit").click();
  const thumbs = page.getByTestId("attachment-thumb");
  await expect(thumbs).toHaveCount(2, { timeout: UI_TIMEOUT_MS });
  for (const i of [0, 1]) await expect.poll(() => drawn(thumbs.nth(i)), { timeout: UI_TIMEOUT_MS }).toBe(true);
});
