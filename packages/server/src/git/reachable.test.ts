import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { afterAll, beforeAll, expect } from "vite-plus/test";
import { gitTest as test } from "../test-support/git-test.js";
import { branchState } from "./worktree.js";

/** C1 dispatcher Task 2: whether a dependency card's branch is reachable from a start point. */

let root = "";
let baseSha = "";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
  });
const sha = (ref: string) => execFileSync("git", ["rev-parse", ref], { cwd: root }).toString().trim();
const state = (branch: string, into: string) => Effect.runPromise(branchState(root, branch, baseSha, into));
const commitOn = (worktree: string, file: string) => {
  writeFileSync(join(worktree, file), `${file}\n`);
  git(worktree, "add", file);
  git(worktree, "commit", "-q", "-m", file);
};

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-reach-")));
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a.txt"), "a\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  baseSha = sha("HEAD");
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/dep", "-b", "aftermath/dep");
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/empty", "-b", "aftermath/empty");
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/child", "-b", "aftermath/child");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a branch with no commits beyond its base is no-commits", async () => {
  expect(await state("aftermath/empty", "HEAD")).toBe("no-commits");
});

test("a branch not yet merged into HEAD is unreachable; merged, reachable", async () => {
  commitOn(join(root, ".aftermath", "worktrees", "dep"), "dep.txt");
  expect(await state("aftermath/dep", "HEAD")).toBe("unreachable");
  // A dependent that already has a worktree looks at its own branch, not HEAD.
  expect(await state("aftermath/dep", "aftermath/child")).toBe("unreachable");

  git(root, "merge", "-q", "--no-ff", "--no-edit", "aftermath/dep");
  expect(await state("aftermath/dep", "HEAD")).toBe("reachable");
  expect(await state("aftermath/dep", sha("HEAD"))).toBe("reachable");
  // Merged into the root's HEAD, but not into the dependent's existing branch.
  expect(await state("aftermath/dep", "aftermath/child")).toBe("unreachable");

  git(join(root, ".aftermath", "worktrees", "child"), "merge", "-q", "--no-edit", "main");
  expect(await state("aftermath/dep", "aftermath/child")).toBe("reachable");
});

test("a deleted branch is gone", async () => {
  git(root, "worktree", "remove", "-f", ".aftermath/worktrees/dep");
  git(root, "branch", "-d", "aftermath/dep");
  expect(await state("aftermath/dep", "HEAD")).toBe("gone");
});

test("a start point that does not resolve is unreachable", async () => {
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/dep2", "-b", "aftermath/dep2");
  commitOn(join(root, ".aftermath", "worktrees", "dep2"), "dep2.txt");
  expect(await state("aftermath/dep2", "aftermath/no-such-branch")).toBe("unreachable");
});

// How it could fail: `HEAD` is read as a branch name, so a root checkout on a detached HEAD
// (mid-rebase, or a checked-out tag) reports every dependency unreachable, or the branch it left.
test("a detached root HEAD is read as the commit it points at", async () => {
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/dep3", "-b", "aftermath/dep3");
  commitOn(join(root, ".aftermath", "worktrees", "dep3"), "dep3.txt");
  git(root, "checkout", "-q", "--detach");
  try {
    expect(await state("aftermath/dep3", "HEAD")).toBe("unreachable");
    git(root, "merge", "-q", "--no-ff", "--no-edit", "aftermath/dep3");
    expect(await state("aftermath/dep3", "HEAD")).toBe("reachable");
    expect(await state("aftermath/dep3", sha("HEAD"))).toBe("reachable");
    // The merge went to the detached commit only, not to the branch the root left.
    expect(await state("aftermath/dep3", sha("main"))).toBe("unreachable");
  } finally {
    git(root, "checkout", "-q", "main");
  }
  expect(await state("aftermath/dep3", "HEAD")).toBe("unreachable");
});

test("unsafe input fails", async () => {
  const bad = await Effect.runPromiseExit(branchState(root, "--upload-pack=x", baseSha, "HEAD"));
  expect(Exit.isFailure(bad)).toBe(true);
  const badInto = await Effect.runPromiseExit(branchState(root, "aftermath/dep2", baseSha, "-x"));
  expect(Exit.isFailure(badInto)).toBe(true);
  const badSha = await Effect.runPromiseExit(branchState(root, "aftermath/dep2", "nope", "HEAD"));
  expect(Exit.isFailure(badSha)).toBe(true);
});
