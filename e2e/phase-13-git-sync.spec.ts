// C2 minimal git, Task 2: the server keeps a clean project checkout on its upstream branch
// fast-forwarded, by itself (a loop, app focus, and before the dispatcher starts a card).
//
// How this can fail (written before the code):
// - a checkout behind its upstream is never moved, or is moved by something other than a
//   fast-forward (a merge commit, a reset);
// - a checkout with local changes is moved anyway, or its edits are lost;
// - a checkout on a branch without an upstream (a feature branch) is touched;
// - a card the dispatcher starts branches from the old HEAD although the remote is ahead;
// - the owner's reflog loses the move.
// - (Task 3) "Undo last sync" does not restore the old HEAD, runs with local changes or after the
//   owner committed on top (losing work), or the loop fast-forwards the undone commit right back.
// - (Task 4, moved to Source Control by UI 2) the panel does not show the checkout's state (`↓n`,
//   why it did not move), Fetch does not fetch-and-sync, Undo last sync does not restore the old
//   HEAD (or its confirmation hides that started cards keep their base), or a card started before
//   the sync does not say its base is behind.
// - (2026-12-07) a card that comes back to a run column after main moved on is still run on its
//   old base (its branch lacks main), the merge is made as the owner, or the stale-base badge stays.
//
// Each test runs the app on a fresh scratch home and data dir, the window hidden; the project is a
// clone of a local bare repo (allowed only by the e2e switch `AFTERMATH_TEST_GIT_FILE_REMOTE`),
// and a second clone (`seed`) pushes new commits to it. Evidence holds shas and states, no paths.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { git, rpcCard, rpcMove } from "./helpers/board";
import { openScmFromSidebar, pickScmMenu, projectGitLine, scmMenuText, showBoardTab, showProjectInSidebar } from "./helpers/scm";
import { rawRpc, rpcSession } from "./helpers/observe";
import { disposeP13, newP13Tracker, p13, START_UNDO_MS, setupP13, sleep, waitColumn } from "./helpers/phase13";
import { pipelineDetail } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
/** The loop's test interval: a sync lands well within `SYNC_MS`. */
const LOOP_MS = 1_000;
const SYNC_MS = 20_000;
const DISPATCH_MS = 30_000;
/** Several loop passes: long enough that a wrong move would have happened. */
const PASSES_MS = LOOP_MS * 4;

/** A fast loop; the focus/dispatcher gap off. */
const LOOP_ENV = {
  AFTERMATH_TEST_GIT_FILE_REMOTE: "on",
  AFTERMATH_TEST_GIT_SYNC_INTERVAL_MS: String(LOOP_MS),
  AFTERMATH_TEST_GIT_SYNC_GAP_MS: "1",
};
/** No loop pass after boot (an hour away): only the dispatcher's pre-start sync (or a focus) moves it. */
const DISPATCH_ENV = {
  AFTERMATH_TEST_GIT_FILE_REMOTE: "on",
  AFTERMATH_TEST_GIT_SYNC_INTERVAL_MS: String(60 * 60_000),
  AFTERMATH_TEST_GIT_SYNC_GAP_MS: "1",
};

type Remote = { bare: string; seed: string };
let remote: Remote | null = null;

/**
 * A bare `main` with one commit, a `seed` clone that pushes to it, and the project: a clone on
 * `main` tracking `origin/main`. All three sit in one temp dir (the project's parent, removed after).
 */
function makeClonedRepo(): string {
  const parent = mkdtempSync(join(tmpdir(), "aftermath-repo-"));
  const bare = join(parent, "remote.git");
  const seed = join(parent, "seed");
  git(parent, "init", "-q", "--bare", "-b", "main", bare);
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  mkdirSync(join(seed, "src"));
  writeFileSync(join(seed, "src/app.ts"), "export const a = 1;\n");
  writeFileSync(join(seed, ".gitignore"), "node_modules/\n");
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "remote", "add", "origin", bare);
  git(seed, "push", "-q", "-u", "origin", "main");
  const repo = mkdtempSync(join(parent, "proj-"));
  git(parent, "clone", "-q", bare, repo);
  remote = { bare, seed };
  return repo;
}

