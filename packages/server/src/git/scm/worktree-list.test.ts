import { expect, test } from "vite-plus/test";
import type { WorktreeRow } from "../../db/worktrees.js";
import { parseIssueList } from "../gh.js";
import { parseWorktreeList } from "../worktree.js";
import { changedCount, hasChanges, linkWorktrees } from "./worktree-list.js";

/** UI v3 Issues and Worktrees: the pure parts. */

test("parseIssueList: logins and label names, blanks for what gh leaves out", () => {
  const text = JSON.stringify([
    { number: 3, url: "u", title: "T", state: "OPEN", author: { login: "a" }, assignees: [{ login: "b" }, {}], labels: [{ name: "x" }, null] },
    { number: -1, author: null },
  ]);
  expect(parseIssueList(text, { id: "p", name: "P" })).toEqual([
    {
      projectId: "p",
      projectName: "P",
      number: 3,
      url: "u",
      title: "T",
      issueState: "OPEN",
      author: "a",
      assignees: ["b"],
      labels: ["x"],
      updatedAt: "",
      createdAt: "",
    },
    {
      projectId: "p",
      projectName: "P",
      number: 0,
      url: "",
      title: "",
      issueState: "",
      author: "",
      assignees: [],
      labels: [],
      updatedAt: "",
      createdAt: "",
    },
  ]);
  expect(parseIssueList("{}", { id: "p", name: "P" })).toEqual([]);
});

test("hasChanges: any entry but the app's own .aftermath/; a rename's source path is skipped", () => {
  expect(hasChanges("")).toBe(false);
  expect(hasChanges("?? .aftermath/\0")).toBe(false);
  expect(hasChanges("?? .aftermath/\0 M a.txt\0")).toBe(true);
  expect(hasChanges("R  .aftermath/x\0a.txt\0")).toBe(false);
  expect(hasChanges("R  b.txt\0.aftermath/x\0")).toBe(true);
  expect(changedCount(" M a.txt\0?? b.txt\0?? .aftermath/\0R  c.txt\0d.txt\0")).toBe(3);
});

test("parseWorktreeList reads HEAD, detached and bare", () => {
  const out = "worktree /r\0HEAD abc\0branch refs/heads/main\0\0worktree /w\0HEAD def\0detached\0locked why\0\0";
  expect(parseWorktreeList(out)).toEqual([
    { path: "/r", branch: "main", prunable: false, locked: null, head: "abc", detached: false, bare: false },
    { path: "/w", branch: null, prunable: false, locked: "why", head: "def", detached: true, bare: false },
  ]);
});

const row = (p: Partial<WorktreeRow>): WorktreeRow => ({
  id: "id",
  projectId: "p",
  cardId: null,
  threadId: null,
  path: "/w",
  branch: "b",
  baseRef: null,
  baseSha: "",
  baseDirty: false,
  state: "active",
  createdAt: "",
  removedAt: null,
  origin: "card",
  repoThreadId: null,
  ...p,
});

test("linkWorktrees: by path as stored or resolved; the newest row at a path wins", () => {
  const listed = parseWorktreeList("worktree /r\0HEAD a\0branch refs/heads/main\0\0worktree /link/w\0HEAD b\0branch refs/heads/b\0\0");
  const real = new Map<string, string | null>([
    ["/r", "/r"],
    ["/link/w", "/w"],
    ["/w", "/w"],
  ]);
  const linked = linkWorktrees(listed, [row({ cardId: "old" }), row({ cardId: null, threadId: "t", origin: "chat" })], real);
  expect(linked.map((w) => [w.path, w.isMain, w.origin, w.cardId, w.threadId])).toEqual([
    ["/r", true, null, null, null],
    ["/link/w", false, "chat", null, "t"],
  ]);
});
