// Git panel (spec 2026-12-06-git-panel-design.md), on the real built app: the owner's Source
// Control panel opened from the sidebar's git line, on a project cloned from a local bare remote
// (allowed only by the e2e switch `AFTERMATH_TEST_GIT_FILE_REMOTE`).
//
// How this can fail (written before the code):
// - the panel does not open, or lists files in the wrong group (a modified file as untracked);
// - a file's diff does not show, or shows the wrong side;
// - Stage / Commit do nothing, commit without the message, or commit unstaged files too;
// - Undo of a commit loses the change (it must stay staged) or moves the wrong branch;
// - Discard deletes without a way back, or Undo does not bring the exact content back;
// - a new branch is not created/switched, Publish does not reach the remote or set the upstream,
//   or a push is forced.
import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { git } from "./helpers/board";
import { disposeP13, newP13Tracker, setupP13 } from "./helpers/phase13";
import { p14 } from "./helpers/phase14";
import { openScmFromSidebar, pickScmMenu, scmMenuText } from "./helpers/scm";

const { screenshot, record, writeReport } = p14;
const tr = newP13Tracker();
const UI_MS = 20_000;
/** No sync loop pass after boot: the panel's own actions are the only moves. */
const ENV = {
  AFTERMATH_TEST_GIT_FILE_REMOTE: "on",
  AFTERMATH_TEST_GIT_SYNC_INTERVAL_MS: String(60 * 60_000),
};

let bare = "";

/** A bare `main` with one commit and the project: a clone of it on `main` tracking `origin/main`. */
function makeClonedRepo(): string {
  const parent = mkdtempSync(join(tmpdir(), "aftermath-scm-"));
  bare = join(parent, "remote.git");
  const seed = join(parent, "seed");
  git(parent, "init", "-q", "--bare", "-b", "main", bare);
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  mkdirSync(join(seed, "src"));
  writeFileSync(join(seed, "src/app.ts"), "export const a = 1;\n");
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "remote", "add", "origin", bare);
  git(seed, "push", "-q", "-u", "origin", "main");
  const repo = mkdtempSync(join(parent, "proj-"));
  git(parent, "clone", "-q", bare, repo);
  git(repo, "config", "user.name", "Owner");
  git(repo, "config", "user.email", "owner@example.invalid");
  git(repo, "config", "commit.gpgsign", "false");
  return repo;
}

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

/** Opens the panel from the sidebar's git line; waits for its status. */
async function openPanel(page: Page, projectId: string) {
  // UI 2: Source Control opens from the sidebar header's git line, which shows in the project's
  // view only (Sidebar panel v2): the rail starts at All, so pick the project first.
  return openScmFromSidebar(page, projectId, UI_MS);
}

const row = (page: Page, group: string, path: string) =>
  page.locator(`[data-testid="scm-row"][data-group~="${group}"][data-path="${path}"]`);

/** Waits for the panel to finish its write. */
const idle = (page: Page) => expect(page.getByTestId("scm-panel")).not.toHaveAttribute("data-busy", /.+/, { timeout: UI_MS });

test("git-panel-stage-commit-undo", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, ENV, makeClonedRepo);
  const before = git(e.repo, "rev-parse", "HEAD");
  writeFileSync(join(e.repo, "src/app.ts"), "export const a = 2;\n");
  writeFileSync(join(e.repo, "notes.md"), "hello\n");
  const page = e.page;
  await openPanel(page, e.projectId);
  await expect(row(page, "changes", "src/app.ts")).toBeVisible({ timeout: UI_MS });
  await expect(row(page, "untracked", "notes.md")).toBeVisible();
  await expect(page.getByTestId("scm-header")).toHaveText("main → origin/main");

  // The selected file's diff (worktree side).
  await row(page, "changes", "src/app.ts").getByTestId("scm-row-open").click();
  await expect(page.getByTestId("scm-diff")).toHaveAttribute("data-path", "src/app.ts", { timeout: UI_MS });

  // Commit is disabled until something is staged.
  await expect(page.getByTestId("scm-commit")).toBeDisabled();
  await row(page, "changes", "src/app.ts").getByTestId("scm-row-stage").click();
  await expect(row(page, "staged", "src/app.ts")).toBeVisible({ timeout: UI_MS });
  await expect(row(page, "changes", "src/app.ts")).toHaveCount(0);

  await page.getByTestId("scm-message").fill("Bump a to 2");
  await page.getByTestId("scm-commit").click();
  await expect(page.getByTestId("scm-notice")).toContainText("Committed", { timeout: UI_MS });
  // Only the staged file is in the commit; the untracked one is left alone.
  expect(git(e.repo, "log", "-1", "--format=%s")).toBe("Bump a to 2");
  expect(git(e.repo, "show", "--name-only", "--format=", "HEAD")).toBe("src/app.ts");
  expect(git(e.repo, "rev-parse", "HEAD^")).toBe(before);
  await expect(page.getByTestId("scm-header")).toHaveText("main → origin/main ↑1", { timeout: UI_MS });
  await expect(page.getByTestId("scm-message")).toHaveValue("");

  // Undo the commit: HEAD goes back, the change stays staged.
  expect(await scmMenuText(page, "scm-undo")).toContain("Commit “Bump a to 2” on main");
  await pickScmMenu(page, "scm-undo");
  await idle(page);
  await expect.poll(() => git(e.repo, "rev-parse", "HEAD"), { timeout: UI_MS }).toBe(before);
  expect(git(e.repo, "diff", "--cached", "--name-only")).toBe("src/app.ts");
  await expect(row(page, "staged", "src/app.ts")).toBeVisible({ timeout: UI_MS });
  // Undone: it is not offered again.
  await expect.poll(() => scmMenuText(page, "scm-undo"), { timeout: UI_MS }).toBeNull();
});