/** One new commit on the remote's `main` (from `seed`); its sha. */
function pushCommit(name: string): string {
  if (remote === null) throw new Error("no remote");
  writeFileSync(join(remote.seed, name), `${name}\n`);
  git(remote.seed, "add", name);
  git(remote.seed, "commit", "-q", "-m", name);
  git(remote.seed, "push", "-q", "origin", "main");
  return git(remote.seed, "rev-parse", "HEAD");
}

type GitStatus = { state: string; branch?: string; behind?: number; ahead?: number; dirty?: number; upstream?: string | null };

async function gitStatus(page: Parameters<typeof rawRpc>[0], projectId: string): Promise<GitStatus> {
  const exit = await rawRpc(page, "GetProjectGitStatus", { projectId });
  if (!exit.ok) throw new Error(`GetProjectGitStatus failed: ${exit.tag}`);
  return exit.value as GitStatus;
}

async function setAutoPull(page: Parameters<typeof rawRpc>[0], projectId: string, autoPull: boolean): Promise<void> {
  const exit = await rawRpc(page, "SetBoardAutoPull", { projectId, autoPull });
  if (!exit.ok) throw new Error(`SetBoardAutoPull failed: ${exit.tag}`);
}

/** `UndoLastGitMove`: "undone", or the `GitUndoRefused` reason (any other failure throws). */
async function undoLastSync(page: Parameters<typeof rawRpc>[0], projectId: string): Promise<string> {
  const session = await rpcSession(page);
  try {
    const exit = await session.call("UndoLastGitMove", { projectId });
    if (exit.ok) return "undone";
    if (exit.tag !== "GitUndoRefused") throw new Error(`UndoLastGitMove failed: ${exit.tag}`);
    return String(exit.error?.reason);
  } finally {
    session.close();
  }
}

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  remote = null;
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("git-sync-fast-forwards-a-clean-checkout", async () => {
  test.setTimeout(SYNC_MS * 4);
  const e = await setupP13(tr, LOOP_ENV, makeClonedRepo);
  const before = git(e.repo, "rev-parse", "HEAD");
  await expect.poll(async () => (await gitStatus(e.page, e.projectId)).state, { timeout: SYNC_MS, ...POLL }).toBe("branch");

  // The remote moves on: the loop fetches it and fast-forwards the clean checkout to it.
  const next = pushCommit("remote-1.txt");
  await expect.poll(() => git(e.repo, "rev-parse", "HEAD"), { timeout: SYNC_MS, ...POLL }).toBe(next);
  // A fast-forward: the old HEAD is its parent (no merge commit), the tree is clean, still on main.
  expect(git(e.repo, "rev-parse", "HEAD^")).toBe(before);
  expect(git(e.repo, "status", "--porcelain")).toBe("");
  expect(git(e.repo, "symbolic-ref", "--short", "HEAD")).toBe("main");
  expect(readFileSync(join(e.repo, "remote-1.txt"), "utf8")).toBe("remote-1.txt\n");
  // The owner's reflog keeps the move.
  expect(git(e.repo, "reflog", "-1", "--format=%H")).toBe(next);
  await expect
    .poll(async () => await gitStatus(e.page, e.projectId), { timeout: SYNC_MS, ...POLL })
    .toMatchObject({ state: "branch", branch: "main", upstream: "origin/main", ahead: 0, behind: 0, dirty: 0 });

  // And again: it keeps following.
  const third = pushCommit("remote-2.txt");
  await expect.poll(() => git(e.repo, "rev-parse", "HEAD"), { timeout: SYNC_MS, ...POLL }).toBe(third);

  await screenshot(e.page, "git-sync-fast-forwards-a-clean-checkout", "board");
  evidence("git-sync-fast-forwards-a-clean-checkout", { before, next, third, reflogTop: git(e.repo, "reflog", "-1", "--format=%H") });
});

