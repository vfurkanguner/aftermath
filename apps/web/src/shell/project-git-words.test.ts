import { describe, expect, it } from "vite-plus/test";
import { hasScm, isDefaultBranch, sidebarGitView } from "./project-git-words";

const branch = (over: Partial<{ ahead: number; behind: number; dirty: number }> = {}) =>
  ({
    state: "branch",
    branch: "main",
    upstream: "origin/main",
    upstreamGone: false,
    remote: "origin",
    ahead: 0,
    behind: 0,
    diverged: false,
    dirty: 0,
    lastFetchAt: null,
    fetchError: null,
    ...over,
  }) as const;

describe("isDefaultBranch", () => {
  it("knows the branches a project's row leaves unsaid", () => {
    expect(["main", "master", "feat/main", "develop"].map(isDefaultBranch)).toEqual([true, true, false, false]);
  });
});

describe("sidebarGitView", () => {
  it("shows nothing before the first read and for a folder that is not a checkout", () => {
    expect(sidebarGitView(null)).toBeNull();
    expect(sidebarGitView({ state: "no-git" })).toBeNull();
    expect(sidebarGitView({ state: "unsafe-repo" })).toBeNull();
  });

  it("a clean branch in sync is just its name", () => {
    expect(sidebarGitView(branch())).toEqual({ branch: "main", ahead: 0, behind: 0, dirty: 0, label: "main, clean" });
  });

  it("names ahead, behind and the changed files", () => {
    expect(sidebarGitView(branch({ ahead: 2, behind: 1, dirty: 3 }))?.label).toBe("main, 2 ahead, 1 behind, 3 changed files");
    expect(sidebarGitView(branch({ dirty: 1 }))?.label).toBe("main, 1 changed file");
  });

  it("an unborn branch and a detached head", () => {
    expect(sidebarGitView({ state: "unborn", branch: "main", dirty: 0 })?.branch).toBe("main");
    expect(sidebarGitView({ state: "detached", sha: "a".repeat(40), dirty: 2 })).toMatchObject({ branch: "detached aaaaaaa", dirty: 2 });
  });
});

describe("hasScm", () => {
  it("offers Source Control for any checkout, not before the first read or for a plain folder", () => {
    expect(hasScm(null)).toBe(false);
    expect(hasScm({ state: "no-git" })).toBe(false);
    expect(hasScm({ state: "unsafe-repo" })).toBe(true);
    expect(hasScm(branch())).toBe(true);
  });
});
