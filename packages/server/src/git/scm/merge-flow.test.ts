import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScmRefused } from "@aftermath/contracts";
import { Effect, Exit } from "effect";
import { afterEach, beforeEach, expect } from "vite-plus/test";
import { gitTest as test } from "../../test-support/git-test.js";
import * as Flow from "./merge-flow.js";
import * as Scm from "./scm-service.js";

/** The merge screen and "Pull and push" against real temp repositories and a local bare remote. */

let dir = "";
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-merge-flow-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString().trim();
/** A git command that stops on a conflict exits 1. */
const stops = (cwd: string, ...args: string[]) => expect(() => git(cwd, ...args)).toThrow();
const run = <A>(e: Effect.Effect<A, ScmRefused>) => Effect.runPromise(e);
const refusal = async (e: Effect.Effect<unknown, ScmRefused>) => {
  const exit = await Effect.runPromiseExit(e);
  if (Exit.isSuccess(exit)) throw new Error("expected a refusal");
  return JSON.stringify(exit.cause);
};
const commit = (cwd: string, file: string, text: string, message: string) => {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", message);
};
const entries = (repo: Scm.ScmRepo) => run(Scm.readStatus(repo)).then((s) => s.entries);
const screen = async (repo: Scm.ScmRepo) => run(Flow.conflictScreen(repo, await entries(repo)));

/** A bare remote, the owner's clone and a colleague's, both on `main` with the same first commit. */
const setup = () => {
  const bare = join(dir, "remote.git");
  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  const clone = (name: string) => {
    const path = join(dir, name);
    git(dir, "clone", "-q", bare, path);
    git(path, "config", "user.name", "Owner");
    git(path, "config", "user.email", "o@o");
    git(path, "config", "commit.gpgsign", "false");
    return path;
  };
  const other = clone("other");
  git(other, "checkout", "-q", "-B", "main");
  commit(other, "a.txt", "one\ntwo\nthree\n", "init");
  git(other, "push", "-q", "-u", "origin", "main");
  const path = clone("mine");
  const repo: Scm.ScmRepo = { projectId: "p", dir: path, isProject: true, testAllowFileProtocol: true };
  return { bare, other, path, repo };
};

test("pull puts the owner's commits on top of the remote's and keeps uncommitted changes", async () => {
  const { other, path, repo } = setup();
  commit(path, "mine.txt", "mine\n", "Mine");
  commit(other, "theirs.txt", "theirs\n", "Theirs");
  git(other, "push", "-q");
  writeFileSync(join(path, "a.txt"), "one\ntwo\nthree\nfour\n");
  await run(Scm.fetch(repo, path));
  expect(await run(Flow.rebaseOnUpstream(repo))).toEqual({ outcome: "done", message: "Pulled 1 commit" });
  expect(git(path, "log", "--format=%s")).toBe("Mine\nTheirs\ninit");
  expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("one\ntwo\nthree\nfour\n");
  expect(git(path, "stash", "list")).toBe("");
  // Again: nothing to do.
  expect(await run(Flow.rebaseOnUpstream(repo))).toEqual({ outcome: "done", message: "Already up to date" });
});

test("a rebase stops at a conflict; finishing it goes on, cancelling it goes back", async () => {
  const { other, path, repo } = setup();
  commit(path, "a.txt", "one\nmine\nthree\n", "Mine");
  const before = git(path, "rev-parse", "HEAD");
  commit(other, "a.txt", "one\ntheirs\nthree\n", "Theirs");
  git(other, "push", "-q");
  await run(Scm.fetch(repo, path));
  expect((await run(Flow.rebaseOnUpstream(repo))).outcome).toBe("conflicts");
  expect(await screen(repo)).toMatchObject({ operation: "rebase", branch: "main", theirs: "origin/main", files: [{ path: "a.txt", conflicts: 1 }], done: [] });
  expect(await refusal(Flow.rebaseOnUpstream(repo))).toContain("Finish the merge in progress first");

  expect(await run(Flow.cancel(repo))).toEqual({ message: "Rebase cancelled" });
  expect(git(path, "rev-parse", "HEAD")).toBe(before);
  expect(git(path, "branch", "--show-current")).toBe("main");

  await run(Flow.rebaseOnUpstream(repo));
  writeFileSync(join(path, "a.txt"), "one\nboth\nthree\n");
  expect(await run(Flow.finish(repo, await entries(repo)))).toEqual({ outcome: "done", message: "Rebase finished" });
  expect(git(path, "log", "--format=%s")).toBe("Mine\nTheirs\ninit");
  expect(git(path, "status", "--porcelain")).toBe("");
});

test("a rebase that ends with nothing of the owner's commit left still finishes", async () => {
  const { other, path, repo } = setup();
  commit(path, "a.txt", "one\nmine\nthree\n", "Mine");
  commit(other, "a.txt", "one\ntheirs\nthree\n", "Theirs");
  git(other, "push", "-q");
  await run(Scm.fetch(repo, path));
  await run(Flow.rebaseOnUpstream(repo));
  await run(Scm.resolveConflict(repo, await entries(repo), "a.txt", { kind: "ours" }));
  expect((await run(Flow.finish(repo, await entries(repo)))).outcome).toBe("done");
  expect(git(path, "log", "--format=%s")).toBe("Theirs\ninit");
  expect(await run(Flow.inProgress(repo))).toBeNull();
});

