// Git panel part 2 (spec 2026-12-07-git-panel-part-2-design.md), on the real built app with the
// scripted agent: hunk staging, the ✨ draft, the History graph, a merge conflict resolved in the
// panel, and the PR card from a stand-in `gh` (`AFTERMATH_TEST_GH_BIN`). The project is a clone of
// a local bare remote (allowed only by the e2e switch `AFTERMATH_TEST_GIT_FILE_REMOTE`).
//
// How this can fail (written before the code):
// - a hunk's Stage stages the whole file, the other hunk, or nothing;
// - ✨ commits, leaves the box empty, or runs without being clicked;
// - History lists commits out of topo order, draws a merge on one lane, or a commit's diff is empty;
// - Take theirs leaves the file unmerged, keeps markers, or writes ours;
// - the PR card blocks the panel when `gh` answers, or shows no checks.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { git } from "./helpers/board";
import { expectCssInEveryTheme } from "./helpers/design-system";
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

const LINES = Array.from({ length: 20 }, (_, i) => `export const v${i + 1} = ${i + 1};`);

/** A clone of a bare `main` whose `src/app.ts` has 20 lines. */
function makeClonedRepo(): string {
  const parent = mkdtempSync(join(tmpdir(), "aftermath-scm2-"));
  const bare = join(parent, "remote.git");
  const seed = join(parent, "seed");
  git(parent, "init", "-q", "--bare", "-b", "main", bare);
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  mkdirSync(join(seed, "src"));
  writeFileSync(join(seed, "src/app.ts"), `${LINES.join("\n")}\n`);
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

async function openPanel(page: Page, projectId: string) {
  // UI 2: Source Control opens from the sidebar header's git line, which shows in the project's
  // view only (Sidebar panel v2): the rail starts at All, so pick the project first.
  return openScmFromSidebar(page, projectId, UI_MS);
}

const row = (page: Page, group: string, path: string) =>
  page.locator(`[data-testid="scm-row"][data-group="${group}"][data-path="${path}"]`);
const idle = (page: Page) => expect(page.getByTestId("scm-panel")).not.toHaveAttribute("data-busy", /.+/, { timeout: UI_MS });

test("git-panel-2-hunk-stage-and-draft", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, ENV, makeClonedRepo);
  const head = git(e.repo, "rev-parse", "HEAD");
  // Two hunks: line 2 and line 19.
  const edited = LINES.map((l, i) => (i === 1 ? "export const v2 = 200;" : i === 18 ? "export const v19 = 1900;" : l));
  writeFileSync(join(e.repo, "src/app.ts"), `${edited.join("\n")}\n`);
  const page = e.page;
  await openPanel(page, e.projectId);
  await row(page, "changes", "src/app.ts").locator("button").first().click();
  await expect(page.getByTestId("scm-hunk")).toHaveCount(2, { timeout: UI_MS });

  // Stage only the first hunk.
  await page.getByTestId("scm-hunk").first().getByTestId("scm-hunk-stage").click();
  await idle(page);
  await expect.poll(() => git(e.repo, "diff", "--cached", "--no-color"), { timeout: UI_MS }).toContain("v2 = 200");
  expect(git(e.repo, "diff", "--cached", "--no-color")).not.toContain("1900");
  expect(git(e.repo, "diff", "--no-color")).toContain("v19 = 1900");
  await expect(row(page, "staged", "src/app.ts")).toBeVisible({ timeout: UI_MS });
  await expect(row(page, "changes", "src/app.ts")).toBeVisible();

  // ✨ fills the box from the staged diff; nothing is committed.
  await expect(page.getByTestId("scm-message")).toHaveValue("");
  await page.getByTestId("scm-draft").click();
  await expect(page.getByTestId("scm-message")).toHaveValue(/^Update src\/app\.ts\n\nDrafted by the scripted agent \(haiku\)\.$/, { timeout: UI_MS });
  expect(git(e.repo, "rev-parse", "HEAD")).toBe(head);
  await page.getByTestId("scm-commit").click();
  await expect(page.getByTestId("scm-notice")).toContainText("Committed", { timeout: UI_MS });
  expect(git(e.repo, "log", "-1", "--format=%s")).toBe("Update src/app.ts");
  // The second hunk is still a change on disk, not in the commit.
  expect(git(e.repo, "show", "--no-color", "HEAD")).not.toContain("1900");
});