test("git-sync-never-touches-local-changes-or-a-feature-branch", async () => {
  test.setTimeout(SYNC_MS * 6);
  const e = await setupP13(tr, LOOP_ENV, makeClonedRepo);
  const before = git(e.repo, "rev-parse", "HEAD");

  // A local edit: the remote moves on, the loop fetches (status says 1 behind, 1 changed), HEAD stays.
  writeFileSync(join(e.repo, "src/app.ts"), "export const a = 2; // owner's edit\n");
  const next = pushCommit("remote-1.txt");
  await expect
    .poll(async () => await gitStatus(e.page, e.projectId), { timeout: SYNC_MS, ...POLL })
    .toMatchObject({ state: "branch", behind: 1, ahead: 0, dirty: 1 });
  await sleep(PASSES_MS);
  expect(git(e.repo, "rev-parse", "HEAD")).toBe(before);
  expect(readFileSync(join(e.repo, "src/app.ts"), "utf8")).toBe("export const a = 2; // owner's edit\n");

  // The owner drops the edit: the next pass fast-forwards.
  git(e.repo, "checkout", "--", "src/app.ts");
  await expect.poll(() => git(e.repo, "rev-parse", "HEAD"), { timeout: SYNC_MS, ...POLL }).toBe(next);

  // A feature branch with no upstream and a local edit: the remote moves on, nothing here moves.
  git(e.repo, "checkout", "-q", "-b", "feature");
  writeFileSync(join(e.repo, "wip.txt"), "wip\n");
  const featureHead = git(e.repo, "rev-parse", "HEAD");
  const later = pushCommit("remote-2.txt");
  await expect
    .poll(async () => await gitStatus(e.page, e.projectId), { timeout: SYNC_MS, ...POLL })
    .toMatchObject({ state: "branch", branch: "feature", upstream: null, dirty: 1 });
  await sleep(PASSES_MS);
  expect(git(e.repo, "symbolic-ref", "--short", "HEAD")).toBe("feature");
  expect(git(e.repo, "rev-parse", "HEAD")).toBe(featureHead);
  expect(git(e.repo, "rev-parse", "main")).toBe(next);
  expect(readFileSync(join(e.repo, "wip.txt"), "utf8")).toBe("wip\n");

  await screenshot(e.page, "git-sync-never-touches-local-changes-or-a-feature-branch", "board");
  evidence("git-sync-never-touches-local-changes-or-a-feature-branch", { before, next, later, featureHead });
});

test("git-sync-before-a-dispatcher-start-the-card-branches-from-the-new-head", async () => {
  test.setTimeout(DISPATCH_MS * 4);
  const e = await setupP13(tr, DISPATCH_ENV, makeClonedRepo);
  const before = git(e.repo, "rev-parse", "HEAD");

  // The remote moves on; no loop pass is due. A Todo card, then auto-pull on: the dispatcher syncs
  // the checkout first, so the card's worktree branches from the remote's commit.
  const next = pushCommit("remote-1.txt");
  const a = await rpcCard(e.page, e.projectId, "hang A");
  await setAutoPull(e.page, e.projectId, true);
  await expect
    .poll(async () => (await pipelineDetail(e, a.id)).worktree, { timeout: DISPATCH_MS, ...POLL })
    .not.toBeNull();
  const worktree = (await pipelineDetail(e, a.id)).worktree!;
  expect(git(e.repo, "rev-parse", "HEAD")).toBe(next);
  expect(git(e.repo, "rev-parse", worktree.branch)).toBe(next);
  expect(readFileSync(join(worktree.path, "remote-1.txt"), "utf8")).toBe("remote-1.txt\n");

  await screenshot(e.page, "git-sync-before-a-dispatcher-start-the-card-branches-from-the-new-head", "board");
  evidence("git-sync-before-a-dispatcher-start-the-card-branches-from-the-new-head", {
    card: a.id,
    before,
    next,
    cardBase: git(e.repo, "rev-parse", worktree.branch),
  });
});

