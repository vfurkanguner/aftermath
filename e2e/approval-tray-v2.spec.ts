import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import type { Launched } from "./helpers/launch";
import { addProject, launchChat, makeGitRepo, send } from "./helpers/project";
import { createReporter } from "./helpers/report";
import { openEndedSteps } from "./helpers/steps";

/*
 * The approval tray: a pending request docked on the composer asks in plain words ("Run the
 * checks?"), keeps the exact call behind "Show command", and answers sit on a row under it,
 * right-aligned: Always allow, Don't allow, then Allow last. The tray takes the surface fill, not a
 * warning tint.
 */

const { screenshot, evidence, record, writeReport } = createReporter("approval-tray-v2");

const UI_MS = 10_000;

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

/** A chat in a fresh project, in Ask mode: every tool call waits in the tray. */
async function askChat(): Promise<Page> {
  const launched = await launchChat();
  apps.push(launched);
  const repo = makeGitRepo();
  tempDirs.push(dirname(repo));
  await addProject(launched, repo);
  const { page } = launched;
  await page.getByTestId("permission-toggle").click();
  await expect(page.getByTestId("permission-toggle")).toHaveText("Ask");
  return page;
}

/** The computed background of `var(--surface)` in this page's theme. */
const surfaceFill = (page: Page): Promise<string> =>
  page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.background = "var(--surface)";
    document.body.append(probe);
    const fill = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return fill;
  });

test("approval-tray-v2-bash", async () => {
  const page = await askChat();
  // `tools`: one Bash call, `pnpm test` (e2e/fixtures/agent/tools.json).
  await send(page, "tools");
  const tray = page.getByTestId("pending-approvals");
  const card = tray.getByTestId("approval-card");
  await expect(card).toBeVisible({ timeout: UI_MS });
  await expect(tray).toHaveAttribute("data-kind", "approvals");

  // What it wants to do, as a question; who asks is said to a screen reader.
  const title = card.getByTestId("approval-title");
  await expect(title).toHaveAttribute("data-tool", "Bash");
  await expect(title).toHaveText(/ asks: .+\?$/);
  await expect(title).not.toContainText("Bash");

  // The summary keeps its "Run `…`" wording for screen readers:
  // the live guard (helpers/live-ui.ts) approves only that exact text.
  await expect(card.getByTestId("approval-summary")).toHaveText("Run `pnpm test`");
  // The agent gave this call no words of its own, so the command is open from the start.
  const toggle = card.getByTestId("approval-details-toggle");
  await expect(toggle).toHaveText("Hide command");
  await expect(card.getByTestId("approval-command")).toContainText("pnpm test");
  await screenshot(page, "approval-tray-v2-bash", "command");
  await toggle.click();
  await expect(toggle).toHaveText("Show command");
  await expect(card.getByTestId("approval-command")).toHaveCount(0);

  // The answers, in the design's order: Always allow, Don't allow, Allow last.
  const answers = card.locator("button").filter({ hasText: /allow/i });
  await expect(answers).toHaveText(["Always allow", "Don't allow", "Allow"]);
  const titleBox = (await title.boundingBox())!;
  const approveBox = (await card.getByTestId("approval-approve").boundingBox())!;
  const denyBox = (await card.getByTestId("approval-deny").boundingBox())!;
  const cardBox = (await card.boundingBox())!;
  // Stacked: the question, then the answers under it, right-aligned, Allow the right-most.
  expect(approveBox.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height);
  expect(denyBox.x + denyBox.width).toBeLessThanOrEqual(approveBox.x);
  expect(cardBox.x + cardBox.width - (approveBox.x + approveBox.width)).toBeLessThanOrEqual(20);
  expect(Math.round(approveBox.height)).toBe(32);
  expect(Math.round(denyBox.height)).toBe(32);

  // The card's fill is the surface (UI v3 ChatSlack `.s3-ask`), not a warning tint.
  const fill = await surfaceFill(page);
  await expect(card).toHaveCSS("background-color", fill);
  await screenshot(page, "approval-tray-v2-bash", "tray");
  evidence("approval-tray-v2-bash", {
    title: (await title.textContent())?.trim(),
    answers: await answers.allTextContents(),
    trayFill: fill,
  });

  // Approve: the request leaves the tray and its turn records the answer.
  await card.getByTestId("approval-approve").click();
  await expect(tray).toHaveCount(0, { timeout: UI_MS });
  await openEndedSteps(page);
  await expect(page.getByTestId("approval-decision")).toHaveText("Approved");
  await expect(page.getByText("All tests pass.")).toBeVisible({ timeout: UI_MS });
  await screenshot(page, "approval-tray-v2-bash", "approved");
});

test("approval-tray-v2-edit", async () => {
  const page = await askChat();
  // `edit-inside`: one Edit of src/app.ts (e2e/fixtures/agent/edit-inside.json).
  await send(page, "edit-inside");
  const tray = page.getByTestId("pending-approvals");
  const card = tray.getByTestId("approval-card");
  await expect(card).toBeVisible({ timeout: UI_MS });
  await expect(card.getByTestId("approval-title")).toHaveText(/ asks: .+app\.ts\?$/);
  await expect(card.getByTestId("approval-summary")).toContainText("src/app.ts");
  await screenshot(page, "approval-tray-v2-edit", "tray");

  // Deny: the tray empties and the turn records the answer.
  await card.getByTestId("approval-deny").click();
  await expect(tray).toHaveCount(0, { timeout: UI_MS });
  await openEndedSteps(page);
  await expect(page.getByTestId("approval-decision")).toHaveText("Denied");
  await screenshot(page, "approval-tray-v2-edit", "denied");
});
