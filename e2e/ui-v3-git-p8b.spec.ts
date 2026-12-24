// UI v3 P8b (GitSlack.dc.html), on the real built app with the scripted agent and a stand-in `gh`
// (`AFTERMATH_TEST_GH_BIN`): the Git page's parts that came with their own server. Branches lists
// local and remote branches with ahead/behind and their pull request; Issues counts comments and
// makes a card from an issue ("On the board" after); History reverts a commit after a confirmation;
// Worktrees shows sizes on disk, makes a worktree of a branch, and prunes an idle one after a
// confirmation while a worktree with changes stays.
//
// How this can fail (written before the code):
// - ahead/behind counts the wrong way round, or a remote branch is listed as local;
// - the PR column misses a branch's PR, or "Make a card" makes two cards on a double click;
// - Revert runs without the confirmation, or reverts on a dirty tree;
// - Prune removes a worktree with uncommitted changes, the main checkout, or a card's worktree.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { git, gitEnv } from "./helpers/board";
import { disposeP13, newP13Tracker, setupP13 } from "./helpers/phase13";
import { p14 } from "./helpers/phase14";
import { openScmFromSidebar } from "./helpers/scm";

const { screenshot, record, writeReport } = p14;
const tr = newP13Tracker();
const UI_MS = 20_000;
const ENV = {
  AFTERMATH_TEST_GIT_FILE_REMOTE: "on",
  AFTERMATH_TEST_GIT_SYNC_INTERVAL_MS: String(60 * 60_000),
};
const OLD = new Date("2020-01-01T00:00:00Z");

/** A worktree's index and HEAD file aged, so it reads as unused since 2020. */
function age(path: string) {
  const gitDir = git(path, "rev-parse", "--absolute-git-dir");
  for (const name of ["index", "HEAD"]) utimesSync(join(gitDir, name), OLD, OLD);
}

/**
 * A clone of a bare `main`; `feat` two commits ahead and published (the remote one behind it by
 * one); `add b` on main to revert; `stale` and `messy` worktrees on commits from 2020, `messy`
 * with an untracked file; a `spare` branch for New worktree.
 */
function makeRepo(): { repo: string; stale: string; messy: string } {
  // Physical, as git lists worktrees (`/var` is `/private/var` on macOS).
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-p8b-")));
  const bare = join(parent, "remote.git");
  const seed = join(parent, "seed");
  git(parent, "init", "-q", "--bare", "-b", "main", bare);
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  writeFileSync(join(seed, "a.txt"), "a\n");
  git(seed, "add", ".");
  git(seed, "-c", "user.name=Seed", "-c", "user.email=s@s", "commit", "-q", "-m", "init");
  git(seed, "remote", "add", "origin", bare);
  git(seed, "push", "-q", "-u", "origin", "main");
  const repo = mkdtempSync(join(parent, "proj-"));
  git(parent, "clone", "-q", bare, repo);
  git(repo, "config", "user.name", "Owner");
  git(repo, "config", "user.email", "owner@example.invalid");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "switch", "-q", "-c", "feat");
  writeFileSync(join(repo, "f.txt"), "1\n");
  git(repo, "add", "f.txt");
  git(repo, "commit", "-q", "-m", "feat one");
  git(repo, "push", "-q", "-u", "origin", "feat");
  writeFileSync(join(repo, "f.txt"), "2\n");
  git(repo, "commit", "-q", "-am", "feat two");
  git(repo, "switch", "-q", "main");
  writeFileSync(join(repo, "b.txt"), "b\n");
  git(repo, "add", "b.txt");
  git(repo, "commit", "-q", "-m", "add b");
  git(repo, "branch", "spare");
  const oldCommit = (name: string) => {
    const env = { ...gitEnv(), GIT_COMMITTER_DATE: OLD.toISOString(), GIT_AUTHOR_DATE: OLD.toISOString() };
    const sha = execFileSync("git", ["-C", repo, "commit-tree", "-m", name, "HEAD^{tree}"], { env }).toString().trim();
    git(repo, "branch", name, sha);
    const path = join(parent, name);
    git(repo, "worktree", "add", "-q", path, name);
    return path;
  };
  const stale = oldCommit("stale");
  const messy = oldCommit("messy");
  writeFileSync(join(messy, "wip.txt"), "w\n");
  age(stale);
  age(messy);
  return { repo, stale, messy };
}

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const tab = (page: Page, id: string) => page.getByTestId(`scm-tab-${id}`).click({ timeout: UI_MS });

