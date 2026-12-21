// AFT-615 (follow-ups of the "a card sets up its project's environment" goal): what the owner sees.
// - A project whose .git is refused for a setting (core.hooksPath into .git) names that setting and
//   the command that fixes it on the Git page and in the project's git status, not only "not in a
//   shape the app trusts" (before, only a card start named it).
// - Board settings › Environment says plainly which runs get the project's secrets (never an
//   agent's env nor its board jobs) and what is masked.
//
// How this can fail (written before the test):
// - the Git page shows the fixed sentence with no detail (the SCM status drops it);
// - GetProjectGitStatus drops the detail (a skipped sync then cannot name the cause);
// - the Secrets hint still says encoded copies are not masked, or does not name board jobs.
import { expect, test } from "@playwright/test";
import { git } from "./helpers/board";
import { openBoardSettings } from "./helpers/board-settings";
import { rawRpc } from "./helpers/observe";
import { openScmFromSidebar } from "./helpers/scm";
import { disposeP13, newP13Tracker, p13, setupP13 } from "./helpers/phase13";

const { screenshot, record, writeReport } = p13;
const tr = newP13Tracker();
const UI_MS = 30_000;
const ENV = { AFTERMATH_TEST_GIT_SYNC_INTERVAL_MS: String(60 * 60_000) };

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("aft-615-untrusted-git-names-the-setting-on-the-git-page", async () => {
  test.setTimeout(180_000);
  const e = await setupP13(tr, ENV);
  // Open the Git page while the project is trusted (its git line is the way in).
  const panel = await openScmFromSidebar(e.page, e.projectId);

  // The owner points core.hooksPath at a folder inside .git that agents could write.
  git(e.repo, "config", "core.hooksPath", ".git/myhooks");

  // The Git page re-reads its status on its own (every few seconds) and names the setting.
  await expect(panel).toHaveAttribute("data-state", "unsafe-repo", { timeout: UI_MS });
  const unavailable = e.page.getByTestId("scm-unavailable");
  await expect(unavailable).toBeVisible({ timeout: UI_MS });
  await expect(unavailable).toContainText("This repository is not trusted");
  await expect(unavailable).toContainText("Its .git is not in a shape the app trusts");
  await expect(unavailable).toContainText("core.hooksPath");
  await expect(unavailable).toContainText("git config");
  await screenshot(e.page, "aft-615-untrusted-git-names-the-setting-on-the-git-page", "git-page");

  // The SCM status and the project's git status (the board header, a skipped sync) carry it too.
  const scm = await rawRpc(e.page, "ScmGetStatus", { projectId: e.projectId, target: { kind: "project" } });
  expect(scm.ok, JSON.stringify(scm).slice(0, 300)).toBe(true);
  const scmValue = (scm as unknown as { value: { state: string; detail?: string } }).value;
  expect(scmValue.state).toBe("unsafe-repo");
  expect(scmValue.detail ?? "").toContain("core.hooksPath");

  const status = await rawRpc(e.page, "GetProjectGitStatus", { projectId: e.projectId });
  expect(status.ok, JSON.stringify(status).slice(0, 300)).toBe(true);
  const statusValue = (status as unknown as { value: { state: string; detail?: string } }).value;
  expect(statusValue.state).toBe("unsafe-repo");
  expect(statusValue.detail ?? "").toContain("core.hooksPath");

  // Fixed by the owner: the page comes back.
  git(e.repo, "config", "--unset", "core.hooksPath");
  await expect(panel).toHaveAttribute("data-state", "ok", { timeout: UI_MS });
});

test("aft-615-secrets-hint-names-jobs-and-what-is-masked", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, ENV);
  await openBoardSettings(e.page, "advanced", { more: "environment-more" });
  const env = e.page.getByTestId("board-environment");
  await expect(env).toBeVisible({ timeout: UI_MS });
  // The short line stays; the hint under it says who gets the secrets and what is masked.
  await expect(env.getByTestId("environment-secrets")).toContainText("Sealed on this Mac. Never shown again.");
  const hint = env.getByTestId("environment-secrets-hint");
  await expect(hint).toBeVisible({ timeout: UI_MS });
  await expect(hint).toContainText("Never in an agent's env or its board jobs");
  await expect(hint).toContainText("only the setup script, the Test stage and merge checks get them");
  await expect(hint).toContainText("as is and URL-encoded or base64-encoded");
  await expect(hint).toContainText("the report files the Test stage keeps");
  await expect(env).not.toContainText("encoded copies, are not masked");
  await screenshot(e.page, "aft-615-secrets-hint-names-jobs-and-what-is-masked", "environment");
});
