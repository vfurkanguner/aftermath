// UI 2 (owner request 2026-12-08): Source Control moved from the board to the sidebar. The
// sidebar panel's project header (Sidebar panel v2: a project's view) has a mono git line
// ("main ↑1 · uncommitted") that opens the project's Source Control panel, and the header's
// context menu offers it too; the board header has no git line or
// Source Control button any more. On the real built app, the project a clone of a local bare
// remote (allowed only by the e2e switch `AFTERMATH_TEST_GIT_FILE_REMOTE`).
//
// How this can fail (written before the code):
// - the sidebar shows no git line, the wrong branch, or a dirty dot on a clean checkout (or none
//   on a dirty one);
// - the line does not follow a commit or a push made in the panel (↑1, then nothing);
// - clicking the line or the menu's Source Control opens nothing, or another project's panel;
// - the board header still shows the old git line or its Source Control button;
// - the panel's keys (⌥⌘↑ push) do nothing, or the Changes / History / Pull request views are missing;
// - a clean checkout shows an empty list instead of its empty state.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { git } from "./helpers/board";
import { openScmFromSidebar, projectGitLine, showProjectInSidebar } from "./helpers/scm";
import { disposeP13, newP13Tracker, setupP13 } from "./helpers/phase13";
import { p14 } from "./helpers/phase14";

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
  const parent = mkdtempSync(join(tmpdir(), "aftermath-ui2-"));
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

test("ui2-sidebar-git-line-opens-source-control-and-follows-it", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, ENV, makeClonedRepo);
  const page = e.page;

  // The board header has no git line and no Source Control button.
  await expect(page.getByTestId("board-git")).toHaveCount(0);
  await expect(page.getByTestId("board-git-scm")).toHaveCount(0);

  // The sidebar panel header's line (the project's view): the branch, in sync, clean.
  await showProjectInSidebar(page, e.projectId);
  const line = projectGitLine(page, e.projectId);
  await expect(line.getByTestId("sidebar-project-git")).toHaveText("main · clean", { timeout: UI_MS });
  await expect(line.getByTestId("project-git-branch")).toHaveText("main", { timeout: UI_MS });
  await expect(line).toHaveAttribute("data-dirty", "false");
  await expect(line.getByTestId("project-git-ahead")).toHaveCount(0);
  await expect(line.getByTestId("project-git-behind")).toHaveCount(0);
  await expect(line).toHaveAttribute("aria-label", /: main, clean$/);
  // A 24 px hit target (WCAG 2.5.8; main was red: phase-10-audit hit-target on project-git), its
  // text still the one 14 px mono line.
  const box = await line.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { width: r.width, height: r.height };
  });
  expect(box.height, "the git line's hit target is at least 24 px tall").toBeGreaterThanOrEqual(24);
  expect(box.width, "the git line's hit target is at least 24 px wide").toBeGreaterThanOrEqual(24);

  // A new file: the window's focus re-reads it, the dirty dot shows.
  writeFileSync(join(e.repo, "notes.md"), "hello\n");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(line).toHaveAttribute("data-dirty", "true", { timeout: UI_MS });
  await expect(line.getByTestId("project-git-dirty")).toBeVisible();
  await expect(line.getByTestId("sidebar-project-git")).toHaveText("main · uncommitted");

  // The line opens this project's Source Control as a dock tab, with its three views.
  const panel = await openScmFromSidebar(page, e.projectId, UI_MS);
  await expect(page.locator(`[data-testid="dock-tab"][data-kind="scm"][data-project-id="${e.projectId}"]`)).toBeVisible();
  for (const view of ["changes", "history", "pr"]) await expect(panel.getByTestId(`scm-tab-${view}`)).toBeVisible();
  const row = panel.locator('[data-testid="scm-row"][data-group~="untracked"][data-path="notes.md"]');
  await expect(row).toBeVisible({ timeout: UI_MS });
  // UI v3: the change's mark is an icon; its kind is on the badge.
  await expect(row.getByTestId("scm-row-status")).toHaveAttribute("data-change", "untracked");
  await screenshot(page, "ui2-sidebar-git-line-opens-source-control-and-follows-it", "panel");

  // Stage and commit in the panel: the sidebar says ↑1 at once (no poll to wait for).
  await row.getByTestId("scm-row-stage").click();
  await expect(panel.locator('[data-testid="scm-row"][data-group~="staged"][data-path="notes.md"]')).toBeVisible({ timeout: UI_MS });
  await panel.getByTestId("scm-message").fill("Add notes");
  await panel.getByTestId("scm-message").press("Meta+Enter");
  await expect(panel.getByTestId("scm-notice")).toContainText("Committed", { timeout: UI_MS });
  await expect(panel.getByTestId("scm-ahead")).toHaveText("1", { timeout: UI_MS });
  await expect(line.getByTestId("project-git-ahead")).toHaveText("1", { timeout: UI_MS });
  await expect(line).toHaveAttribute("data-dirty", "false", { timeout: UI_MS });
  await expect(panel.getByTestId("scm-clean")).toBeVisible({ timeout: UI_MS });

  // ⌥⌘↑ pushes while focus is in the panel: the remote has the commit, the line is in sync again.
  // UI v3: a clean tree shows "Nothing to commit" (no message box), so focus the page's Fetch.
  await panel.getByTestId("scm-fetch").focus();
  await page.keyboard.press("Alt+Meta+ArrowUp");
  await expect(panel.getByTestId("scm-notice")).toContainText("origin", { timeout: UI_MS });
  expect(git(bare, "rev-parse", "main")).toBe(git(e.repo, "rev-parse", "HEAD"));
  await expect(line.getByTestId("project-git-ahead")).toHaveCount(0, { timeout: UI_MS });
  await expect(panel.getByTestId("scm-ahead")).toHaveCount(0);
  await screenshot(page, "ui2-sidebar-git-line-opens-source-control-and-follows-it", "pushed");
});