test("git-panel-2-history-graph", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, ENV, () => {
    const repo = makeClonedRepo();
    git(repo, "checkout", "-q", "-b", "side");
    writeFileSync(join(repo, "side.txt"), "side\n");
    git(repo, "add", "side.txt");
    git(repo, "commit", "-q", "-m", "side work");
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "main.txt"), "main\n");
    git(repo, "add", "main.txt");
    git(repo, "commit", "-q", "-m", "main work");
    git(repo, "merge", "-q", "--no-ff", "-m", "merge side", "side");
    return repo;
  });
  const page = e.page;
  await openPanel(page, e.projectId);
  await page.getByTestId("scm-tab-history").click();
  const rows = page.getByTestId("scm-log-row");
  await expect(rows).toHaveCount(4, { timeout: UI_MS });
  await expect(rows.first()).toContainText("merge side");
  await expect(rows.first()).toContainText("main");
  // The side commit sits on its own lane.
  await expect(page.locator('[data-testid="scm-log-row"][data-lane="1"]')).toHaveCount(1);
  await rows.nth(1).click();
  const detail = page.getByTestId("scm-commit-detail");
  await expect(detail).toBeVisible({ timeout: UI_MS });
  await expect(detail.getByTestId("scm-commit-file")).toHaveCount(1);
  await expect(detail.getByTestId("scm-commit-file").first()).toHaveAttribute("data-path", /^(side|main)\.txt$/);
});

test("git-panel-2-conflict-take-theirs", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, ENV, () => {
    const repo = makeClonedRepo();
    git(repo, "checkout", "-q", "-b", "theirs");
    writeFileSync(join(repo, "src/app.ts"), "export const theirs = true;\n");
    git(repo, "commit", "-q", "-am", "theirs");
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "src/app.ts"), "export const ours = true;\n");
    git(repo, "commit", "-q", "-am", "ours");
    try {
      git(repo, "merge", "theirs");
    } catch {
      // The conflict is the point.
    }
    return repo;
  });
  const page = e.page;
  await openPanel(page, e.projectId);
  await expect(page.getByTestId("scm-conflict-banner")).toContainText("Merge branch 'theirs'", { timeout: UI_MS });
  await row(page, "conflicts", "src/app.ts").locator("button").first().click();
  const editor = page.getByTestId("scm-conflict-editor");
  await expect(editor).toBeVisible({ timeout: UI_MS });
  await expect(editor.getByTestId("scm-conflict-region")).toHaveCount(1);
  // Picking Theirs in the region shows the result; Save stays off while markers remain.
  await expect(editor.getByTestId("scm-conflict-save")).toBeDisabled();
  await editor.getByTestId("scm-region-theirs").click();
  await expect(editor.getByTestId("scm-conflict-result")).toHaveValue("export const theirs = true;\n");
  await editor.getByTestId("scm-conflict-save").click();
  await idle(page);
  await expect.poll(() => git(e.repo, "ls-files", "-u"), { timeout: UI_MS }).toBe("");
  expect(readFileSync(join(e.repo, "src/app.ts"), "utf8")).toBe("export const theirs = true;\n");
  await expect(row(page, "staged", "src/app.ts")).toBeVisible({ timeout: UI_MS });
  // The resolve is in the Undo stack.
  await expect(page.getByTestId("scm-undo-item").first()).toContainText("Resolve src/app.ts (edited)");
});

/** A merge of `theirs` into `main` that conflicts on `src/app.ts`. */
function conflictedMergeRepo(): string {
  const repo = makeClonedRepo();
  git(repo, "checkout", "-q", "-b", "theirs");
  writeFileSync(join(repo, "src/app.ts"), "export const theirs = true;\n");
  git(repo, "commit", "-q", "-am", "theirs");
  git(repo, "checkout", "-q", "main");
  writeFileSync(join(repo, "src/app.ts"), "export const ours = true;\n");
  git(repo, "commit", "-q", "-am", "ours");
  try {
    git(repo, "merge", "theirs");
  } catch {
    // The conflict is the point.
  }
  return repo;
}

