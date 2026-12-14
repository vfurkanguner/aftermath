import { rmSync } from "node:fs";
import { basename, dirname } from "node:path";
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
  // The design's copy (docs/design/ui-v2/HomeV2.dc.html): title, its line, the composer's placeholder.
  await expect(home.getByRole("heading", { name: "What should we build?" })).toBeVisible();
  await expect(home.getByText("Start a chat and tell an agent what to work on.")).toBeVisible();
  await expect(home.getByTestId("composer-input")).toHaveAttribute("placeholder", "Message Claude");
  // The unified composer, as in a chat: the project it starts in, the agent and model, the mode.
  const controls = home.getByTestId("composer-controls");
  await expect(controls.getByTestId("composer-project")).toContainText(basename(repo));
  await expect(controls.getByTestId("agent-picker")).toBeVisible();
  await expect(controls.getByTestId("composer-worktree-toggle")).toHaveAttribute("aria-pressed", "false");
  await expect(controls.getByTestId("permission-toggle")).toBeVisible();
  // Pinned near the top, not centred: the tile sits within the top third of Home.
  const homeBox = (await home.boundingBox())!;
  const tileBox = (await home.getByTestId("empty-thread-illustration").boundingBox())!;
  expect(tileBox.width).toBe(84);
  expect(tileBox.y - homeBox.y).toBeLessThan(homeBox.height / 3);
  await screenshot(page, "home-v2-composer-and-pick-up", "empty");

  // Enter in Home's composer starts a chat in the project with those words.
  await home.getByTestId("composer-input").fill(TEXT);
  await home.getByTestId("composer-input").press("Enter");
  const panel = page.locator('[data-testid="chat-panel"][data-thread-id]');
  await expect(panel).toHaveCount(1, { timeout: UI_MS });
  await expect(panel.getByTestId("message-user").filter({ hasText: TEXT })).toHaveCount(1, { timeout: TURN_MS });
  await expect(panel.getByTestId("message-assistant").last()).toHaveText(`You said: ${TEXT}`, { timeout: TURN_MS });
  const threadId = (await panel.getAttribute("data-thread-id"))!;
  // The chat Home started has the same composer, its agent and model now fixed.
  await expect(panel.getByTestId("composer-controls").getByTestId("agent-picker")).toHaveAttribute("data-fixed", "true");

  // Closed, it waits under "Pick up where you left off"; its card opens it again.
  await press(page, "Meta+KeyW");
  await expect(home).toBeVisible({ timeout: UI_MS });
  const card = home.locator(`[data-testid="home-recent-card"][data-thread-id="${threadId}"]`);
  await expect(card).toBeVisible({ timeout: UI_MS });
  // The card's activity line: an idle chat reads "Idle".
  await expect(card).toContainText("Idle");
  await expect(home.getByTestId("home-see-all")).toBeVisible();
  await screenshot(page, "home-v2-composer-and-pick-up", "pick-up");
  await card.click();
  await expect(page.locator(`[data-testid="chat-panel"][data-thread-id="${threadId}"]`)).toBeVisible({ timeout: UI_MS });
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
  await expect(draft.getByText("Start a chat and tell an agent what to work on.")).toBeVisible();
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
  const threadId = (await panel.getAttribute("data-thread-id"))!;

  // A new chat after it: the same screen, the chat just made under "Pick up where you left off".
  await page.getByTestId("new-chat").first().click();
  const next = page.locator('[data-testid="chat-panel"]').filter({ has: page.getByTestId("draft-thread"), visible: true }).last().getByTestId("draft-thread");
  await expect(next.locator(`[data-testid="home-recent-card"][data-thread-id="${threadId}"]`)).toBeVisible({ timeout: UI_MS });
  await expect(next.getByTestId("home-see-all")).toBeVisible();
  await screenshot(page, "new-chat-draft-is-home-v2", "pick-up");
});
