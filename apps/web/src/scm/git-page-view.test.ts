import type { ScmBranchDetail, ScmBranchHeader, ScmIssueListItem, ScmPrListItem } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { CHANGE_LOOK, FILE_CHANGES } from "./git-status";
import {
  aheadBehindText,
  branchOrder,
  branchTrack,
  commitLabel,
  diskSize,
  gitProjectOf,
  idleDays,
  idleWorktrees,
  isBaseBranch,
  joinMessage,
  messageParts,
  inPrScope,
  labelsOf,
  matchesCommit,
  newIssueUrl,
  prHeadOf,
  prsByBranch,
  pruneConfirmText,
  worktreeLabel,
} from "./git-view";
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

test("the commit box splits a message into its summary and description, and joins them back", () => {
  expect(messageParts("Fix lanes")).toEqual({ summary: "Fix lanes", body: "" });
  expect(messageParts("Fix lanes\n\nKeep the filter.\nCo-authored-by: A <a@b>")).toEqual({ summary: "Fix lanes", body: "Keep the filter.\nCo-authored-by: A <a@b>" });
  expect(joinMessage("Fix lanes", "")).toBe("Fix lanes");
  expect(joinMessage("Fix lanes", "Keep the filter.")).toBe("Fix lanes\n\nKeep the filter.");
  const m = "Fix lanes\n\nKeep the filter.";
  const p = messageParts(m);
  expect(joinMessage(p.summary, p.body)).toBe(m);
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
  expect(worktreeLabel("/Users/ana/Development/app", "/Users/ana/Development/app")).toBe("~/Development/app");
  expect(worktreeLabel("/home/ana/wt", "/r/app")).toBe("~/wt");
  expect(worktreeLabel("/r/application", "/r/app")).toBe("/r/application");
});

test("the footer's Git keeps the picked project while it exists", () => {
  expect(gitProjectOf(["a", "b"], "b")).toBe("b");
  expect(gitProjectOf(["a", "b"], "gone")).toBe("a");
  expect(gitProjectOf(["a"], null)).toBe("a");
  expect(gitProjectOf([], "a")).toBeNull();
});

test("P8b: disk sizes, ahead/behind, idle days", () => {
  expect(diskSize(512)).toBe("512 B");
  expect(diskSize(640 * 1024 * 1024)).toBe("640 MB");
  expect(diskSize(2.1 * 1024 ** 3)).toBe("2.1 GB");
  expect(diskSize(12.4 * 1024 ** 3)).toBe("12 GB");
  expect(aheadBehindText(3, 0)).toBe("3↑ 0↓");
  expect(aheadBehindText(null, 2)).toBeNull();
  expect(idleDays(0, 2.5 * 86_400_000)).toBe(2);
  expect(idleDays(10, 0)).toBe(0);
});

test("P8b Branches: the base first, then the current one; one ahead/behind, the upstream's before the base's", () => {
  const b = (name: string, over: Partial<ScmBranchDetail> = {}): ScmBranchDetail => ({
    name,
    remote: false,
    current: false,
    upstream: null,
    upstreamGone: false,
    ahead: null,
    behind: null,
    aheadBase: null,
    behindBase: null,
    author: "",
    subject: "",
    committedAt: 0,
    card: false,
    ...over,
  });
  const list = [b("old", { committedAt: 1 }), b("new", { committedAt: 3 }), b("cur", { current: true }), b("main"), b("origin/main", { remote: true })];
  expect(branchOrder(list, "origin/main").map((x) => x.name)).toEqual(["main", "origin/main", "cur", "new", "old"]);
  expect(isBaseBranch(b("main"), "main")).toBe(true);
  expect(isBaseBranch(b("origin/main", { remote: true }), "main")).toBe(false);
  expect(branchTrack(b("x", { upstream: "origin/x", ahead: 1, behind: 0, aheadBase: 2, behindBase: 0 }))).toEqual({ text: "1↑ 0↓", against: "upstream" });
  expect(branchTrack(b("x", { aheadBase: 5, behindBase: 2 }))).toEqual({ text: "5↑ 2↓", against: "base" });
  expect(branchTrack(b("main"))).toBeNull();
});

test("P8b: a branch's PR, an open one over a merged one; a remote branch by its name on the remote", () => {
  const pr = (number: number, head: string) => ({ number, head, url: `u${number}` }) as unknown as Parameters<typeof prsByBranch>[0][number];
  const map = prsByBranch([pr(5, "feat")], [pr(2, "feat"), pr(3, "old"), pr(1, "old")]);
  expect(map.get("feat")).toEqual({ number: 5, url: "u5", state: "open" });
  expect(map.get("old")).toEqual({ number: 3, url: "u3", state: "merged" });
  expect(prHeadOf({ name: "origin/me/x", remote: true })).toBe("me/x");
  expect(prHeadOf({ name: "me/x", remote: false })).toBe("me/x");
});

test("P8b: Prune idle takes only what the server flagged idle; its confirmation says what stays", () => {
  const w = (path: string, idle?: boolean) => ({ path, ...(idle === undefined ? {} : { idle }) }) as unknown as Parameters<typeof idleWorktrees>[0][number];
  expect(idleWorktrees([w("/a", true), w("/b", false), w("/c")]).map((x) => x.path)).toEqual(["/a"]);
  expect(pruneConfirmText(["/a"])).toContain("This worktree is clean");
  expect(pruneConfirmText(["/a", "/b"])).toContain("These 2 worktrees");
  expect(pruneConfirmText(["/a"])).toContain("their branches and commits stay");
});