// Follow-ups D (2026-12-07): Undo of a resolve put the bytes back but left the index resolved,
// so a commit would have recorded the resolved blob under the markers the owner saw.
test("git-panel-2-conflict-undo-reopens-the-conflict", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, ENV, conflictedMergeRepo);
  const page = e.page;
  await openPanel(page, e.projectId);
  await row(page, "conflicts", "src/app.ts").locator("button").first().click();
  const editor = page.getByTestId("scm-conflict-editor");
  await expect(editor).toBeVisible({ timeout: UI_MS });
  await editor.getByTestId("scm-conflict-theirs").click();
  await idle(page);
  await expect.poll(() => git(e.repo, "ls-files", "-u"), { timeout: UI_MS }).toBe("");
  await expect(row(page, "staged", "src/app.ts")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("scm-undo-item").first()).toContainText("Resolve src/app.ts (theirs)");

  await page.getByTestId("scm-undo").click();
  await idle(page);
  // The file is a conflict again: markers on disk and the three stages back in the index.
  await expect.poll(() => git(e.repo, "ls-files", "-u", "--", "src/app.ts").split("\n").length, { timeout: UI_MS }).toBe(3);
  expect(readFileSync(join(e.repo, "src/app.ts"), "utf8")).toContain("<<<<<<<");
  await expect(row(page, "conflicts", "src/app.ts")).toBeVisible({ timeout: UI_MS });
  await expect(row(page, "staged", "src/app.ts")).toHaveCount(0);
});

// Follow-ups D: during a rebase git's ours is the upstream and theirs is the owner's commit, so the
// buttons say which is which instead of "Take ours / Take theirs".
test("git-panel-2-rebase-conflict-names-its-sides", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr, ENV, () => {
    const repo = makeClonedRepo();
    git(repo, "checkout", "-q", "-b", "upstream");
    writeFileSync(join(repo, "src/app.ts"), "export const upstream = true;\n");
    git(repo, "commit", "-q", "-am", "upstream change");
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "src/app.ts"), "export const mine = true;\n");
    git(repo, "commit", "-q", "-am", "my change");
    try {
      git(repo, "rebase", "upstream");
    } catch {
      // The conflict is the point.
    }
    return repo;
  });
  const page = e.page;
  await openPanel(page, e.projectId);
  await row(page, "conflicts", "src/app.ts").locator("button").first().click();
  const editor = page.getByTestId("scm-conflict-editor");
  await expect(editor).toBeVisible({ timeout: UI_MS });
  await expect(editor.getByTestId("scm-conflict-ours")).toHaveText("Keep upstream");
  await expect(editor.getByTestId("scm-conflict-theirs")).toHaveText("Keep my commit");
  await expect(editor.getByTestId("scm-region-ours")).toHaveText("Upstream");
  await expect(editor.getByTestId("scm-region-theirs")).toHaveText("My commit");
  // "Keep my commit" keeps the owner's change (git's theirs during a rebase).
  await editor.getByTestId("scm-conflict-theirs").click();
  await idle(page);
  await expect.poll(() => git(e.repo, "ls-files", "-u"), { timeout: UI_MS }).toBe("");
  expect(readFileSync(join(e.repo, "src/app.ts"), "utf8")).toBe("export const mine = true;\n");
});