test("uncommitted changes that clash with the pull stop it, and stay in a stash", async () => {
  const { other, path, repo } = setup();
  commit(path, "mine.txt", "mine\n", "Mine");
  commit(other, "a.txt", "one\ntheirs\nthree\n", "Theirs");
  git(other, "push", "-q");
  writeFileSync(join(path, "a.txt"), "one\nlocal\nthree\n");
  await run(Scm.fetch(repo, path));
  const r = await run(Flow.rebaseOnUpstream(repo));
  expect(r.outcome).toBe("conflicts");
  expect(r.message).toContain("stash");
  expect(git(path, "stash", "list")).not.toBe("");
});

test("a hook that refuses the rebase leaves the branch where it was", async () => {
  const { other, path, repo } = setup();
  commit(path, "mine.txt", "mine\n", "Mine");
  const before = git(path, "rev-parse", "HEAD");
  commit(other, "theirs.txt", "theirs\n", "Theirs");
  git(other, "push", "-q");
  await run(Scm.fetch(repo, path));
  const hook = join(path, ".git", "hooks", "pre-rebase");
  writeFileSync(hook, "#!/bin/sh\necho no rebases here >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  expect(await refusal(Flow.rebaseOnUpstream(repo))).toContain("no rebases here");
  expect(git(path, "rev-parse", "HEAD")).toBe(before);
  expect(await run(Flow.inProgress(repo))).toBeNull();
});

test("a merge: counts per file, the files done, then finished with git's own message", async () => {
  const { path, repo } = setup();
  const text = (a: string, b: string) => `${a}\n1\n2\n3\n4\n5\n6\n7\n8\n${b}\n`;
  commit(path, "s.txt", text("a", "b"), "base s");
  commit(path, "t.txt", "base\n", "base t");
  commit(path, "gone.txt", "base\n", "base gone");
  git(path, "checkout", "-q", "-b", "feature/login");
  commit(path, "s.txt", text("theirs a", "theirs b"), "theirs s");
  commit(path, "t.txt", "theirs\n", "theirs t");
  commit(path, "gone.txt", "theirs\n", "theirs gone");
  git(path, "checkout", "-q", "main");
  commit(path, "s.txt", text("ours a", "ours b"), "ours s");
  commit(path, "t.txt", "ours\n", "ours t");
  git(path, "rm", "-q", "gone.txt");
  git(path, "commit", "-q", "-m", "ours gone");
  stops(path, "merge", "feature/login");

  const first = await screen(repo);
  expect(first).toMatchObject({ operation: "merge", branch: "main", theirs: "feature/login", done: [] });
  expect(Object.fromEntries(first.files.map((f) => [f.path, f.conflicts]))).toEqual({ "gone.txt": 1, "s.txt": 2, "t.txt": 1 });
  expect(await refusal(Flow.finish(repo, await entries(repo)))).toContain("3 files still have conflicts");

  await run(Scm.resolveConflict(repo, await entries(repo), "t.txt", { kind: "theirs" }));
  await run(Scm.resolveConflict(repo, await entries(repo), "gone.txt", { kind: "ours" }));
  // Edited out by hand (or by an agent): no markers left, not yet staged.
  writeFileSync(join(path, "s.txt"), text("both a", "both b"));
  const later = await screen(repo);
  expect(later.files).toMatchObject([{ path: "s.txt", conflicts: 0 }]);
  expect([...later.done].sort()).toEqual(["gone.txt", "t.txt"]);

  expect(await run(Flow.finish(repo, await entries(repo)))).toEqual({ outcome: "done", message: "Merge finished" });
  expect(git(path, "log", "-1", "--format=%B")).toBe("Merge branch 'feature/login'");
  expect(git(path, "rev-list", "--parents", "-1", "HEAD").split(" ")).toHaveLength(3);
  expect(existsSync(join(path, "gone.txt"))).toBe(false);
  expect(await refusal(Flow.finish(repo, []))).toContain("Nothing is being merged");
});

test("a binary conflict is never taken as resolved; cancelling a merge restores the branch", async () => {
  const { path, repo } = setup();
  commit(path, "b.bin", "\0base", "base");
  git(path, "checkout", "-q", "-b", "other");
  commit(path, "b.bin", "\0theirs", "theirs");
  git(path, "checkout", "-q", "main");
  commit(path, "b.bin", "\0ours", "ours");
  stops(path, "merge", "other");
  expect((await screen(repo)).files).toMatchObject([{ path: "b.bin", conflicts: 1 }]);
  expect(await refusal(Flow.finish(repo, await entries(repo)))).toContain("1 file still has conflicts");
  expect(await run(Flow.cancel(repo))).toEqual({ message: "Merge cancelled" });
  expect(git(path, "status", "--porcelain")).toBe("");
  expect(await refusal(Flow.cancel(repo))).toContain("Nothing is being merged");
});

test("the pure readers of git's own merge message", () => {
  expect(Flow.mergedName("Merge branch 'feature/login' into main")).toBe("feature/login");
  expect(Flow.mergedName("Merge remote-tracking branch 'origin/main'")).toBe("origin/main");
  expect(Flow.mergedName("Add sign-in")).toBeNull();
  expect(Flow.listedConflicts("Merge branch 'x'\n\n# Conflicts:\n#\ta.txt\n#\tb c.txt\n")).toEqual(["a.txt", "b c.txt"]);
  expect(Flow.listedConflicts("Merge branch 'x'\n")).toEqual([]);
});
