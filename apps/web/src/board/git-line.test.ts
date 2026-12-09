import type { BoardGit, ProjectGitStatus } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { ago, baseBehindText, fetchedText, gitLineView, undoSyncText } from "./git-line";

const NOW = 1_000_000_000;
const branch = (over: Partial<Extract<ProjectGitStatus, { state: "branch" }>> = {}): ProjectGitStatus => ({
  state: "branch",
  branch: "main",
  upstream: "origin/main",
  upstreamGone: false,
  remote: "origin",
  ahead: 0,
  behind: 3,
  diverged: false,
  dirty: 0,
  lastFetchAt: NOW - 2 * 60_000,
  fetchError: null,
  ...over,
});
const git = (status: ProjectGitStatus, over: Partial<BoardGit> = {}): BoardGit => ({
  status,
  note: null,
  fetchPaused: false,
  canUndo: false,
  ...over,
});

describe("git-line: the board header's git status line (C2 §5)", () => {
  test("the spec's line: branch · ↓behind ↑ahead · clean · fetched N ago", () => {
    expect(gitLineView(git(branch()), NOW).parts.join(" · ")).toBe("main · ↓3 ↑0 · clean · fetched 2 min ago");
    expect(gitLineView(git(branch({ dirty: 2, behind: 0 })), NOW).parts.join(" · ")).toBe("main · ↓0 ↑0 · 2 changed · fetched 2 min ago");
    expect(gitLineView(git(branch({ lastFetchAt: null })), NOW).parts.at(-1)).toBe("never fetched");
  });

  test("no upstream: no arrows; a local upstream is never fetched (no Fetch now)", () => {
    const none = gitLineView(git(branch({ upstream: null, remote: null }), { note: "not on its upstream branch" }), NOW);
    expect(none.parts).toEqual(["main", "clean"]);
    expect(none.note).toBe("not on its upstream branch");
    expect(none.canFetch).toBe(false);
    expect(gitLineView(git(branch({ remote: "." })), NOW).canFetch).toBe(false);
    expect(gitLineView(git(branch()), NOW).canFetch).toBe(true);
  });

  test("a fetch failure says so with the last success, and never hides the line", () => {
    const v = gitLineView(git(branch({ fetchError: "Authentication failed" })), NOW);
    expect(v.error).toBe("Fetch failed: Authentication failed (last fetched 2 min ago)");
    expect(v.parts[0]).toBe("main");
    expect(gitLineView(git(branch({ fetchError: "offline", lastFetchAt: null })), NOW).error).toBe("Fetch failed: offline");
  });

  test("other states", () => {
    expect(gitLineView(git({ state: "no-git" }), NOW).parts).toEqual([]);
    expect(gitLineView(git({ state: "detached", sha: "abcdef0123456789abcdef0123456789abcdef01", dirty: 0 }), NOW).parts).toEqual([
      "detached at abcdef0",
      "clean",
    ]);
    expect(gitLineView(git({ state: "unborn", branch: "main", dirty: 1 }, { note: "no commits" }), NOW)).toMatchObject({
      parts: ["main", "1 changed"],
      note: "no commits",
      canFetch: false,
    });
  });

  test("ago", () => {
    expect(ago(NOW - 5_000, NOW)).toBe("just now");
    expect(ago(NOW - 59 * 60_000, NOW)).toBe("59 min ago");
    expect(ago(NOW - 3 * 3_600_000, NOW)).toBe("3 h ago");
    expect(ago(NOW - 49 * 3_600_000, NOW)).toBe("2 d ago");
    expect(ago(NOW + 10_000, NOW)).toBe("just now");
  });

  test("the Undo confirmation says cards started since keep their base; the stale-base badge", () => {
    expect(undoSyncText("main")).toBe(
      "Moves main back to where it was before the last sync. Cards started since keep their base.",
    );
    expect(baseBehindText(12, "main")).toBe("Base is 12 commits behind main");
    expect(baseBehindText(1, "main")).toBe("Base is 1 commit behind main");
    expect(baseBehindText(2, null)).toBe("Base is 2 commits behind the checkout");
  });
});

describe("fetchedText: the Source Control panel's sync line (UI 2)", () => {
  test("the last fetch of a branch with a remote upstream", () => {
    expect(fetchedText(git(branch()), NOW)).toBe("fetched 2 min ago");
    expect(fetchedText(git(branch({ lastFetchAt: null })), NOW)).toBe("never fetched");
  });
  test("nothing for a local upstream, no upstream remote, or no branch", () => {
    expect(fetchedText(git(branch({ remote: "." })), NOW)).toBeNull();
    expect(fetchedText(git(branch({ remote: null, upstream: null })), NOW)).toBeNull();
    expect(fetchedText(git({ state: "unborn", branch: "main", dirty: 0 }), NOW)).toBeNull();
  });
});