// Follow-ups D: `gh pr checks` also exits 1 for real errors; that is "unavailable", not "No checks".
test("git-panel-2-pr-checks-unavailable", async () => {
  test.setTimeout(120_000);
  const bin = join(mkdtempSync(join(tmpdir(), "aftermath-gh-")), "gh");
  writeFileSync(
    bin,
    `#!/bin/sh
case "$2" in
view) echo '{"number":8,"url":"https://github.com/o/r/pull/8","state":"OPEN","title":"Flaky CI","isDraft":false,"reviewDecision":"","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","headRefOid":"abc","baseRefName":"main"}' ;;
checks) echo 'HTTP 502: Bad Gateway (https://api.github.com/graphql)' >&2; exit 1 ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  const e = await setupP13(tr, { ...ENV, AFTERMATH_TEST_GH_BIN: bin }, makeClonedRepo);
  const page = e.page;
  await openPanel(page, e.projectId);
  // UI 2: the PR is the panel's "Pull request" view.
  await page.getByTestId("scm-tab-pr").click();
  const card = page.getByTestId("scm-pr");
  await expect(card).toHaveAttribute("data-state", "pr", { timeout: UI_MS });
  await expect(card.getByTestId("scm-pr-checks")).toHaveText("Checks unavailable");
  await expect(card.getByTestId("scm-pr-check")).toHaveCount(0);
});

// Follow-ups D: a local branch tracking a remote branch of another name (`feat` → `origin/feature-x`):
// gh is asked about `feature-x`, so the PR is found.
test("git-panel-2-pr-found-by-the-upstream-branch-name", async () => {
  test.setTimeout(120_000);
  const dir = mkdtempSync(join(tmpdir(), "aftermath-gh-"));
  const bin = join(dir, "gh");
  const seen = join(dir, "args.txt");
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$@" >> ${seen}
case "$2" in
view) if [ "$3" = "feature-x" ]; then echo '{"number":9,"url":"https://github.com/o/r/pull/9","state":"OPEN","title":"Feature X","isDraft":false,"reviewDecision":"","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","headRefOid":"abc","baseRefName":"main"}'; else echo "no pull requests found for branch \\"$3\\"" >&2; exit 1; fi ;;
checks) echo '[]' ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  const e = await setupP13(tr, { ...ENV, AFTERMATH_TEST_GH_BIN: bin }, () => {
    const repo = makeClonedRepo();
    git(repo, "checkout", "-q", "-b", "feat");
    writeFileSync(join(repo, "feat.txt"), "feat\n");
    git(repo, "add", "feat.txt");
    git(repo, "commit", "-q", "-m", "Add feat");
    git(repo, "push", "-q", "-u", "origin", "feat:feature-x");
    return repo;
  });
  const page = e.page;
  await openPanel(page, e.projectId);
  // UI 2: the PR is the panel's "Pull request" view.
  await page.getByTestId("scm-tab-pr").click();
  const card = page.getByTestId("scm-pr");
  await expect(card).toHaveAttribute("data-state", "pr", { timeout: UI_MS });
  await expect(card.getByTestId("scm-pr-link")).toHaveText("#9 Feature X");
  expect(readFileSync(seen, "utf8")).toContain("pr view feature-x --json");
});

test("git-panel-2-pr-card", async () => {
  test.setTimeout(120_000);
  const bin = join(mkdtempSync(join(tmpdir(), "aftermath-gh-")), "gh");
  writeFileSync(
    bin,
    `#!/bin/sh
case "$2" in
view) echo '{"number":7,"url":"https://github.com/o/r/pull/7","state":"OPEN","title":"Panel PR","isDraft":false,"reviewDecision":"","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","headRefOid":"abc","baseRefName":"main"}' ;;
checks) echo '[{"name":"build","state":"SUCCESS","bucket":"pass","link":"https://example.invalid/1","workflow":"CI"},{"name":"test","state":"FAILURE","bucket":"fail","link":"","workflow":"CI"}]'; exit 1 ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  const e = await setupP13(tr, { ...ENV, AFTERMATH_TEST_GH_BIN: bin }, makeClonedRepo);
  const page = e.page;
  await openPanel(page, e.projectId);
  // UI 2: the PR is the panel's "Pull request" view.
  await page.getByTestId("scm-tab-pr").click();
  const card = page.getByTestId("scm-pr");
  await expect(card).toHaveAttribute("data-state", "pr", { timeout: UI_MS });
  await expect(card.getByTestId("scm-pr-link")).toHaveText("#7 Panel PR");
  await expect(card.getByTestId("scm-pr-checks")).toHaveText("1 failing");
  await expect(card.getByTestId("scm-pr-check")).toHaveCount(2);
  // The rest of the panel works alongside it.
  await page.getByTestId("scm-tab-changes").click();
  writeFileSync(join(e.repo, "x.txt"), "x\n");
  await expect(row(page, "untracked", "x.txt")).toBeVisible({ timeout: UI_MS });
});

