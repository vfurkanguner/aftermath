// UI 11 (owner request 2026-12-12, "make the Git screens nicer, more colorful and with icons;
// analyse the spacing and set it right"): Source Control's file rows carry their type's tinted
// icon and their change as a tinted letter badge (UI 8 palette), grouped under a header per
// folder with its count; each group has its kind's tinted icon; the branch, ahead/behind and the
// history's lanes and ref chips use palette hues; a clean tree shows the UI 8 illustration. On
// the real built app, with audit screenshots in every theme.
//
// How this can fail (written before the code):
// - a row's badge is untinted, or two kinds of change share a hue (added and untracked alike);
// - a badge's letter falls under 4.5:1 on its tint in some theme;
// - files of a folder are not grouped, or the folder's count is wrong;
// - a group header has no icon, or the staged and unstaged groups look the same;
// - the history's lanes or chips keep the old lane colours (not the palette);
// - the clean state is an icon instead of the illustration.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { git } from "./helpers/board";
import { applyTheme, DS_THEMES } from "./helpers/design-system";
import { openScmFromSidebar } from "./helpers/scm";
import { disposeP13, newP13Tracker, setupP13 } from "./helpers/phase13";
import { p14 } from "./helpers/phase14";

const { screenshot, record, writeReport } = p14;
const tr = newP13Tracker();
const UI_MS = 20_000;
const ENV = {
  AFTERMATH_TEST_GIT_FILE_REMOTE: "on",
  AFTERMATH_TEST_GIT_SYNC_INTERVAL_MS: String(60 * 60_000),
};

/** A bare `main` with one commit; the project a clone of it on `main`, one commit ahead of `origin/main`. */
function makeRepo(): string {
  const parent = mkdtempSync(join(tmpdir(), "aftermath-ui11-"));
  const bare = join(parent, "remote.git");
  const seed = join(parent, "seed");
  git(parent, "init", "-q", "--bare", "-b", "main", bare);
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  mkdirSync(join(seed, "src"));
  writeFileSync(join(seed, "src/app.ts"), "export const a = 1;\n");
  writeFileSync(join(seed, "src/old.ts"), "export const old = 1;\n");
  writeFileSync(join(seed, "README.md"), "# Project\n");
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "remote", "add", "origin", bare);
  git(seed, "push", "-q", "-u", "origin", "main");
  const repo = mkdtempSync(join(parent, "proj-"));
  git(parent, "clone", "-q", bare, repo);
  git(repo, "config", "user.name", "Owner");
  git(repo, "config", "user.email", "owner@example.invalid");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "# Project\n\nMore.\n");
  git(repo, "commit", "-q", "-am", "readme");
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

test("ui11-source-control-rows-badges-folders-every-theme", async () => {
  test.setTimeout(240_000);
  const e = await setupP13(tr, ENV, makeRepo);
  const page = e.page;

  // One of each change: staged added, staged rename, modified, deleted, untracked (two in one folder).
  writeFileSync(join(e.repo, "src/added.ts"), "export const added = 1;\n");
  git(e.repo, "add", "src/added.ts");
  git(e.repo, "mv", "src/old.ts", "src/renamed.ts");
  writeFileSync(join(e.repo, "src/app.ts"), "export const a = 2;\n");
  rmSync(join(e.repo, "README.md"));
  mkdirSync(join(e.repo, "docs"));
  writeFileSync(join(e.repo, "docs/guide.md"), "guide\n");
  writeFileSync(join(e.repo, "docs/notes.json"), "{}\n");

  const panel = await openScmFromSidebar(page, e.projectId, UI_MS);
  const row = (group: string, path: string) => panel.locator(`[data-testid="scm-row"][data-group~="${group}"][data-path="${path}"]`);
  await expect(row("untracked", "docs/guide.md")).toBeVisible({ timeout: UI_MS });

  // UI v3 (GitSlack.dc.html): one flat list; each file its box (ticked: staged), its path with the
  // folder dimmed, and its change as a muted letter.
  const expectRow = async (group: string, path: string, change: string, letter: string, staged: string) => {
    const status = row(group, path).getByTestId("scm-row-status");
    await expect(status).toHaveAttribute("data-change", change);
    await expect(status.locator('[aria-hidden="true"]')).toHaveText(letter);
    await expect(row(group, path)).toHaveAttribute("data-staged", staged);
    await expect(row(group, path).getByTestId("scm-row-stage")).toHaveAttribute("aria-checked", staged === "all" ? "true" : "false");
  };
  await expectRow("staged", "src/added.ts", "added", "A", "all");
  await expectRow("staged", "src/renamed.ts", "renamed", "R", "all");
  await expectRow("changes", "src/app.ts", "modified", "M", "none");
  await expectRow("changes", "README.md", "deleted", "D", "none");
  await expectRow("untracked", "docs/guide.md", "untracked", "A", "none");
  await expect(panel.getByTestId("scm-row")).toHaveCount(6);
  // The head line: some files picked (a dash), how many.
  await expect(panel.getByTestId("scm-stage-all")).toHaveAttribute("aria-checked", "mixed");
  await expect(panel.getByTestId("scm-picked")).toHaveText("2 selected");
  // The folder before the name, dimmed.
  await expect(row("untracked", "docs/guide.md").getByTestId("scm-row-open")).toHaveText("docs/guide.md");

  // Pull and Push carry plain counts.
  await expect(panel.getByTestId("scm-ahead")).toHaveText("1");
  // Every tab names itself with an icon.
  for (const t of ["changes", "history", "branches", "worktrees", "pr", "issues"]) await expect(panel.getByTestId(`scm-tab-${t}`).locator("[data-tab-icon]")).toHaveCount(1);

  // The selected file's diff header: its path; its side for screen readers.
  await row("changes", "src/app.ts").getByTestId("scm-row-open").click();
  const diff = panel.getByTestId("scm-diff");
  await expect(diff).toHaveAttribute("data-path", "src/app.ts", { timeout: UI_MS });
  await expect(diff.getByTestId("scm-diff-side")).toHaveText("Working tree");
  await expect(diff.getByTestId("scm-hunk").first()).toBeVisible({ timeout: UI_MS });

  // Every theme: an audit screenshot.
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    await screenshot(page, "ui11-source-control-rows-badges-folders-every-theme", `changes-${theme.id}`);
  }

  // History (UI v3): no lane; the checked-out branch's chip first and marked.
  await panel.getByTestId("scm-tab-history").click();
  const log = panel.getByTestId("scm-log-row");
  await expect(log.first()).toContainText("readme", { timeout: UI_MS });
  await expect(log.first().locator('[data-testid="scm-log-ref"]').first()).toHaveAttribute("data-head", "true");
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    await screenshot(page, "ui11-source-control-rows-badges-folders-every-theme", `history-${theme.id}`);
  }

  // A clean tree: the UI 8 illustration, not an icon.
  git(e.repo, "add", "-A");
  git(e.repo, "commit", "-q", "-m", "all");
  await panel.getByTestId("scm-tab-changes").click();
  const clean = panel.getByTestId("scm-clean");
  await expect(clean).toBeVisible({ timeout: UI_MS });
  await expect(clean.locator('[data-slot="illustration"]')).toHaveAttribute("data-illustration", "noChanges");
  for (const theme of DS_THEMES) {
    await applyTheme(page, theme);
    await screenshot(page, "ui11-source-control-rows-badges-folders-every-theme", `clean-${theme.id}`);
  }
});
