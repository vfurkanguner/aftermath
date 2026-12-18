import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import type { Launched } from "./helpers/launch";
import { addProject, launchChat, makeGitRepo, send } from "./helpers/project";
import { createReporter } from "./helpers/report";

/*
 * Approval tray v2 (UI v2, Goal 2: "Approval tray v2"): a
 * pending request docked on the composer reads "<agent> wants to run <tool>" beside the needs-you
 * lamp, shows the call on its own code line ("$" before a shell command, the tool's icon otherwise),
 * and its answers sit on a row under it, right-aligned: Always allow, Deny, then Approve last. The
 * tray takes the surface fill (UI v3 ChatSlack `.s3-ask`), not a warning tint.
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

  // Who asks for what, beside the needs-you lamp; the tool's name stands out from the sentence.
  const title = card.getByTestId("approval-title");
  await expect(title).toHaveAttribute("data-tool", "Bash");
  await expect(title).toHaveText(/ wants to run Bash$/);
  await expect(title.getByText("Bash", { exact: true })).toHaveCSS("font-weight", "500");
  await expect(card.locator('[data-run-lamp="needs-you"]')).toHaveCount(1);

  // The call on its own code line, a shell prompt before the bare command (`$ pnpm test`). The
  // summary keeps its "Run `…`" wording for screen readers: the live guard (helpers/live-ui.ts)
  // approves only that exact text.
  const code = card.locator("code");
  await expect(code).toHaveCount(1);
  await expect(code.getByTestId("approval-command")).toBeVisible();
  await expect(code.locator('[aria-hidden="true"]')).toHaveText(["$", "pnpm test"]);
  await expect(code.getByTestId("approval-summary")).toHaveText("Run `pnpm test`");

  // The answers, in the design's order: Always allow, Deny, Approve last.
  const answers = card.locator("button");
  await expect(answers).toHaveText(["Always allow", "Deny", "Approve"]);
  const titleBox = (await title.boundingBox())!;
  const codeBox = (await code.boundingBox())!;
  const approveBox = (await card.getByTestId("approval-approve").boundingBox())!;
  const denyBox = (await card.getByTestId("approval-deny").boundingBox())!;
  const cardBox = (await card.boundingBox())!;
  // Stacked: title, then the code line, then the answers under it.
  expect(codeBox.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height);
  expect(approveBox.y).toBeGreaterThanOrEqual(codeBox.y + codeBox.height);
  // Right-aligned, Approve the right-most, Deny just before it; 28 px tall.
  expect(denyBox.x + denyBox.width).toBeLessThanOrEqual(approveBox.x);
  expect(cardBox.x + cardBox.width - (approveBox.x + approveBox.width)).toBeLessThanOrEqual(16);
  expect(Math.round(approveBox.height)).toBe(28);
  expect(Math.round(denyBox.height)).toBe(28);

  // The tray's fill is the surface (UI v3 ChatSlack `.s3-ask`), not a warning tint.
  const fill = await surfaceFill(page);
  await expect(tray).toHaveCSS("background-color", fill);
  await screenshot(page, "approval-tray-v2-bash", "tray");
  evidence("approval-tray-v2-bash", {
    title: (await title.textContent())?.trim(),
    code: (await code.textContent())?.trim(),
    answers: await answers.allTextContents(),
    trayFill: fill,
  });

  // Approve: the request leaves the tray and its turn records the answer.
  await card.getByTestId("approval-approve").click();
  await expect(tray).toHaveCount(0, { timeout: UI_MS });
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
  await expect(card.getByTestId("approval-title")).toHaveText(/ wants to run Edit$/);

  // Not a shell command: the tool's icon leads the code line, not "$".
  const code = card.locator("code");
  await expect(code.locator("svg")).toHaveCount(1);
  await expect(code).not.toContainText("$");
  await expect(code.getByTestId("approval-summary")).toContainText("src/app.ts");
  await screenshot(page, "approval-tray-v2-edit", "tray");

  // Deny: the tray empties and the turn records the answer.
  await card.getByTestId("approval-deny").click();
  await expect(tray).toHaveCount(0, { timeout: UI_MS });
  await expect(page.getByTestId("approval-decision")).toHaveText("Denied");
  await screenshot(page, "approval-tray-v2-edit", "denied");
});