// UI v2 Pull requests: the sidebar's Pull requests opens every project's PRs (from `gh pr list`),
// what they ask of the owner above the list; Merged reads the merged ones.
test("pull-requests-screen", async () => {
  test.setTimeout(120_000);
  const dir = mkdtempSync(join(tmpdir(), "aftermath-gh-"));
  const bin = join(dir, "gh");
  const seen = join(dir, "args.txt");
  const pr = (n: number, title: string, extra: string) =>
    `{"number":${n},"url":"https://github.com/o/r/pull/${n}","title":"${title}","state":"OPEN","isDraft":false,"mergeable":"MERGEABLE","headRefName":"me/b${n}","baseRefName":"main","additions":${n * 10},"deletions":${n},"updatedAt":"2026-12-13T00:00:0${n}Z","createdAt":"2026-12-0${3 - n}T00:00:00Z",${extra}}`;
  writeFileSync(
    bin,
    `#!/bin/sh
echo "$@" >> ${seen}
case "$*" in
*"pr list"*"--state open"*) echo '[${pr(1, "Lane drags keep the goal filter", `"reviewDecision":"REVIEW_REQUIRED","statusCheckRollup":[{"status":"COMPLETED","conclusion":"FAILURE"}]`)},${pr(2, "Webhook retry backoff", `"reviewDecision":"APPROVED","statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS"}]`)}]' ;;
*"pr list"*"--state closed"*) echo '[${pr(3, "Merged one", `"reviewDecision":"APPROVED","statusCheckRollup":[]`).replace('"OPEN"', '"MERGED"')},${pr(4, "Closed one", `"reviewDecision":"","statusCheckRollup":[]`).replace('"OPEN"', '"CLOSED"')}]' ;;
*"pr list"*) echo '[]' ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  const e = await setupP13(tr, { ...ENV, AFTERMATH_TEST_GH_BIN: bin }, makeClonedRepo);
  const page = e.page;
  await page.getByTestId("sidebar-pull-requests").click({ timeout: UI_MS });
  const screen = page.getByTestId("pull-requests");
  const rows = screen.getByTestId("pull-requests-row");
  await expect(rows).toHaveCount(2, { timeout: UI_MS });
  // Newest first.
  await expect(rows.first()).toHaveAttribute("data-number", "2");
  await expect(rows.first().getByTestId("pull-requests-review")).toHaveText("Approved");
  await expect(rows.nth(1).getByTestId("pull-requests-checks")).toHaveText("1 check failing");
  // UI v2 audit detail pass (PullRequests.dc.html): the page is at most 880 wide, a row's status
  // column 150, in every theme.
  await expectCssInEveryTheme(page, [
    [screen.locator(":scope > div").first(), "max-width", "880px"],
    [rows.first().getByTestId("pull-requests-checks").locator(".."), "width", "150px"],
  ]);
  await expect(rows.nth(1).getByTestId("pull-requests-review")).toHaveText("Needs your review");
  await expect(rows.nth(1)).toHaveAttribute("href", "https://github.com/o/r/pull/1");
  await expect(screen.getByTestId("pull-requests-summary")).toContainText("1 needs your review");
  await expect(screen.getByTestId("pull-requests-summary")).toContainText("1 has failing checks");
  await expect(screen.getByTestId("pull-requests-open")).toHaveText("Open · 2");

  // Design sync 2026-12-14: Refresh reads the list again and says when it last did.
  const refresh = screen.getByTestId("pull-requests-refresh");
  await expect(refresh).toHaveAttribute("aria-label", "Refresh, updated just now");
  const reads = () => readFileSync(seen, "utf8").split("\n").filter((l) => l.includes("--state open")).length;
  const before = reads();
  await refresh.click();
  await expect.poll(reads, { timeout: UI_MS }).toBeGreaterThan(before);
  await expect(refresh).not.toHaveAttribute("data-refreshing", "true", { timeout: UI_MS });
  await expect(rows).toHaveCount(2);

  // Filter: Approved keeps #2 and counts one filter; a filter nothing passes says so and clears.
  const filter = screen.getByTestId("pull-requests-filter");
  await expect(screen.getByTestId("pull-requests-filter-count")).toHaveCount(0);
  await filter.click();
  await page.locator('[data-testid="pull-requests-filter-review"][data-value="approved"]').click();
  await page.keyboard.press("Escape");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute("data-number", "2");
  await expect(screen.getByTestId("pull-requests-filter-count")).toHaveText("1");
  // What the list asks of the owner still counts every open pull request.
  await expect(screen.getByTestId("pull-requests-open")).toHaveText("Open · 2");
  await filter.click();
  await page.locator('[data-testid="pull-requests-filter-checks"][data-value="pending"]').click();
  await page.keyboard.press("Escape");
  await expect(screen.getByTestId("pull-requests-filtered-empty")).toBeVisible();
  await expect(screen.getByTestId("pull-requests-filter-count")).toHaveText("2");
  await screen.getByTestId("pull-requests-filtered-empty").getByRole("button", { name: "Clear filter" }).click();
  await expect(rows).toHaveCount(2);
  await expect(screen.getByTestId("pull-requests-filter-count")).toHaveCount(0);

  // Sort: Newest is by when it was opened (#1 is newer, though #2 was updated last); Oldest reverses it.
  const sort = screen.getByTestId("pull-requests-sort");
  await expect(sort).toContainText("Recently updated");
  await sort.click();
  await page.locator('[data-testid="pull-requests-sort-item"][data-value="newest"]').click();
  await expect(sort).toContainText("Newest");
  await expect(rows.first()).toHaveAttribute("data-number", "1");
  await sort.click();
  await page.locator('[data-testid="pull-requests-sort-item"][data-value="oldest"]').click();
  await expect(rows.first()).toHaveAttribute("data-number", "2");
  await filter.click();
  // Opened by: You (neither branch is a card's) keeps both.
  await page.locator('[data-testid="pull-requests-filter-opener"][data-value="you"]').click();
  await page.keyboard.press("Escape");
  await expect(rows).toHaveCount(2);
  await expect(screen.getByTestId("pull-requests-filter-count")).toHaveText("1");
  await screenshot(page, "pull-requests-screen", "filter-sort");
  // Kept per project: stored under "All projects"; the default is not stored.
  const storedView = () => page.evaluate(() => JSON.parse(window.localStorage.getItem("aftermath.pullRequests.view") ?? "{}") as Record<string, unknown>);
  expect(await storedView()).toEqual({ all: { sort: "oldest", filter: { review: [], checks: [], opener: "you" } } });
  // The project's own scope starts from the default and keeps its own choice.
  const projectPicker = screen.getByTestId("pull-requests-project");
  await projectPicker.click();
  const projectItem = page.getByTestId("pull-requests-project-item").first();
  const projectId = await projectItem.getAttribute("data-project-id");
  expect(projectId).toBeTruthy();
  await projectItem.click();
  await expect(sort).toContainText("Recently updated");
  await expect(screen.getByTestId("pull-requests-filter-count")).toHaveCount(0);
  await expect(rows).toHaveCount(2, { timeout: UI_MS });
  await expect(rows.first()).toHaveAttribute("data-number", "2");
  await sort.click();
  await page.locator('[data-testid="pull-requests-sort-item"][data-value="newest"]').click();
  await expect(rows.first()).toHaveAttribute("data-number", "1");
  expect(await storedView()).toEqual({
    all: { sort: "oldest", filter: { review: [], checks: [], opener: "you" } },
    [projectId ?? ""]: { sort: "newest", filter: { review: [], checks: [], opener: "anyone" } },
  });
  // Back on All projects, its own choice is read back.
  await projectPicker.click();
  await page.getByRole("menuitemradio", { name: "All projects" }).click();
  await expect(sort).toContainText("Oldest");
  await expect(screen.getByTestId("pull-requests-filter-count")).toHaveText("1");
  await expect(rows.first()).toHaveAttribute("data-number", "2");
  // Put both back to the default: nothing stays stored.
  await projectPicker.click();
  await page.locator(`[data-testid="pull-requests-project-item"][data-project-id="${projectId}"]`).click();
  await expect(sort).toContainText("Newest");
  await sort.click();
  await page.locator('[data-testid="pull-requests-sort-item"][data-value="updated"]').click();
  await expect(sort).toContainText("Recently updated");
  await projectPicker.click();
  await page.getByRole("menuitemradio", { name: "All projects" }).click();
  await expect(sort).toContainText("Oldest");
  await sort.click();
  await page.locator('[data-testid="pull-requests-sort-item"][data-value="updated"]').click();
  await filter.click();
  await page.locator('[data-testid="pull-requests-filter-opener"][data-value="anyone"]').click();
  await page.keyboard.press("Escape");
  await expect(page.evaluate(() => window.localStorage.getItem("aftermath.pullRequests.view"))).resolves.toBe("{}");

  await screen.getByTestId("pull-requests-merged").click();
  await expect(screen.getByTestId("pull-requests-empty")).toBeVisible({ timeout: UI_MS });
  await expect(rows).toHaveCount(0);
  expect(readFileSync(seen, "utf8")).toContain("pr list --author @me --state merged");
  // `gh pr list --state closed` answers merged PRs too: Closed shows only the closed one.
  await screen.getByTestId("pull-requests-closed").click();
  await expect(rows).toHaveCount(1, { timeout: UI_MS });
  await expect(rows.first()).toHaveAttribute("data-number", "4");
  await expect(screen.locator('[data-testid="pull-requests-row"][data-number="3"]')).toHaveCount(0);
  expect(readFileSync(seen, "utf8")).toContain("pr list --author @me --state closed");
});