test("git-sync-undo-last-sync-restores-the-old-head-and-never-loses-work", async () => {
  test.setTimeout(SYNC_MS * 6);
  const e = await setupP13(tr, LOOP_ENV, makeClonedRepo);
  const before = git(e.repo, "rev-parse", "HEAD");
  await expect.poll(async () => (await gitStatus(e.page, e.projectId)).state, { timeout: SYNC_MS, ...POLL }).toBe("branch");

  // No sync yet: nothing to undo.
  expect(await undoLastSync(e.page, e.projectId)).toBe("nothing to undo");

  // The loop fast-forwards to the remote's commit.
  const next = pushCommit("remote-1.txt");
  await expect.poll(() => git(e.repo, "rev-parse", "HEAD"), { timeout: SYNC_MS, ...POLL }).toBe(next);

  // An untracked file: undo is refused, HEAD and the file stay.
  writeFileSync(join(e.repo, "notes.txt"), "owner's notes\n");
  expect(await undoLastSync(e.page, e.projectId)).toBe("1 changed — local changes");
  expect(git(e.repo, "rev-parse", "HEAD")).toBe(next);
  expect(readFileSync(join(e.repo, "notes.txt"), "utf8")).toBe("owner's notes\n");
  rmSync(join(e.repo, "notes.txt"));

  // Clean: undo restores the old HEAD (reflog kept), still on main, tree clean.
  expect(await undoLastSync(e.page, e.projectId)).toBe("undone");
  expect(git(e.repo, "rev-parse", "HEAD")).toBe(before);
  expect(git(e.repo, "symbolic-ref", "--short", "HEAD")).toBe("main");
  expect(git(e.repo, "status", "--porcelain")).toBe("");
  expect(git(e.repo, "reflog", "-1", "--format=%H")).toBe(before);
  await expect
    .poll(async () => await gitStatus(e.page, e.projectId), { timeout: SYNC_MS, ...POLL })
    .toMatchObject({ state: "branch", branch: "main", ahead: 0, behind: 1, dirty: 0 });

  // The loop leaves the undone commit alone; an undo is not undone again.
  await sleep(PASSES_MS);
  expect(git(e.repo, "rev-parse", "HEAD")).toBe(before);
  expect(await undoLastSync(e.page, e.projectId)).toBe("nothing to undo");

  // The remote moves on: the loop syncs again.
  const third = pushCommit("remote-2.txt");
  await expect.poll(() => git(e.repo, "rev-parse", "HEAD"), { timeout: SYNC_MS, ...POLL }).toBe(third);

  // The owner commits on top: undo is refused and the commit stays.
  writeFileSync(join(e.repo, "owner.txt"), "owner\n");
  git(e.repo, "add", "owner.txt");
  git(e.repo, "-c", "user.name=o", "-c", "user.email=o@o", "commit", "-q", "-m", "owner");
  const owner = git(e.repo, "rev-parse", "HEAD");
  expect(await undoLastSync(e.page, e.projectId)).toBe("main moved on since the sync");
  expect(git(e.repo, "rev-parse", "HEAD")).toBe(owner);
  expect(git(e.repo, "rev-parse", "HEAD^")).toBe(third);

  await screenshot(e.page, "git-sync-undo-last-sync-restores-the-old-head-and-never-loses-work", "board");
  evidence("git-sync-undo-last-sync-restores-the-old-head-and-never-loses-work", { before, next, third, owner });
});