test("ui-v3-git-p8b", async () => {
  test.setTimeout(180_000);
  const ghDir = mkdtempSync(join(tmpdir(), "aftermath-gh-"));
  const bin = join(ghDir, "gh");
  const seen = join(ghDir, "args.txt");
  const issue = (n: number, title: string, comments: number) =>
    `{"number":${n},"url":"https://github.com/o/r/issues/${n}","title":"${title}","state":"OPEN","author":{"login":"ana"},"assignees":[],"labels":[],"updatedAt":"2026-12-1${n % 10}T00:00:00Z","createdAt":"2026-12-01T00:00:00Z","comments":${comments}}`;
  const pr = `{"number":412,"url":"https://github.com/o/r/pull/412","title":"Feat","state":"OPEN","isDraft":false,"mergeable":"MERGEABLE","headRefName":"feat","baseRefName":"main","additions":1,"deletions":0,"updatedAt":"2026-12-13T00:00:00Z","createdAt":"2026-12-12T00:00:00Z","reviewDecision":"","statusCheckRollup":[]}`;
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$@" >> ${seen}
case "$*" in
*"issue view 21"*) echo '{"number":21,"url":"https://github.com/o/r/issues/21","title":"Lanes jump at the edge","body":"Drop a card near the edge.","state":"OPEN"}' ;;
*"issue list"*"--state open"*) echo '[${issue(21, "Lanes jump at the edge", 4)},${issue(19, "Approve from the lock screen", 0)}]' ;;
*"issue list"*) echo '[]' ;;
*"pr list"*"--state open"*) echo '[${pr}]' ;;
*"pr list"*) echo '[]' ;;
*) exit 1 ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  let made: { repo: string; stale: string; messy: string } | null = null;
  const e = await setupP13(tr, { ...ENV, AFTERMATH_TEST_GH_BIN: bin }, () => {
    made = makeRepo();
    return made.repo;
  });
  const { repo, stale, messy } = made as unknown as { repo: string; stale: string; messy: string };
  const page = e.page;
  await openScmFromSidebar(page, e.projectId, UI_MS);

  // Branches: local first; feat is 1 ahead of its upstream and 2 ahead of origin/main, with its PR.
  await tab(page, "branches");
  const branches = page.getByTestId("git-branches");
  const feat = branches.locator('[data-testid="git-branch-row"][data-branch="feat"]');
  await expect(feat).toBeVisible({ timeout: UI_MS });
  await expect(feat.getByTestId("git-branch-upstream")).toHaveText("1↑ 0↓");
  await expect(feat.getByTestId("git-branch-base")).toHaveText("2↑ 0↓ main");
  await expect(feat.getByTestId("git-branch-pr")).toHaveText("#412", { timeout: UI_MS });
  // One column shows: against the upstream when there is one.
  await expect(feat.getByTestId("git-branch-track")).toHaveText("1↑ 0↓");
  await expect(feat.getByTestId("git-branch-track")).toHaveAttribute("data-against", "upstream");
  // The base branch is listed first (here also the current one).
  await expect(branches.getByTestId("git-branch-row").first()).toHaveAttribute("data-branch", "main");
  const main = branches.locator('[data-testid="git-branch-row"][data-branch="main"]');
  await expect(main).toHaveAttribute("data-current", "true");
  await expect(main.getByTestId("git-branch-upstream")).toHaveText("1↑ 0↓");
  await expect(main.getByTestId("git-branch-push")).toBeVisible();
  await expect(main.getByTestId("git-branch-pr")).toHaveText("No PR");
  await page.getByTestId("git-branches-remote").click();
  await expect(branches).toHaveAttribute("data-side", "remote");
  const remoteFeat = branches.locator('[data-testid="git-branch-row"][data-branch="origin/feat"]');
  await expect(remoteFeat).toHaveAttribute("data-remote", "true");
  await expect(remoteFeat.getByTestId("git-branch-base")).toHaveText("1↑ 0↓ main");
  await expect(remoteFeat.getByTestId("git-branch-track")).toHaveAttribute("data-against", "base");
  await expect(remoteFeat.getByTestId("git-branch-pr")).toHaveText("#412");
  await expect(branches.locator('[data-testid="git-branch-row"][data-branch="origin/HEAD"]')).toHaveCount(0);
  await screenshot(page, "ui-v3-git-p8b", "branches");

  // Issues: comment counts; Make a card makes one Backlog card, then the row says it is on the board.
  await tab(page, "issues");
  const row21 = page.locator('[data-testid="git-issue-row"][data-number="21"]');
  await expect(row21.getByTestId("git-issue-comments")).toHaveText("4", { timeout: UI_MS });
  await expect(page.locator('[data-testid="git-issue-row"][data-number="19"]').getByTestId("git-issue-comments")).toHaveText("");
  await row21.getByTestId("git-issue-add").dblclick();
  await expect(row21.getByTestId("git-issue-on-board")).toBeVisible({ timeout: UI_MS });
  await expect(row21).toHaveAttribute("data-on-board", "true");
  // The server says so too: a fresh read of the list keeps the link.
  await page.getByTestId("git-issues-scope-created").click();
  await page.getByTestId("git-issues-scope-everyone").click();
  await expect(row21.getByTestId("git-issue-on-board")).toBeVisible({ timeout: UI_MS });
  expect(readFileSync(seen, "utf8").split("\n").filter((l) => l.includes("issue view 21"))).toHaveLength(1);
  await screenshot(page, "ui-v3-git-p8b", "issues");
  // "On the board" opens the board on that card: one card, in Backlog.
  await row21.getByTestId("git-issue-on-board").click();
  const card = page.locator('[data-testid="board-card"]').filter({ hasText: "Lanes jump at the edge" });
  await expect(card).toHaveCount(1, { timeout: UI_MS });
  await page.keyboard.press("Escape");
  await openScmFromSidebar(page, e.projectId, UI_MS);

  // History: Revert asks first; Cancel changes nothing, Revert makes the revert commit.
  await tab(page, "changes");
  await page.getByTestId("scm-left-history").click({ timeout: UI_MS });
  const addB = page.locator('[data-testid="scm-log-row"]').filter({ hasText: "add b" });
  await addB.click({ timeout: UI_MS });
  const detail = page.getByTestId("scm-commit-detail");
  await expect(detail).toContainText("add b", { timeout: UI_MS });
  await detail.getByTestId("scm-commit-revert").click();
  await expect(page.getByTestId("scm-revert-confirm")).toBeVisible();
  await page.getByTestId("scm-revert-confirm-cancel").click();
  expect(git(repo, "log", "-1", "--format=%s")).toBe("add b");
  await detail.getByTestId("scm-commit-revert").click();
  await page.getByTestId("scm-revert-confirm-confirm").click();
  await expect(page.getByTestId("scm-notice")).toContainText("Reverted", { timeout: UI_MS });
  expect(git(repo, "log", "-1", "--format=%s")).toBe('Revert "add b"');
  expect(existsSync(join(repo, "b.txt"))).toBe(false);

  // Worktrees: sizes; New worktree of `spare`; Prune idle takes `stale` only, after the confirmation.
  await tab(page, "branches");
  await page.getByTestId("git-branches-worktrees").click({ timeout: UI_MS });
  const list = page.getByTestId("git-worktrees");
  const staleRow = list.locator(`[data-testid="git-worktree-row"][data-path="${stale}"]`);
  await expect(staleRow).toHaveAttribute("data-idle", "true", { timeout: UI_MS });
  await expect(list.locator(`[data-testid="git-worktree-row"][data-path="${messy}"]`)).not.toHaveAttribute("data-idle", "true");
  await expect(list.locator('[data-testid="git-worktree-row"][data-main="true"]').getByTestId("git-worktree-size")).toHaveText(/\d+ (B|KB|MB)/, {
    timeout: UI_MS,
  });
  await expect(page.getByTestId("git-worktrees-summary")).toContainText("on disk");
  await page.getByTestId("git-worktrees-new").click();
  await page.locator('[data-testid="git-worktrees-new-branch"][data-branch="spare"]').click();
  await expect(page.getByTestId("scm-notice")).toContainText("Made a worktree of spare", { timeout: UI_MS });
  await expect(list.getByTestId("git-worktree-row").filter({ hasText: "spare" })).toHaveCount(1, { timeout: UI_MS });
  expect(git(repo, "worktree", "list")).toContain("[spare]");

  await expect(page.getByTestId("git-worktrees-prune")).toHaveText("Prune 1 idle");
  await page.getByTestId("git-worktrees-prune").click();
  await expect(page.getByTestId("git-worktrees-prune-confirm")).toContainText("stale");
  await page.getByTestId("git-worktrees-prune-confirm-cancel").click();
  expect(existsSync(stale)).toBe(true);
  await page.getByTestId("git-worktrees-prune").click();
  await page.getByTestId("git-worktrees-prune-confirm-confirm").click();
  await expect(page.getByTestId("scm-notice")).toContainText("Removed 1 worktree", { timeout: UI_MS });
  await expect(staleRow).toHaveCount(0, { timeout: UI_MS });
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(join(messy, "wip.txt"))).toBe(true);
  expect(git(repo, "branch", "--list", "stale")).toContain("stale");
  await expect(page.getByTestId("git-worktrees-prune")).toHaveCount(0);
  await screenshot(page, "ui-v3-git-p8b", "worktrees");
});
