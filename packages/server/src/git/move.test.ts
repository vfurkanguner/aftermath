import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { afterAll, beforeAll, expect } from "vite-plus/test";
import { gitTest as test } from "../test-support/git-test.js";
import { applyBundle, captureWorktree, MoveGitRefused, repoIdentity, rollbackApply } from "./move.js";

/** Thread move §Git: the source's capture and the target's apply, on real repositories. */

let base = "";
let source = "";
let baseSha = "";
let n = 0;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });
const out = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd }).toString().trim();

/** A target checkout: a clone of the source at the base. */
const target = () => {
  n += 1;
  const dir = join(base, `target-${n}`);
  execFileSync("git", ["clone", "-q", "--no-hardlinks", source, dir], { stdio: "ignore" });
  return realpathSync(dir);
};

const worktree = (slug: string) => {
  git(source, "worktree", "add", "-q", `.aftermath/worktrees/${slug}`, "-b", `aftermath/${slug}`, baseSha);
  return join(source, ".aftermath", "worktrees", slug);
};

const staging = (name: string) => {
  const dir = join(base, "staging", name);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const refusal = <A>(exit: Exit.Exit<A, MoveGitRefused>) =>
  Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail" ? (exit.cause.reasons[0] as { error: MoveGitRefused }).error.reason : null;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-move-")));
  source = join(base, "source");
  mkdirSync(source);
  git(source, "init", "-q", "-b", "main");
  writeFileSync(join(source, "a.txt"), "a\n");
  writeFileSync(join(source, "keep.txt"), "keep\n");
  writeFileSync(join(source, ".gitignore"), "ignored.log\n");
  git(source, "add", ".");
  git(source, "commit", "-q", "-m", "init");
  baseSha = out(source, "rev-parse", "HEAD");
  writeFileSync(join(source, ".git", "info", "exclude"), "/.aftermath/\n");
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

test("a worktree's commits and uncommitted work arrive unstaged; ignored files stay behind", async () => {
  const tree = worktree("move-a");
  writeFileSync(join(tree, "c.txt"), "committed\n");
  git(tree, "add", "c.txt");
  git(tree, "commit", "-q", "-m", "c1");
  const tip = out(tree, "rev-parse", "HEAD");
  writeFileSync(join(tree, "a.txt"), "changed\n");
  rmSync(join(tree, "keep.txt"));
  writeFileSync(join(tree, "staged.txt"), "staged\n");
  git(tree, "add", "staged.txt");
  mkdirSync(join(tree, "dir"));
  writeFileSync(join(tree, "dir", "new.txt"), "new\n");
  writeFileSync(join(tree, "ignored.log"), "noise\n");
  const statusBefore = out(tree, "status", "--porcelain");
  const captured = await Effect.runPromise(
    captureWorktree({ root: source, worktreePath: tree, slug: "move-a", storedBaseSha: baseSha, staging: staging("a"), moveId: "m-a" }),
  );
  expect(captured.baseSha).toBe(baseSha);
  expect(captured.tipSha).toBe(tip);
  expect(captured.wipSha).not.toBeNull();
  expect(captured.bundleFile).not.toBeNull();
  // The source is untouched: same status, no move ref left.
  expect(out(tree, "status", "--porcelain")).toBe(statusBefore);
  expect(out(source, "for-each-ref", "refs/aftermath")).toBe("");

  const dest = target();
  const applied = await Effect.runPromise(
    applyBundle({ root: dest, slug: "move-a", baseSha, tipSha: tip, wipSha: captured.wipSha, bundleFile: captured.bundleFile }),
  );
  expect(applied.previousTip).toBeNull();
  expect(out(applied.path, "rev-parse", "HEAD")).toBe(tip);
  expect(out(applied.path, "symbolic-ref", "HEAD")).toBe("refs/heads/aftermath/move-a");
  expect(readFileSync(join(applied.path, "a.txt"), "utf8")).toBe("changed\n");
  expect(readFileSync(join(applied.path, "dir", "new.txt"), "utf8")).toBe("new\n");
  expect(existsSync(join(applied.path, "keep.txt"))).toBe(false);
  expect(existsSync(join(applied.path, "ignored.log"))).toBe(false);
  // Everything is unstaged: the index equals HEAD.
  expect(out(applied.path, "diff", "--cached", "--name-only")).toBe("");
  const status = execFileSync("git", ["status", "--porcelain"], { cwd: applied.path }).toString().split("\n").filter((l) => l !== "");
  expect(status.sort()).toEqual([" D keep.txt", " M a.txt", "?? dir/", "?? staged.txt"]);
  expect(out(dest, "for-each-ref", "--format=%(refname)", "refs/aftermath")).toBe("");
});

test("a clean worktree at its base needs no bundle", async () => {
  const tree = worktree("move-b");
  const captured = await Effect.runPromise(
    captureWorktree({ root: source, worktreePath: tree, slug: "move-b", storedBaseSha: baseSha, staging: staging("b"), moveId: "m-b" }),
  );
  expect(captured).toEqual({ baseSha, tipSha: baseSha, wipSha: null, bundleFile: null });
  const dest = target();
  const applied = await Effect.runPromise(applyBundle({ root: dest, slug: "move-b", baseSha, tipSha: baseSha, wipSha: null, bundleFile: null }));
  expect(out(applied.path, "rev-parse", "HEAD")).toBe(baseSha);
});