// UI 2 (2026-12-08): the git line left the board header; Fetch now and Undo last sync live in the
// Source Control panel (opened from the sidebar), the stale-base badge stays on the board's card.
test("git-sync-source-control-fetch-now-undo-and-stale-base", async () => {
  test.setTimeout(DISPATCH_MS * 6);
  // No loop pass after the first: only Fetch now (and the dispatcher's pre-start sync) moves it.
  const e = await setupP13(tr, DISPATCH_ENV, makeClonedRepo);
  const page: Page = e.page;
  const before = git(e.repo, "rev-parse", "HEAD");
  // The board header has no git line any more; the sidebar's says the branch.
  await expect(page.getByTestId("board-git")).toHaveCount(0);
  await showProjectInSidebar(page, e.projectId);
  await expect(projectGitLine(page, e.projectId).getByTestId("project-git-branch")).toHaveText("main", { timeout: SYNC_MS });

  // A card started now branches from `before`.
  const a = await rpcCard(page, e.projectId, "hang A");
  await setAutoPull(page, e.projectId, true);
  await expect.poll(async () => (await pipelineDetail(e, a.id)).worktree, { timeout: DISPATCH_MS, ...POLL }).not.toBeNull();
  await setAutoPull(page, e.projectId, false);
  const cardEl = page.locator(`[data-testid="board-card-handle"][data-card-id="${a.id}"]`);
  await expect(cardEl.getByTestId("card-stale-base")).toHaveCount(0);

  // Source Control from the sidebar: in sync, nothing to undo.
  const panel = await openScmFromSidebar(page, e.projectId, SYNC_MS);
  const header = panel.getByTestId("scm-header");
  const note = panel.getByTestId("scm-sync-note");
  await expect(header).toHaveText("main → origin/main", { timeout: SYNC_MS });
  expect(await scmMenuText(page, "scm-sync-undo")).toBeNull();

  // The remote moves on; Fetch fetches and fast-forwards; the panel says in sync, fetched just now.
  const next = pushCommit("remote-1.txt");
  await panel.getByTestId("scm-fetch").click();
  await expect.poll(() => git(e.repo, "rev-parse", "HEAD"), { timeout: SYNC_MS, ...POLL }).toBe(next);
  await expect(panel.getByTestId("scm-sync-line")).toHaveText("Fetched just now", { timeout: SYNC_MS });
  await expect(header).toHaveText("main → origin/main", { timeout: SYNC_MS });
  await expect(note).toHaveCount(0);
  await screenshot(page, "git-sync-source-control-fetch-now-undo-and-stale-base", "synced");
  // On the board, the card's base is behind.
  await showBoardTab(page, e.projectId);
  await expect(cardEl.getByTestId("card-stale-base")).toHaveText("Base is 1 commit behind main", { timeout: SYNC_MS });

  // Undo last sync from the panel: the confirmation says started cards keep their base; HEAD goes back.
  await openScmFromSidebar(page, e.projectId, SYNC_MS);
  await pickScmMenu(page, "scm-sync-undo");
  await expect(page.getByTestId("scm-sync-undo-confirm-text")).toContainText("Cards started since keep their base.");
  await page.getByTestId("scm-sync-undo-confirm-confirm").click();
  await expect.poll(() => git(e.repo, "rev-parse", "HEAD"), { timeout: SYNC_MS, ...POLL }).toBe(before);
  expect(git(e.repo, "status", "--porcelain")).toBe("");
  await expect(header).toHaveText("main → origin/main ↓1", { timeout: SYNC_MS });
  await expect(panel.getByTestId("scm-behind")).toHaveText("1");
  await expect(note).toHaveText("last sync was undone", { timeout: SYNC_MS });
  expect(await scmMenuText(page, "scm-sync-undo")).toBeNull();
  // The sidebar's line says it too.
  await showProjectInSidebar(page, e.projectId);
  await expect(projectGitLine(page, e.projectId).getByTestId("project-git-behind")).toHaveText("1", { timeout: SYNC_MS });
  await showBoardTab(page, e.projectId);
  await expect(cardEl.getByTestId("card-stale-base")).toHaveCount(0, { timeout: SYNC_MS });
  // The card keeps its own base.
  const worktree = (await pipelineDetail(e, a.id)).worktree!;
  expect(git(e.repo, "rev-parse", worktree.branch)).toBe(before);

  // A local change, the remote one more ahead: Fetch fetches but does not move; the header offers Pull.
  writeFileSync(join(e.repo, "src/app.ts"), "export const a = 2; // owner's edit\n");
  const third = pushCommit("remote-2.txt");
  await openScmFromSidebar(page, e.projectId, SYNC_MS);
  // Behind, the header's button pulls; the list's "…" still fetches.
  await expect(panel.getByTestId("scm-pull")).toBeVisible({ timeout: SYNC_MS });
  await pickScmMenu(page, "scm-menu-fetch");
  await expect(panel.getByTestId("scm-behind")).toHaveText("2", { timeout: SYNC_MS });
  // The header says it; no second line repeats it.
  await expect(note).toHaveCount(0);
  await expect(header).toHaveText("main → origin/main ↓2", { timeout: SYNC_MS });
  await expect(panel.locator('[data-testid="scm-row"][data-group~="changes"][data-path="src/app.ts"]')).toBeVisible({ timeout: SYNC_MS });
  await showProjectInSidebar(page, e.projectId);
  await expect(projectGitLine(page, e.projectId)).toHaveAttribute("data-dirty", "true", { timeout: SYNC_MS });
  expect(git(e.repo, "rev-parse", "HEAD")).toBe(before);
  expect(readFileSync(join(e.repo, "src/app.ts"), "utf8")).toBe("export const a = 2; // owner's edit\n");

  await screenshot(page, "git-sync-source-control-fetch-now-undo-and-stale-base", "panel");
  evidence("git-sync-source-control-fetch-now-undo-and-stale-base", { card: a.id, before, next, third });
});

