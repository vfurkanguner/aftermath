import type { ScmBranchHeader, ScmIssueListItem, ScmPrListItem } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { CHANGE_LOOK, FILE_CHANGES } from "./git-status";
import { commitLabel, gitProjectOf, inPrScope, labelsOf, matchesCommit, newIssueUrl, worktreeLabel } from "./git-view";
import { cleanText } from "./scm-view";

/** UI v3 Git page: its words and cuts (pure). */

const header = (h: Partial<ScmBranchHeader>): ScmBranchHeader => ({
  oid: "abc1234",
  branch: "main",
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  upstreamGone: false,
  ...h,
});

test("Nothing to commit says where the branch stands", () => {
  expect(cleanText(header({}))).toBe("main is up to date with origin");
  expect(cleanText(header({ ahead: 2 }))).toBe("main: 2 to push");
  expect(cleanText(header({ ahead: 1, behind: 3 }))).toBe("main: 1 to push, 3 to pull");
  expect(cleanText(header({ upstream: null }))).toBe("main is not published");
  expect(cleanText(header({ upstreamGone: true }))).toBe("main is not published");
  expect(cleanText(header({ branch: null }))).toBe("The working tree matches HEAD");
});

test("the commit button names the files and the branch", () => {
  expect(commitLabel(0, "main")).toBe("Commit to main");
  expect(commitLabel(1, "main")).toBe("Commit 1 file to main");
  expect(commitLabel(6, "lane-drag-filter")).toBe("Commit 6 files to lane-drag-filter");
  expect(commitLabel(2, null)).toBe("Commit 2 files");
});

test("every change has its own icon on the badge, not a letter", () => {
  const icons = FILE_CHANGES.map((c) => CHANGE_LOOK[c].icon);
  expect(CHANGE_LOOK.added.icon).toBe("add");
  expect(CHANGE_LOOK.deleted.icon).toBe("minus");
  expect(CHANGE_LOOK.modified.icon).toBe("dot");
  expect(icons.filter((i) => i === "add")).toHaveLength(1);
});

test("the history filter matches subject, author or the sha's start", () => {
  const row = { subject: "Lane drags keep the goal filter", author: "Claude Code", sha: "a41f9c2deadbeef" };
  expect(matchesCommit(row, "")).toBe(true);
  expect(matchesCommit(row, "goal")).toBe(true);
  expect(matchesCommit(row, "claude")).toBe(true);
  expect(matchesCommit(row, "a41f")).toBe(true);
  expect(matchesCommit(row, "beef")).toBe(false);
});

const pr = (p: Partial<ScmPrListItem>): ScmPrListItem => ({
  projectId: "p",
  projectName: "p",
  number: 1,
  url: "https://github.com/o/r/pull/1",
  title: "t",
  head: "h",
  base: "main",
  prState: "OPEN",
  isDraft: false,
  reviewDecision: "REVIEW_REQUIRED",
  mergeable: "MERGEABLE",
  checks: "none",
  failing: 0,
  additions: 0,
  deletions: 0,
  updatedAt: "",
  byAgent: false,
  ...p,
});

test("pull request scopes: review requests are open ones waiting; agents are card branches", () => {
  expect(inPrScope(pr({}), "everyone")).toBe(true);
  expect(inPrScope(pr({}), "review")).toBe(true);
  expect(inPrScope(pr({ reviewDecision: "APPROVED" }), "review")).toBe(false);
  expect(inPrScope(pr({ prState: "MERGED" }), "review")).toBe(false);
  expect(inPrScope(pr({ byAgent: true }), "agents")).toBe(true);
  expect(inPrScope(pr({}), "agents")).toBe(false);
});

test("issues: GitHub's new-issue page and the labels on the list", () => {
  expect(newIssueUrl("https://github.com/o/r/issues/7")).toBe("https://github.com/o/r/issues/new");
  expect(newIssueUrl("https://example.com/x")).toBeNull();
  expect(newIssueUrl(undefined)).toBeNull();
  const issue = (labels: string[]) => ({ labels }) as unknown as ScmIssueListItem;
  expect(labelsOf([issue(["bug", "board"]), issue(["bug", "ios"])])).toEqual(["board", "bug", "ios"]);
});

test("a worktree under the main checkout is shown relative to it", () => {
  expect(worktreeLabel("/r/app", "/r/app")).toBe("/r/app");
  expect(worktreeLabel("/r/app/.claude/worktrees/x", "/r/app")).toBe(".claude/worktrees/x");
  expect(worktreeLabel("/elsewhere/x", "/r/app")).toBe("/elsewhere/x");
  expect(worktreeLabel("/r/application", "/r/app")).toBe("/r/application");
});

test("the footer's Git keeps the picked project while it exists", () => {
  expect(gitProjectOf(["a", "b"], "b")).toBe("b");
  expect(gitProjectOf(["a", "b"], "gone")).toBe("a");
  expect(gitProjectOf(["a"], null)).toBe("a");
  expect(gitProjectOf([], "a")).toBeNull();
});