test("a branch with other commits on the target is refused and nothing changes", async () => {
  const tree = worktree("move-c");
  writeFileSync(join(tree, "c.txt"), "source\n");
  git(tree, "add", ".");
  git(tree, "commit", "-q", "-m", "source");
  const tip = out(tree, "rev-parse", "HEAD");
  const captured = await Effect.runPromise(
    captureWorktree({ root: source, worktreePath: tree, slug: "move-c", storedBaseSha: baseSha, staging: staging("c"), moveId: "m-c" }),
  );
  const dest = target();
  git(dest, "branch", "aftermath/move-c", baseSha);
  git(dest, "worktree", "add", "-q", join(base, "other-c"), "aftermath/move-c");
  writeFileSync(join(base, "other-c", "x.txt"), "x\n");
  git(join(base, "other-c"), "add", ".");
  git(join(base, "other-c"), "commit", "-q", "-m", "diverged");
  const before = out(dest, "rev-parse", "aftermath/move-c");
  const exit = await Effect.runPromiseExit(
    applyBundle({ root: dest, slug: "move-c", baseSha, tipSha: tip, wipSha: captured.wipSha, bundleFile: captured.bundleFile }),
  );
  expect(refusal(exit)).toBe("branch-conflict");
  expect(out(dest, "rev-parse", "aftermath/move-c")).toBe(before);
  expect(existsSync(join(dest, ".aftermath", "worktrees", "move-c"))).toBe(false);
});

test("a branch the target already has fast-forwards (a thread moving back)", async () => {
  const tree = worktree("move-d");
  writeFileSync(join(tree, "d.txt"), "1\n");
  git(tree, "add", ".");
  git(tree, "commit", "-q", "-m", "d1");
  const first = out(tree, "rev-parse", "HEAD");
  const dest = target();
  git(dest, "fetch", "-q", source, "aftermath/move-d:aftermath/move-d");
  writeFileSync(join(tree, "d.txt"), "2\n");
  git(tree, "commit", "-q", "-am", "d2");
  const tip = out(tree, "rev-parse", "HEAD");
  const captured = await Effect.runPromise(
    captureWorktree({ root: source, worktreePath: tree, slug: "move-d", storedBaseSha: baseSha, staging: staging("d"), moveId: "m-d" }),
  );
  const applied = await Effect.runPromise(applyBundle({ root: dest, slug: "move-d", baseSha, tipSha: tip, wipSha: null, bundleFile: captured.bundleFile }));
  expect(applied.previousTip).toBe(first);
  expect(out(applied.path, "rev-parse", "HEAD")).toBe(tip);
  // The rollback puts the branch back where it was.
  await Effect.runPromise(rollbackApply(dest, applied, tip));
  expect(out(dest, "rev-parse", "aftermath/move-d")).toBe(first);
  expect(existsSync(applied.path)).toBe(false);
});

test("a target without the base commit is told to pull first", async () => {
  const tree = worktree("move-e");
  writeFileSync(join(tree, "e.txt"), "e\n");
  git(tree, "add", ".");
  git(tree, "commit", "-q", "-m", "e");
  const tip = out(tree, "rev-parse", "HEAD");
  const captured = await Effect.runPromise(
    captureWorktree({ root: source, worktreePath: tree, slug: "move-e", storedBaseSha: baseSha, staging: staging("e"), moveId: "m-e" }),
  );
  const unrelated = join(base, "unrelated");
  mkdirSync(unrelated);
  git(unrelated, "init", "-q", "-b", "main");
  writeFileSync(join(unrelated, "z.txt"), "z\n");
  git(unrelated, "add", ".");
  git(unrelated, "commit", "-q", "-m", "z");
  const exit = await Effect.runPromiseExit(
    applyBundle({ root: realpathSync(unrelated), slug: "move-e", baseSha, tipSha: tip, wipSha: null, bundleFile: captured.bundleFile }),
  );
  expect(refusal(exit)).toBe("missing-base");
});

test("a worktree not on its own branch is refused", async () => {
  const tree = worktree("move-f");
  git(tree, "checkout", "-q", "--detach");
  const exit = await Effect.runPromiseExit(
    captureWorktree({ root: source, worktreePath: tree, slug: "move-f", storedBaseSha: baseSha, staging: staging("f"), moveId: "m-f" }),
  );
  expect(refusal(exit)).toBe("unsupported-repo");
});

test("the repository is identified by its root commit", async () => {
  const id = await Effect.runPromise(repoIdentity(source));
  expect(id.rootCommits).toEqual([baseSha]);
  expect(id.originUrl).toBeNull();
  const clone = await Effect.runPromise(repoIdentity(target()));
  expect(clone.rootCommits).toEqual([baseSha]);
  expect(clone.originUrl).toBe(source);
});

test("a shallow clone is refused where its missing commits would be needed, not where they are there", async () => {
  const origin = join(base, "deep");
  mkdirSync(origin);
  git(origin, "init", "-q", "-b", "main");
  for (const n of ["1", "2", "3"]) {
    writeFileSync(join(origin, "n.txt"), n);
    git(origin, "add", ".");
    git(origin, "commit", "-q", "-m", n);
  }
  const shallow = join(base, "shallow");
  execFileSync("git", ["clone", "-q", "--depth", "1", `file://${origin}`, shallow], { stdio: "ignore" });
  const root = realpathSync(shallow);
  writeFileSync(join(root, "new.txt"), "new");
  const capture = (tips: string[], moveId: string) => {
    const staging = join(base, `staging-${moveId}`);
    mkdirSync(staging);
    return Effect.runPromiseExit(captureWorktree({ root, worktreePath: root, slug: "sh", storedBaseSha: null, staging, moveId, fromRoot: true, tips }));
  };
  const refusedAs = await capture([], "11111111-1111-4111-8111-111111111111");
  expect(JSON.stringify(refusedAs)).toContain("shallow-repo");
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: origin }).toString().trim();
  expect((await capture([head], "22222222-2222-4222-8222-222222222222"))._tag).toBe("Success");
});
