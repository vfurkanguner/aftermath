import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { test, expect } from "@playwright/test";
import { press } from "./helpers/dock";
import type { Launched } from "./helpers/launch";
import { addProject, launchChat, makeGitRepo } from "./helpers/project";
import { createReporter } from "./helpers/report";

/*
 * Home v2 (UI v2, Goal 2: "Empty dock / Home v2"): the empty dock's composer starts a chat in the
 * active project, and once that chat is closed it comes back under "Pick up where you left off".
 */

const { screenshot, record, writeReport } = createReporter("home-v2");

const UI_MS = 10_000;
const TURN_MS = 20_000;
const TEXT = "echo from home";

let apps: Launched[] = [];
let tempDirs: string[] = [];

// Playwright rejects a hook whose first parameter is not an object pattern.
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const launched of apps) await launched.cleanup().catch(() => undefined);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  } finally {
    apps = [];
    tempDirs = [];
  }
});
test.afterAll(() => writeReport());

test("home-v2-composer-and-pick-up", async () => {
  test.setTimeout(90_000);
  const launched = await launchChat();
  apps.push(launched);
  const { page } = launched;
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  await addProject(launched, repo);

  // Close the draft the new project opened: the dock is empty, Home shows.
  await press(page, "Meta+KeyW");
  const home = page.getByTestId("empty-thread");
  await expect(home).toBeVisible({ timeout: UI_MS });
  await expect(home.getByTestId("empty-thread-illustration").locator("svg")).toBeVisible();
  await expect(home.getByTestId("empty-thread-action")).toHaveCount(0);
  await expect(home.getByTestId("home-recent")).toHaveCount(0);
  await expect(home.getByTestId("composer-send")).toBeDisabled();
  await screenshot(page, "home-v2-composer-and-pick-up", "empty");

  // Enter in Home's composer starts a chat in the project with those words.
  await home.getByTestId("home-composer-input").fill(TEXT);
  await home.getByTestId("home-composer-input").press("Enter");
  const panel = page.locator('[data-testid="chat-panel"][data-thread-id]');
  await expect(panel).toHaveCount(1, { timeout: UI_MS });
  await expect(panel.getByTestId("message-user").filter({ hasText: TEXT })).toHaveCount(1, { timeout: TURN_MS });
  await expect(panel.getByTestId("message-assistant").last()).toHaveText(`You said: ${TEXT}`, { timeout: TURN_MS });
  const threadId = (await panel.getAttribute("data-thread-id"))!;

  // Closed, it waits under "Pick up where you left off"; its card opens it again.
  await press(page, "Meta+KeyW");
  await expect(home).toBeVisible({ timeout: UI_MS });
  const card = home.locator(`[data-testid="home-recent-card"][data-thread-id="${threadId}"]`);
  await expect(card).toBeVisible({ timeout: UI_MS });
  await screenshot(page, "home-v2-composer-and-pick-up", "pick-up");
  await card.click();
  await expect(page.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`)).toBeVisible({ timeout: UI_MS });
});
