import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test, expect } from "@playwright/test";
import { press } from "./helpers/dock";
import type { Launched } from "./helpers/launch";
import { addProject, launchChat, makeGitRepo } from "./helpers/project";
import { createReporter } from "./helpers/report";

/*
 * Home v2 (UI v2, Goal 2: "Empty dock / Home v2"): the empty dock's composer starts a chat in the
 * active project. A chat come back to after hours offers a summary.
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
  // The design's copy (UI v3 HomeSlack: no subtitle): the title, the composer's placeholder.
  await expect(home.getByRole("heading", { name: "What should we build?" })).toBeVisible();
  await expect(home.getByTestId("composer-input")).toHaveAttribute("placeholder", "Message Claude");
  // The unified composer, as in a chat: the project it starts in, the agent and model, the mode.
  const controls = home.getByTestId("composer-controls");
  await expect(controls.getByTestId("composer-project")).toContainText(basename(repo));
  await expect(controls.getByTestId("agent-picker")).toBeVisible();
  await expect(controls.getByTestId("composer-worktree-toggle")).toHaveAttribute("aria-pressed", "false");
  await expect(controls.getByTestId("permission-toggle")).toBeVisible();
  // UI v3 (HomeSlack) centres the column: the mark sits in the top half of Home.
  const homeBox = (await home.boundingBox())!;
  const tileBox = (await home.getByTestId("empty-thread-illustration").boundingBox())!;
  // UI v3 (HomeSlack): the Aftermath mark alone, 52 wide, no tile.
  expect(tileBox.width).toBe(52);
  expect(tileBox.y - homeBox.y).toBeLessThan(homeBox.height / 2);
  await screenshot(page, "home-v2-composer-and-pick-up", "empty");

  // Enter in Home's composer starts a chat in the project with those words.
  await home.getByTestId("composer-input").fill(TEXT);
  await home.getByTestId("composer-input").press("Enter");
  const panel = page.locator('[data-testid="chat-panel"][data-thread-id]');
  await expect(panel).toHaveCount(1, { timeout: UI_MS });
  await expect(panel.getByTestId("message-user").filter({ hasText: TEXT })).toHaveCount(1, { timeout: TURN_MS });
  await expect(panel.getByTestId("message-assistant").last()).toHaveText(`You said: ${TEXT}`, { timeout: TURN_MS });
  const threadId = (await panel.getAttribute("data-thread-id"))!;
  // The chat Home started has the same composer, with its model chip (AFT-651: it can switch).
  await expect(panel.getByTestId("composer-controls").getByTestId("agent-picker")).toBeVisible();

  // Closed, Home is back with no list of threads: the sidebar has them.
  await press(page, "Meta+KeyW");
  await expect(home).toBeVisible({ timeout: UI_MS });
  await expect(home.getByTestId("home-recent")).toHaveCount(0);
  await screenshot(page, "home-v2-composer-and-pick-up", "no-list");
  await page.locator(`[data-testid="thread-row"][data-thread-id="${threadId}"]`).first().click();
  await expect(page.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`)).toBeVisible({ timeout: UI_MS });
});

// The controls share one row: a long branch is cut short before the model drops to a second line
// (owner's report 2026-12-27).
test("home-v2-long-branch-keeps-one-row", async () => {
  test.setTimeout(60_000);
  const launched = await launchChat();
  apps.push(launched);
  const { page } = launched;
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  const branch = "review/board-workflow-v2-and-a-longer-name";
  execFileSync("git", ["checkout", "-qb", branch], { cwd: repo });
  await addProject(launched, repo);
  // Only E2E builds show this tag; without it the row has the room the owner's has.
  await page.addStyleTag({ content: '[data-testid="agent-scripted-badge"] { display: none }' });
  const controls = page.getByTestId("composer-controls").first();
  const chip = controls.getByTestId("composer-project");
  await expect(chip.getByTestId("composer-project-branch")).toHaveText(branch, { timeout: UI_MS });
  await screenshot(page, "home-v2-long-branch-keeps-one-row", "one-row");
  const middle = async (id: string): Promise<number> => {
    const box = (await controls.getByTestId(id).boundingBox())!;
    return box.y + box.height / 2;
  };
  const row = await middle("composer-project");
  for (const id of ["composer-worktree-toggle", "permission-toggle", "agent-picker"]) {
    expect(Math.abs((await middle(id)) - row), `${id} is on the project's row`).toBeLessThan(2);
  }
  // The branch gives way; the project's name stays whole.
  const cut = (el: Element): boolean => el.scrollWidth > el.clientWidth;
  expect(await chip.getByTestId("composer-project-branch").evaluate(cut), "the branch is cut").toBe(true);
  expect(await chip.getByText(basename(repo), { exact: true }).evaluate(cut), "the name is whole").toBe(false);
});

test("new-chat-draft-is-home-v2", async () => {
  test.setTimeout(90_000);
  const launched = await launchChat();
  apps.push(launched);
  const { page } = launched;
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  await addProject(launched, repo);

  // The draft the new project opened: Home v2's screen, not a bare heading.
  const draftPanel = page.locator('[data-testid="chat-panel"]').filter({ has: page.getByTestId("draft-thread"), visible: true }).last();
  const draft = draftPanel.getByTestId("draft-thread");
  await expect(draft).toBeVisible({ timeout: UI_MS });
  await expect(draft.getByTestId("empty-thread-illustration").locator("svg")).toBeVisible();
  await expect(draft.getByTestId("home-glow")).toBeAttached();
  await expect(draft.getByRole("heading", { name: "What should we build?" })).toBeVisible();
  await expect(draft.getByText(/What should we build in/)).toHaveCount(0);
  // One composer, inside the screen, its project chip preset to this panel's project.
  await expect(draftPanel.getByTestId("composer")).toHaveCount(1);
  const controls = draft.getByTestId("composer-controls");
  await expect(controls.getByTestId("composer-project")).toContainText(basename(repo));
  await expect(controls.getByTestId("agent-picker")).toBeVisible();
  await expect(controls.getByTestId("composer-worktree-toggle")).toHaveAttribute("aria-pressed", "false");
  await expect(controls.getByTestId("permission-toggle")).toBeVisible();
  await screenshot(page, "new-chat-draft-is-home-v2", "draft");

  // The first message: the panel turns into the chat, its conversation and composer as today.
  await draft.getByTestId("composer-input").fill(TEXT);
  await draft.getByTestId("composer-input").press("Enter");
  const panel = page.locator('[data-testid="chat-panel"][data-thread-id]');
  await expect(panel).toHaveCount(1, { timeout: UI_MS });
  await expect(panel.getByTestId("message-assistant").last()).toHaveText(`You said: ${TEXT}`, { timeout: TURN_MS });
  await expect(panel.getByTestId("draft-thread")).toHaveCount(0);
  await expect(panel.getByTestId("composer")).toHaveCount(1);

  // A new chat after it: the same screen, with no list of threads.
  await page.getByTestId("new-chat").first().click();
  const next = page.locator('[data-testid="chat-panel"]').filter({ has: page.getByTestId("draft-thread"), visible: true }).last().getByTestId("draft-thread");
  await expect(next).toBeVisible({ timeout: UI_MS });
  await expect(next.getByTestId("home-recent")).toHaveCount(0);
  await screenshot(page, "new-chat-draft-is-home-v2", "no-list");
});

test("back-after-hours-summarize-for-me", async () => {
  test.setTimeout(120_000);
  const launched = await launchChat();
  apps.push(launched);
  const { page } = launched;
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  await addProject(launched, repo);
  const draft = page.locator('[data-testid="chat-panel"]').filter({ has: page.getByTestId("draft-thread"), visible: true }).last().getByTestId("draft-thread");
  await draft.getByTestId("composer-input").fill(TEXT);
  await draft.getByTestId("composer-input").press("Enter");
  const panel = page.locator('[data-testid="chat-panel"][data-thread-id]');
  await expect(panel.getByTestId("message-assistant").last()).toHaveText(`You said: ${TEXT}`, { timeout: TURN_MS });
  // The header names the project; a thread just used offers no summary.
  await expect(panel.getByTestId("chat-project")).toBeVisible();
  await expect(panel.getByTestId("chat-project")).toHaveText(basename(repo));
  await expect(panel.getByTestId("thread-return")).toHaveCount(0);

  // Two files change, and four hours pass (the window's clock; the strip reads it every 30 s).
  writeFileSync(join(repo, "one.txt"), "1");
  writeFileSync(join(repo, "two.txt"), "2");
  await page.clock.setFixedTime(Date.now() + 4 * 60 * 60_000);
  const strip = panel.getByTestId("thread-return");
  await expect(strip).toContainText("Last active 4h ago", { timeout: 45_000 });
  await screenshot(page, "back-after-hours-summarize-for-me", "offer");
  await strip.getByTestId("thread-summarize").click();
  const card = panel.getByTestId("thread-summary");
  await expect(card).toBeVisible({ timeout: TURN_MS });
  await expect(card).toBeInViewport();
  await expect(card).toContainText("Only you see this");
  await expect(card).toContainText("Commit 2 changed files");
  await expect(strip).toHaveCount(0);
  // The button took its focus with it: the answer has it.
  await expect(card).toBeFocused();
  await screenshot(page, "back-after-hours-summarize-for-me", "summary");

  // The summary is no message: the next turn is the thread's second, and the card leaves with it.
  await panel.getByTestId("composer-input").fill("again");
  await panel.getByTestId("composer-input").press("Enter");
  await expect(panel.getByTestId("message-user")).toHaveCount(2, { timeout: TURN_MS });
  await expect(card).toHaveCount(0);
});