// 2026-12-07: a card whose branch exists takes main before its next run (here: a move into Test).
// The merge is Aftermath's own commit on the card's branch, its base moves to main (the stale-base
// badge goes) and the move is offered as "Undo last sync". The project has no e2e setup, so the test
// run itself then stops; the update happens before that.
test("git-sync-a-card-moved-to-test-takes-main-first-and-its-stale-base-goes", async () => {
  test.setTimeout(DISPATCH_MS * 6);
  const e = await setupP13(tr, DISPATCH_ENV, makeClonedRepo);
  const page: Page = e.page;
  await showProjectInSidebar(page, e.projectId);
  await expect(projectGitLine(page, e.projectId).getByTestId("project-git-branch")).toHaveText("main", { timeout: SYNC_MS });

  // One run of the card: it gets its worktree and ends in Review (the pipeline is off).
  const a = await rpcCard(page, e.projectId, "echo A");
  await rpcMove(page, a.id, "in_progress", 0);
  await waitColumn(page, "echo A", "review", START_UNDO_MS + DISPATCH_MS);
  const worktree = (await pipelineDetail(e, a.id)).worktree!;
  // The card's own commit on its branch.
  writeFileSync(join(worktree.path, "card.txt"), "card\n");
  git(worktree.path, "add", "card.txt");
  git(worktree.path, "-c", "user.name=o", "-c", "user.email=o@o", "commit", "-q", "-m", "card work");
  const cardHead = git(worktree.path, "rev-parse", "HEAD");

  // Main moves on (a hotfix): the checkout follows, the card's base is now behind.
  const next = pushCommit("hotfix.txt");
  const panel = await openScmFromSidebar(page, e.projectId, SYNC_MS);
  await panel.getByTestId("scm-fetch").click();
  await expect.poll(() => git(e.repo, "rev-parse", "HEAD"), { timeout: SYNC_MS, ...POLL }).toBe(next);
  await showBoardTab(page, e.projectId);
  const cardEl = page.locator(`[data-testid="board-card-handle"][data-card-id="${a.id}"]`);
  await expect(cardEl.getByTestId("card-stale-base")).toHaveText("Base is 1 commit behind main", { timeout: SYNC_MS });
  await screenshot(page, "git-sync-a-card-moved-to-test-takes-main-first-and-its-stale-base-goes", "behind");

  // Into Test: before the run, main is merged into the card's branch.
  await rpcMove(page, a.id, "test", 0, true);
  const mainParent = () => {
    try {
      return git(e.repo, "rev-parse", `${worktree.branch}^2`);
    } catch {
      return "";
    }
  };
  await expect.poll(mainParent, { timeout: START_UNDO_MS + DISPATCH_MS, ...POLL }).toBe(next);
  expect(git(e.repo, "rev-parse", `${worktree.branch}^1`)).toBe(cardHead);
  expect(git(e.repo, "log", "-1", "--format=%an|%s", worktree.branch)).toBe(`Aftermath|Merge main into ${worktree.branch}`);
  expect(readFileSync(join(worktree.path, "hotfix.txt"), "utf8")).toBe("hotfix.txt\n");
  expect(readFileSync(join(worktree.path, "card.txt"), "utf8")).toBe("card\n");
  // Main itself never moved.
  expect(git(e.repo, "rev-parse", "HEAD")).toBe(next);
  // The card's base is main now: the badge goes; the merge is offered as "Undo last sync".
  await expect.poll(async () => (await pipelineDetail(e, a.id)).worktree?.baseSha, { timeout: SYNC_MS, ...POLL }).toBe(next);
  await expect(cardEl.getByTestId("card-stale-base")).toHaveCount(0, { timeout: SYNC_MS });
  await openScmFromSidebar(page, e.projectId, SYNC_MS);
  await expect.poll(() => scmMenuText(page, "scm-sync-undo"), { timeout: SYNC_MS }).toBe("Undo last sync");

  await screenshot(page, "git-sync-a-card-moved-to-test-takes-main-first-and-its-stale-base-goes", "board");
  evidence("git-sync-a-card-moved-to-test-takes-main-first-and-its-stale-base-goes", {
    card: a.id,
    cardHead,
    next,
    merged: git(e.repo, "rev-parse", worktree.branch),
  });
});

