// The composer's project picker, on the real built app: the first project's invitation, then the
// list (search, path, last use), "No project", Open folder and Clone from GitHub.
//
// How this can fail (written before the code):
// - Open folder adds the project but the draft stays without one, or what was typed is lost;
// - a search hides the only way to add a project, or Enter picks a project not on show;
// - a failed clone says nothing.
import { basename, dirname } from "node:path";
import { rmSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { Launched } from "./helpers/launch";
import { launchChat, makeGitRepo, stubFolderDialog } from "./helpers/project";
import { createReporter } from "./helpers/report";

const { screenshot, record, writeReport } = createReporter("project-picker");
const UI_MS = 10_000;
const apps: Launched[] = [];
const dirs: string[] = [];

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  for (const a of apps.splice(0)) await a.cleanup().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
test.afterAll(() => writeReport());

test("project-picker", async () => {
  const t = "project-picker";
  test.setTimeout(120_000);
  const app = await launchChat();
  apps.push(app);
  const { page } = app;
  const home = page.getByTestId("empty-thread");
  const chip = page.getByTestId("composer-project");
  const menu = page.getByTestId("project-menu");
  await expect(home).toBeVisible({ timeout: UI_MS });

  // No project yet: the menu asks for the first one.
  await chip.click();
  await expect(menu).toContainText("Add your first project");
  await expect(menu.getByTestId("composer-project-none")).toHaveAttribute("aria-selected", "true");
  await expect(menu.getByTestId("project-search")).toHaveCount(0);
  await screenshot(page, t, "first");
  // A name that is not a repository's is refused in words, without git being asked.
  await menu.getByTestId("composer-clone").click();
  await menu.getByTestId("composer-clone-input").fill("not a repo");
  await menu.getByTestId("composer-clone-input").press("Enter");
  await expect(menu.getByTestId("composer-clone-error")).toHaveText("Type a GitHub repository: owner/repo, or its URL.", { timeout: UI_MS });
  await page.keyboard.press("Escape");

  // Open folder adds the project and moves the draft there; the words stay.
  await page.getByTestId("composer-input").fill("kept words");
  const repos = [makeGitRepo(), makeGitRepo()];
  dirs.push(...repos.map((r) => dirname(r)));
  for (const repo of repos) {
    await stubFolderDialog(app.app, repo);
    await chip.click();
    await menu.getByTestId("composer-open-folder").click();
    await expect(chip).toContainText(basename(repo), { timeout: UI_MS });
  }
  await expect(page.getByTestId("composer-input")).toHaveValue("kept words");

  // The list: the chosen one first, "No project" last.
  await chip.click();
  const rows = menu.getByRole("option");
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText(basename(repos[1]!));
  await expect(rows.first()).toHaveAttribute("aria-selected", "true");
  await expect(rows.last()).toContainText("A thread without files");
  await screenshot(page, t, "list");
  await menu.getByTestId("project-search").fill(basename(repos[0]!));
  await expect(rows).toHaveCount(1);
  await menu.getByTestId("project-search").press("Enter");
  await expect(chip).toContainText(basename(repos[0]!));
  await chip.click();
  await menu.getByTestId("composer-project-none").click();
  await expect(chip).toHaveText("No project");
});