test("git-panel-discard-and-undo", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, ENV, makeClonedRepo);
  writeFileSync(join(e.repo, "src/app.ts"), "export const a = 3;\n");
  writeFileSync(join(e.repo, "scratch.txt"), "keep me\n");
  const page = e.page;
  await openPanel(page, e.projectId);
  await expect(row(page, "untracked", "scratch.txt")).toBeVisible({ timeout: UI_MS });

  // Discard every change from the list's "…" (the untracked file is a change too, so only app.ts here).
  await row(page, "changes", "src/app.ts").getByTestId("scm-row-discard").click();
  await expect(page.getByTestId("scm-discard-confirm")).toBeVisible();
  await page.getByTestId("scm-discard-confirm").getByRole("button", { name: "Discard" }).click();
  await idle(page);
  await expect.poll(() => readFileSync(join(e.repo, "src/app.ts"), "utf8"), { timeout: UI_MS }).toBe("export const a = 1;\n");

  await row(page, "untracked", "scratch.txt").getByTestId("scm-row-discard").click();
  await page.getByTestId("scm-discard-confirm").getByRole("button", { name: "Discard" }).click();
  await idle(page);
  await expect.poll(() => existsSync(join(e.repo, "scratch.txt")), { timeout: UI_MS }).toBe(false);
  await expect(page.getByTestId("scm-clean")).toBeVisible({ timeout: UI_MS });

  // Undo the newest discard (the untracked file), then the one before it.
  await pickScmMenu(page, "scm-undo");
  await idle(page);
  await expect.poll(() => existsSync(join(e.repo, "scratch.txt")), { timeout: UI_MS }).toBe(true);
  expect(readFileSync(join(e.repo, "scratch.txt"), "utf8")).toBe("keep me\n");
  // The menu then offers the one before it.
  await expect.poll(() => scmMenuText(page, "scm-undo"), { timeout: UI_MS }).toContain("src/app.ts");
  await pickScmMenu(page, "scm-undo");
  await idle(page);
  await expect.poll(() => readFileSync(join(e.repo, "src/app.ts"), "utf8"), { timeout: UI_MS }).toBe("export const a = 3;\n");
});

test("git-panel-branch-publish-push", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, ENV, makeClonedRepo);
  const page = e.page;
  await openPanel(page, e.projectId);

  // A new branch from the menu: created and checked out.
  await page.getByTestId("scm-branch-button").click();
  await page.getByTestId("scm-branch-new").fill("feature/panel");
  // The picker offers "Create branch …" for a name no branch has.
  await page.getByTestId("scm-branch-menu").getByTestId("combobox-create").click();
  await expect.poll(() => git(e.repo, "symbolic-ref", "--short", "HEAD"), { timeout: UI_MS }).toBe("feature/panel");
  await expect(page.getByTestId("scm-header")).toHaveText("feature/panel · not published", { timeout: UI_MS });

  writeFileSync(join(e.repo, "feature.txt"), "f\n");
  await expect(row(page, "untracked", "feature.txt")).toBeVisible({ timeout: UI_MS });
  // The list's head box stages every file.
  await page.getByTestId("scm-stage-all").click();
  await expect(row(page, "staged", "feature.txt")).toBeVisible({ timeout: UI_MS });
  await page.getByTestId("scm-message").fill("Add feature");
  await page.getByTestId("scm-message").press("Meta+Enter");
  await expect(page.getByTestId("scm-notice")).toContainText("Committed", { timeout: UI_MS });

  // Publish: the remote gets the branch at HEAD, and the branch tracks it.
  await expect(page.getByTestId("scm-push")).toContainText("Publish branch");
  await expect(page.getByTestId("scm-push")).toContainText("Only on this Mac");
  await page.getByTestId("scm-push").click();
  await expect(page.getByTestId("scm-notice")).toContainText("Published feature/panel to origin", { timeout: UI_MS });
  expect(git(bare, "rev-parse", "feature/panel")).toBe(git(e.repo, "rev-parse", "HEAD"));
  expect(git(e.repo, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/feature/panel");
  await expect(page.getByTestId("scm-header")).toHaveText("feature/panel → origin/feature/panel", { timeout: UI_MS });

  // A pushed commit can't be undone from the panel (no history rewrite of pushed work).
  await pickScmMenu(page, "scm-undo");
  await expect(page.getByTestId("scm-notice")).toContainText("already pushed", { timeout: UI_MS });

  // Back to main from the branch list.
  await page.getByTestId("scm-branch-button").click();
  await page.locator('[data-testid="scm-branch-item"][data-branch="main"]').click();
  await expect.poll(() => git(e.repo, "symbolic-ref", "--short", "HEAD"), { timeout: UI_MS }).toBe("main");
  await expect(page.getByTestId("scm-header")).toHaveText("main → origin/main", { timeout: UI_MS });
});
