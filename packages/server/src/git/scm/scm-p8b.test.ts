import { SCM_WORKTREE_IDLE_DAYS } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { issueCard } from "../../handlers/scm.js";
import { parseIssueList, parseIssueView } from "../gh.js";
import { parseBranchRefs, parseDu, parseTrack, revertLabel } from "./scm-p8b.js";
import { isIdleWorktree, keptReason } from "./worktree-list.js";

/** UI v3 P8b: the pure parts (branch refs, du, idle worktrees, issues → cards). */

test("parseTrack: ahead, behind, both, gone, none", () => {
  expect(parseTrack("ahead 3, behind 2")).toEqual({ ahead: 3, behind: 2, gone: false });
  expect(parseTrack("ahead 1")).toEqual({ ahead: 1, behind: 0, gone: false });
  expect(parseTrack("behind 7")).toEqual({ ahead: 0, behind: 7, gone: false });
  expect(parseTrack("gone")).toEqual({ ahead: 0, behind: 0, gone: true });
  expect(parseTrack("")).toEqual({ ahead: 0, behind: 0, gone: false });
});

test("parseBranchRefs: local and remote, symrefs dropped, card branches marked, subject kept whole", () => {
  const line = (...f: string[]) => f.join("\0");
  const out = [
    line("refs/heads/main", "origin/main", "behind 2", "1700000000", "*", "Ana", "", "/r/main", "Merge it"),
    line("refs/heads/aftermath/lane", "", "", "1700000100", " ", "Claude", "", "", "Lane drags"),
    line("refs/heads/feat", "origin/feat", "gone", "1700000200", " ", "Bo", "", "", "x"),
    line(
      "refs/remotes/origin/HEAD",
      "",
      "",
      "1700000000",
      " ",
      "Ana",
      "refs/remotes/origin/main",
      "",
      "Merge it",
    ),
    line(
      "refs/remotes/origin/aftermath/lane",
      "",
      "",
      "1700000100",
      " ",
      "Claude",
      "",
      "",
      "Lane drags",
    ),
    line("refs/tags/v1", "", "", "1", " ", "", "", "", ""),
    "",
  ].join("\n");
  const refs = parseBranchRefs(out);
  expect(
    refs.map((r) => [
      r.name,
      r.remote,
      r.current,
      r.upstream,
      r.upstreamGone,
      r.ahead,
      r.behind,
      r.card,
    ]),
  ).toEqual([
    ["main", false, true, "origin/main", false, 0, 2, false],
    ["aftermath/lane", false, false, null, false, null, null, true],
    ["feat", false, false, "origin/feat", true, null, null, false],
    ["origin/aftermath/lane", true, false, null, false, null, null, true],
  ]);
  expect(refs[0]).toMatchObject({
    ref: "refs/heads/main",
    author: "Ana",
    subject: "Merge it",
    committedAt: 1_700_000_000_000,
    worktreePath: "/r/main",
  });
  expect(refs[1]?.worktreePath).toBeUndefined();
});

test("parseDu: kilobytes to bytes; anything else unreadable", () => {
  expect(parseDu("2048\t/some/path\n")).toBe(2048 * 1024);
  expect(parseDu("")).toBeNull();
  expect(parseDu("du: cannot access")).toBeNull();
});

test("revertLabel names the subject and the branch", () => {
  expect(revertLabel("add b", "refs/heads/main")).toBe("Revert “add b” on main");
  expect(revertLabel("x".repeat(80), "")).toBe(`Revert “${"x".repeat(59)}…”`);
});

test("isIdleWorktree / keptReason: only a clean, unowned, unlocked, old worktree is idle", () => {
  const now = Date.UTC(2026, 11, 18);
  const old = now - (SCM_WORKTREE_IDLE_DAYS + 1) * 24 * 60 * 60_000;
  const idle = {
    isMain: false,
    locked: false,
    prunable: false,
    origin: null,
    cardId: null,
    threadId: null,
    dirty: false,
    lastUsedAt: old,
    branch: "old",
    detached: false,
  } as const;
  expect(isIdleWorktree(idle, now)).toBe(true);
  expect(keptReason(idle, now)).toBeNull();
  expect(keptReason({ ...idle, isMain: true }, now)).toBe("the main checkout");
  expect(keptReason({ ...idle, locked: true }, now)).toBe("locked");
  expect(keptReason({ ...idle, detached: true, branch: null }, now)).toBe("detached HEAD");
  expect(keptReason({ ...idle, prunable: true }, now)).toBe("its folder is missing");
  expect(keptReason({ ...idle, origin: "card", cardId: "c" }, now)).toBe(
    "belongs to a card or thread",
  );
  expect(keptReason({ ...idle, origin: "chat", threadId: "t" }, now)).toBe(
    "belongs to a card or thread",
  );
  expect(keptReason({ ...idle, dirty: true }, now)).toBe("has uncommitted changes");
  // Unknown dirty state is never idle.
  const { dirty: _d, ...unknown } = idle;
  expect(keptReason(unknown, now)).toBe("has uncommitted changes");
  expect(keptReason({ ...idle, lastUsedAt: now - 60_000 }, now)).toBe("used recently");
  const { lastUsedAt: _l, ...unused } = idle;
  expect(isIdleWorktree(unused, now)).toBe(false);
});

test("parseIssueList: comment counts from a number or a list, absent when gh gives none", () => {
  const items = parseIssueList(
    JSON.stringify([
      { number: 1, comments: 4 },
      { number: 2, comments: [{}, {}] },
      { number: 3 },
      { number: 4, comments: -1 },
    ]),
    {
      id: "p",
      name: "P",
    },
  );
  expect(items.map((i) => i.comments)).toEqual([4, 2, undefined, undefined]);
  expect("comments" in (items[2] ?? {})).toBe(false);
});

test("parseIssueView: an issue with a number and an http(s) link, else null", () => {
  expect(
    parseIssueView(
      JSON.stringify({ number: 5, url: "https://github.com/o/r/issues/5", title: "T", body: "B" }),
    ),
  ).toEqual({
    number: 5,
    url: "https://github.com/o/r/issues/5",
    title: "T",
    body: "B",
  });
  expect(parseIssueView(JSON.stringify({ number: 5, url: "javascript:alert(1)" }))).toBeNull();
  expect(parseIssueView(JSON.stringify({ url: "https://x" }))).toBeNull();
  expect(parseIssueView("[]")).toBeNull();
});

test("issueCard: title capped, the issue's link under its body, the body cut to the prompt limit", () => {
  const url = "https://github.com/o/r/issues/7";
  expect(issueCard({ number: 7, url, title: "  Fix it ", body: "Steps" })).toEqual({
    title: "Fix it",
    description: `Steps\n\nFrom GitHub issue #7: ${url}`,
  });
  expect(issueCard({ number: 7, url, title: "", body: "" })).toEqual({
    title: "Issue #7",
    description: `From GitHub issue #7: ${url}`,
  });
  const long = issueCard({ number: 7, url, title: "t".repeat(300), body: "é".repeat(70_000) });
  expect(long.title.length).toBe(120);
  expect(Buffer.byteLength(long.description, "utf8")).toBeLessThanOrEqual(65_536);
  expect(long.description.endsWith(url)).toBe(true);
});