// G2 follow-up: a ref lock the owner's own git holds made `git merge --ff-only` check the new tree
// out and stage it, then fail on the ref: new files on the old HEAD, a "dirty" checkout nobody
// made. Now the sync reads the lock as busy before git runs, and retries once it is gone.
test("git-sync-a-ref-lock-the-owner-holds-is-busy-never-a-half-moved-tree", async () => {
  test.setTimeout(SYNC_MS * 5);
  const e = await setupP13(tr, LOOP_ENV, makeClonedRepo);
  const before = git(e.repo, "rev-parse", "HEAD");
  await expect.poll(async () => (await gitStatus(e.page, e.projectId)).state, { timeout: SYNC_MS, ...POLL }).toBe("branch");

  // The owner's git holds `main`'s ref lock; the remote moves on. The loop fetches (1 behind) but
  // never moves: HEAD, index and tree all stay as they were.
  const lock = join(e.repo, ".git", "refs", "heads", "main.lock");
  writeFileSync(lock, "");
  const next = pushCommit("remote-1.txt");
  await expect
    .poll(async () => await gitStatus(e.page, e.projectId), { timeout: SYNC_MS, ...POLL })
    .toMatchObject({ state: "branch", branch: "main", behind: 1, ahead: 0, dirty: 0 });
  await sleep(PASSES_MS);
  expect(git(e.repo, "rev-parse", "HEAD")).toBe(before);
  expect(git(e.repo, "status", "--porcelain")).toBe("");
  expect(git(e.repo, "diff", "--cached", "--name-only")).toBe("");
  expect((await gitStatus(e.page, e.projectId)).dirty).toBe(0);
  // Nothing moved, so there is nothing to undo.
  expect(await undoLastSync(e.page, e.projectId)).toBe("nothing to undo");

  // The lock goes away: the next pass fast-forwards, clean.
  rmSync(lock);
  await expect.poll(() => git(e.repo, "rev-parse", "HEAD"), { timeout: SYNC_MS, ...POLL }).toBe(next);
  expect(git(e.repo, "rev-parse", "HEAD^")).toBe(before);
  expect(git(e.repo, "status", "--porcelain")).toBe("");
  await expect
    .poll(async () => await gitStatus(e.page, e.projectId), { timeout: SYNC_MS, ...POLL })
    .toMatchObject({ state: "branch", branch: "main", ahead: 0, behind: 0, dirty: 0 });

  await screenshot(e.page, "git-sync-a-ref-lock-the-owner-holds-is-busy-never-a-half-moved-tree", "board");
  evidence("git-sync-a-ref-lock-the-owner-holds-is-busy-never-a-half-moved-tree", { before, next });
});