test("ui2-project-context-menu-opens-source-control", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, ENV, makeClonedRepo);
  const page = e.page;
  // The project's header in the sidebar panel (its view), with its git line.
  await showProjectInSidebar(page, e.projectId);
  const projectRow = page.locator(`[data-testid="sidebar-project-header"][data-project-id="${e.projectId}"]`);
  await expect(projectGitLine(page, e.projectId)).toBeVisible({ timeout: UI_MS });

  // Right-click: Board, New chat and Source Control (enabled for a git checkout).
  await projectRow.click({ button: "right" });
  const menu = page.locator(`[data-testid="project-menu"][data-project-id="${e.projectId}"]`);
  await expect(menu).toBeVisible({ timeout: UI_MS });
  await expect(menu.getByTestId("project-menu-board")).toBeVisible();
  await expect(menu.getByTestId("project-menu-new-chat")).toBeVisible();
  const scm = menu.getByTestId("project-menu-scm");
  await expect(scm).not.toHaveAttribute("data-disabled", /.*/);
  await screenshot(page, "ui2-project-context-menu-opens-source-control", "menu");
  await scm.click();
  const panel = page.locator(`[data-testid="scm-panel"][data-project-id="${e.projectId}"]`);
  await expect(panel).toHaveAttribute("data-state", "ok", { timeout: UI_MS });
  // A clean checkout: the empty state, not an empty list (UI v3: "Nothing to commit").
  await expect(panel.getByTestId("scm-clean")).toContainText("Nothing to commit");
  await expect(panel.getByTestId("scm-row")).toHaveCount(0);

  // From the keyboard: Shift+F10 on the header's focused git line opens the same menu.
  await projectGitLine(page, e.projectId).focus();
  await page.keyboard.press("Shift+F10");
  await expect(menu).toBeVisible({ timeout: UI_MS });
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden({ timeout: UI_MS });

  // History: the clone's one commit, with its branch chips.
  await panel.getByTestId("scm-tab-history").click();
  const log = panel.getByTestId("scm-log-row");
  await expect(log).toHaveCount(1, { timeout: UI_MS });
  await expect(log.first()).toContainText("init");
  await expect(log.first().getByTestId("scm-log-ref").first()).toHaveText("main");
});
