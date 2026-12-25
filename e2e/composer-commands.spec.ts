// AFT-587, the composer's "/" menu, on the real built app with the scripted agent (a Claude chat):
// "/" lists the chat's project command and skill (read from the project's .claude before the
// agent announced any) and Claude's own /loop as a built-in; Tab completes a command; sent, it reaches
// the agent as the prompt text, unchanged, and shows as a chip in the sent message.
//
// How this can fail (written before the code):
// - "/" opens nothing, or the menu lists neither the project command nor the skill;
// - a terminal-only command (/config) a project does not define is offered;
// - the arrows, Tab or Escape are taken by the prompt history or the panel instead of the menu;
// - the picked command is rewritten (not `/deploy staging`) on its way to the agent;
// - the sent message shows the command as plain text, no chip.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { git } from "./helpers/board";
import { assistantMessages } from "./helpers/phase10";
import { newChatIn } from "./helpers/project";
import { disposeTracker, newTracker, openThreadPanel, p11, setupP10, threadOf, UI_MS } from "./helpers/phase11";

const { screenshot, record, writeReport } = p11;
const tr = newTracker();

test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

test("composer-commands-slash-menu-runs-a-project-command", async () => {
  test.setTimeout(120_000);
  const e = await setupP10(tr);
  mkdirSync(join(e.repo, ".claude", "commands"), { recursive: true });
  mkdirSync(join(e.repo, ".claude", "skills", "release-notes"), { recursive: true });
  writeFileSync(join(e.repo, ".claude", "commands", "deploy.md"), "---\ndescription: Deploy the app\nargument-hint: <env>\n---\nDeploy to $ARGUMENTS\n");
  writeFileSync(join(e.repo, ".claude", "skills", "release-notes", "SKILL.md"), "---\nname: release-notes\ndescription: Write release notes\n---\nSteps\n");
  git(e.repo, "add", ".");
  git(e.repo, "commit", "-q", "-m", "command fixtures");
  const thread = await threadOf(e.page, e.projectId, "slash commands");
  const panel = await openThreadPanel(e.page, thread);
  const input = panel.getByTestId("composer-input");
  const menu = panel.getByTestId("command-menu");
  const option = (name: string) => menu.locator(`[data-testid="command-option"][data-command="${name}"]`);

  await input.click();
  await e.page.keyboard.type("/");
  await expect(menu).toBeVisible({ timeout: UI_MS });
  await expect(option("deploy")).toHaveAttribute("data-source", "project");
  await expect(option("deploy")).toContainText("Deploy the app");
  await expect(option("deploy")).toContainText("<env>");
  await expect(option("release-notes")).toHaveAttribute("data-source", "skill");
  // A Claude chat runs Claude Code's own /loop: a built-in, never Aftermath's fill-in.
  await expect(option("loop")).toHaveAttribute("data-source", "builtin");
  await expect(menu.locator('[data-source="fill-in"]:not([data-command="design"])')).toHaveCount(0);
  await expect(option("config")).toHaveCount(0);
  await expect(menu.getByTestId("command-group")).toHaveText(["Built-in", "Project", "Skills", "Aftermath"]);
  await screenshot(e.page, "composer-commands-slash-menu-runs-a-project-command", "menu");

  // Typing narrows it; Escape closes it without clearing the text.
  await e.page.keyboard.type("rel");
  await expect(menu.getByTestId("command-option")).toHaveCount(1);
  await e.page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(input).toHaveValue("/rel");

  // Tab completes the command; its arguments follow; the menu stays shut once a space is typed.
  await input.fill("");
  await e.page.keyboard.type("/dep");
  await expect(option("deploy")).toHaveAttribute("aria-selected", "true");
  await e.page.keyboard.press("Tab");
  await expect(input).toHaveValue("/deploy ");
  await expect(menu).toHaveCount(0);
  await e.page.keyboard.type("staging");

  // Sent as the prompt text, unchanged (the scripted agent echoes what it was sent).
  await panel.getByTestId("composer-send").click();
  await expect(assistantMessages(panel).last()).toHaveText("You said: /deploy staging", { timeout: UI_MS });
  const sent = panel.getByTestId("message-user").last();
  await expect(sent.getByTestId("message-command")).toHaveText("/deploy");
  await expect(sent.getByTestId("message-user-text")).toHaveText("/deploystaging");
  await screenshot(e.page, "composer-commands-slash-menu-runs-a-project-command", "sent");

  // AFT-620: plain text starting with a slash-word not in the catalog renders as plain text (no chip).
  await input.click();
  await e.page.keyboard.type("/tmp is full, clean it");
  await e.page.keyboard.press("Enter");
  await expect(assistantMessages(panel).last()).toHaveText("You said: /tmp is full, clean it", { timeout: UI_MS });
  const plainSent = panel.getByTestId("message-user").last();
  await expect(plainSent.getByTestId("message-command")).toHaveCount(0);
  await expect(plainSent.getByTestId("message-user-text")).toHaveText("/tmp is full, clean it");

  // AFT-620: typing a no-argument command in full and pressing Enter sends it immediately.
  await input.click();
  await e.page.keyboard.type("/release-notes");
  await expect(menu).toBeVisible({ timeout: UI_MS });
  await e.page.keyboard.press("Enter");
  await expect(assistantMessages(panel).last()).toHaveText("You said: /release-notes", { timeout: UI_MS });
  const exactSent = panel.getByTestId("message-user").last();
  await expect(exactSent.getByTestId("message-command")).toHaveText("/release-notes");
});

// How this can fail: "/" opens nothing before a chat exists; the menu is cut off or lists another
// project's commands; a picked command does not reach the agent as the new chat's first message.
test("composer-commands-slash-menu-in-a-new-chat", async () => {
  test.setTimeout(120_000);
  const e = await setupP10(tr);
  mkdirSync(join(e.repo, ".claude", "skills", "release-notes"), { recursive: true });
  writeFileSync(join(e.repo, ".claude", "skills", "release-notes", "SKILL.md"), "---\nname: release-notes\ndescription: Write the changes up\n---\nSteps\n");
  await newChatIn(e.page, e.projectId);
  const input = e.page.getByTestId("composer-input").last();
  const menu = e.page.getByTestId("command-menu");
  const option = menu.locator('[data-testid="command-option"][data-command="release-notes"]');

  await input.click();
  await e.page.keyboard.type("/skills");
  await expect(option).toBeVisible({ timeout: UI_MS });
  await expect(option).toBeInViewport({ ratio: 1 });
  await expect(option).toHaveAttribute("data-source", "skill");
  await screenshot(e.page, "composer-commands-slash-menu-in-a-new-chat", "menu");
  await option.click();
  await expect(input).toHaveValue("/release-notes ");
  await e.page.keyboard.press("Enter");
  await expect(assistantMessages(e.page).last()).toHaveText("You said: /release-notes", { timeout: UI_MS });
});