// Follow-up f8a39c4a1: a sync fast-forwards only to an upstream its own fetch brought in. A card
// turn can write `refs/remotes/origin/main` (the common git dir is writable to it); when the fetch
// then fails (the remote unreachable), the old sync fast-forwarded main onto the card's commit and
// logged it as a trusted "sync" move. Now nothing moves until a fetch succeeds.
test("git-sync-a-failed-fetch-never-fast-forwards-to-a-planted-tracking-ref", async () => {
  test.setTimeout(SYNC_MS * 5);
  const e = await setupP13(tr, LOOP_ENV, makeClonedRepo);
  const before = git(e.repo, "rev-parse", "HEAD");
  await expect.poll(async () => (await gitStatus(e.page, e.projectId)).state, { timeout: SYNC_MS, ...POLL }).toBe("branch");
  if (remote === null) throw new Error("no remote");
  const bare = remote.bare;

  // The remote becomes unreachable, and a commit only this checkout has is planted as origin/main.
  git(e.repo, "remote", "set-url", "origin", join(bare, "..", "gone.git"));
  const planted = git(e.repo, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "card: planted");
  git(e.repo, "update-ref", "refs/remotes/origin/main", planted);
  await expect
    .poll(async () => await gitStatus(e.page, e.projectId), { timeout: SYNC_MS, ...POLL })
    .toMatchObject({ state: "branch", branch: "main", behind: 1, ahead: 0, dirty: 0 });
  await sleep(PASSES_MS);
  // Several passes with a failing fetch: main never moved, and nothing was logged as a sync.
  expect(git(e.repo, "rev-parse", "HEAD")).toBe(before);
  expect(git(e.repo, "status", "--porcelain")).toBe("");
  expect(await undoLastSync(e.page, e.projectId)).toBe("nothing to undo");
  await screenshot(e.page, "git-sync-a-failed-fetch-never-fast-forwards-to-a-planted-tracking-ref", "held");

  // The remote is back: the fetch puts origin/main back where the remote has it, and a real new
  // commit there is fast-forwarded to, never the planted one.
  git(e.repo, "remote", "set-url", "origin", bare);
  const next = pushCommit("remote-1.txt");
  await expect.poll(() => git(e.repo, "rev-parse", "HEAD"), { timeout: SYNC_MS, ...POLL }).toBe(next);
  expect(git(e.repo, "rev-parse", "HEAD^")).toBe(before);
  expect(git(e.repo, "rev-parse", "refs/remotes/origin/main")).toBe(next);

  evidence("git-sync-a-failed-fetch-never-fast-forwards-to-a-planted-tracking-ref", { before, planted, next });
});
