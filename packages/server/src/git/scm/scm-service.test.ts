import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScmRefused } from "@aftermath/contracts";
import { Effect, Exit } from "effect";
import { afterAll, beforeAll, expect } from "vite-plus/test";
import { gitTest as test } from "../../test-support/git-test.js";
import { NO_MOVE_LOG, type RefMove, type RefMoveLog } from "../sync.js";
import * as Scm from "./scm-service.js";

/** Git panel §3–§6: the owner's git operations against real temp repositories. */

let dir = "";
let bare = "";
let n = 0;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
  });
const out = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd }).toString().trim();

const run = <A>(e: Effect.Effect<A, ScmRefused>) => Effect.runPromise(e);
const refusal = async (e: Effect.Effect<unknown, ScmRefused>) => {
  const exit = await Effect.runPromiseExit(e);
  if (Exit.isSuccess(exit)) throw new Error("expected a refusal");
  const err = JSON.stringify(exit.cause);
  return err;
};

/** A clone of the bare remote on `main` with one commit, identity set locally, signing off. */
const project = () => {
  n += 1;
  const path = join(dir, `p${n}`);
  git(dir, "clone", "-q", bare, path);
  git(path, "config", "user.name", "Owner");
  git(path, "config", "user.email", "o@o");
  git(path, "config", "commit.gpgsign", "false");
  return { path, repo: { projectId: "p", dir: path, isProject: true, testAllowFileProtocol: true } satisfies Scm.ScmRepo };
};

const memoryLog = (): RefMoveLog & { moves: RefMove[] } => {
  const moves: RefMove[] = [];
  return {
    moves,
    record: (m) => Effect.sync(() => moves.push(m)),
    discard: () => Effect.void,
    last: () => Effect.succeed(null),
    lastOnRef: () => Effect.succeed(null),
  };
};

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-scm-")));
  process.env.AFTERMATH_TEST_SCM_TRASH_DIR = join(dir, "Trash");
  bare = join(dir, "remote.git");
  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  const seed = join(dir, "seed");
  git(dir, "clone", "-q", bare, seed);
  git(seed, "checkout", "-q", "-b", "main");
  writeFileSync(join(seed, "a.txt"), "one\n");
  writeFileSync(join(seed, "bin.dat"), Buffer.from([0, 1, 2, 255, 254]));
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "push", "-q", "origin", "main");
});
afterAll(() => {
  delete process.env.AFTERMATH_TEST_SCM_TRASH_DIR;
  rmSync(dir, { recursive: true, force: true });
});

test("status groups a modified, a staged and an untracked file; header knows the upstream", async () => {
  const { path, repo } = project();
  writeFileSync(join(path, "a.txt"), "two\n");
  writeFileSync(join(path, "new.txt"), "new\n");
  writeFileSync(join(path, "staged.txt"), "s\n");
  git(path, "add", "staged.txt");
  const s = await run(Scm.readStatus(repo));
  expect(s.header).toMatchObject({ branch: "main", upstream: "origin/main", ahead: 0, behind: 0 });
  expect(s.entries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: "a.txt", x: ".", y: "M" }),
      expect.objectContaining({ path: "staged.txt", x: "A", y: "." }),
      expect.objectContaining({ path: "new.txt", kind: "untracked" }),
    ]),
  );
});

test("file diff: unstaged, staged and untracked patches as DiffFiles", async () => {
  const { path, repo } = project();
  writeFileSync(join(path, "a.txt"), "two\n");
  writeFileSync(join(path, "new.txt"), "hello\n");
  const s = await run(Scm.readStatus(repo));
  const unstaged = await run(Scm.fileDiff(repo, s.entries.find((e) => e.path === "a.txt"), "a.txt", "unstaged"));
  expect(unstaged).toMatchObject({ path: "a.txt", status: "modified", kind: "text", additions: 1, deletions: 1 });
  expect(unstaged.patch).toContain("+two");
  const untracked = await run(Scm.fileDiff(repo, s.entries.find((e) => e.path === "new.txt"), "new.txt", "unstaged"));
  expect(untracked).toMatchObject({ status: "added", additions: 1, deletions: 0 });
  await run(Scm.stage(repo, ["a.txt"]));
  const staged = await run(Scm.fileDiff(repo, undefined, "a.txt", "staged"));
  expect(staged.patch).toContain("-one");
  expect(await refusal(Scm.fileDiff(repo, undefined, "../etc", "staged"))).toContain("bad-path");
});

test("stage, unstage, commit, undo commit (soft: changes stay staged)", async () => {
  const { path, repo } = project();
  const before = out(path, "rev-parse", "HEAD");
  writeFileSync(join(path, "a.txt"), "two\n");
  await run(Scm.stage(repo, ["a.txt"]));
  expect(out(path, "diff", "--cached", "--name-only")).toBe("a.txt");
  await run(Scm.unstage(repo, ["a.txt"], false));
  expect(out(path, "diff", "--cached", "--name-only")).toBe("");
  expect(await refusal(Scm.commit(repo, "msg", 0))).toContain("nothing-staged");
  await run(Scm.stage(repo, ["a.txt"]));
  expect(await refusal(Scm.commit(repo, "   ", 1))).toContain("empty-message");
  const rec = await run(Scm.commit(repo, "Change a\n\nbody", 1));
  expect(rec).toEqual({ ref: "refs/heads/main", sha: out(path, "rev-parse", "HEAD"), parent: before });
  expect(out(path, "log", "-1", "--format=%s")).toBe("Change a");
  expect(Scm.commitLabel("Change a\n\nbody", rec.ref)).toBe("Commit “Change a” on main");
  const log = memoryLog();
  await run(Scm.undoCommit(repo, rec, log));
  expect(out(path, "rev-parse", "HEAD")).toBe(before);
  expect(out(path, "diff", "--cached", "--name-only")).toBe("a.txt");
  expect(log.moves).toEqual([{ projectId: "p", ref: "refs/heads/main", oldSha: rec.sha, newSha: before, reason: "uncommit" }]);
  // Undoing again: HEAD is no longer at the commit.
  expect(await refusal(Scm.undoCommit(repo, rec, NO_MOVE_LOG))).toContain("changed");
});

test("commit runs the owner's hooks on the project checkout, not in a card worktree", async () => {
  const { path, repo } = project();
  const hook = join(path, ".git", "hooks", "pre-commit");
  mkdirSync(join(path, ".git", "hooks"), { recursive: true });
  writeFileSync(hook, "#!/bin/sh\necho 'lint failed: bad style' >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  writeFileSync(join(path, "a.txt"), "two\n");
  await run(Scm.stage(repo, ["a.txt"]));
  const err = await refusal(Scm.commit(repo, "m", 1));
  expect(err).toContain("lint failed: bad style");
  // Same repo seen as a card worktree: hooks off.
  const rec = await run(Scm.commit({ ...repo, isProject: false }, "m", 1));
  expect(rec.sha).toBe(out(path, "rev-parse", "HEAD"));
});

test("undo commit refuses once the commit is pushed", async () => {
  const { path, repo } = project();
  writeFileSync(join(path, "a.txt"), `pushed ${n}\n`);
  await run(Scm.stage(repo, ["a.txt"]));
  const rec = await run(Scm.commit(repo, "to push", 1));
  const t = await run(Scm.pushTarget(repo));
  expect(await run(Scm.push(repo, t))).toEqual({ message: "Pushed main to origin" });
  expect(out(bare, "rev-parse", "main")).toBe(rec.sha);
  expect(await refusal(Scm.undoCommit(repo, rec, NO_MOVE_LOG))).toContain("already pushed");
});

test("discard snapshots tracked (binary too) and untracked files; undo puts them back", async () => {
  const { path, repo } = project();
  const original = readFileSync(join(path, "a.txt"), "utf8");
  writeFileSync(join(path, "a.txt"), "edited\n");
  writeFileSync(join(path, "bin.dat"), Buffer.from([9, 0, 9, 200]));
  mkdirSync(join(path, "d"));
  writeFileSync(join(path, "d", "u.sh"), "#!/bin/sh\n");
  chmodSync(join(path, "d", "u.sh"), 0o755);
  const s = await run(Scm.readStatus(repo));
  const files = await run(Scm.discard(repo, ["a.txt", "bin.dat", "d/u.sh"], s.entries));
  expect(readFileSync(join(path, "a.txt"), "utf8")).toBe(original);
  expect(existsSync(join(path, "d", "u.sh"))).toBe(false);
  expect(existsSync(join(dir, "Trash", "u.sh"))).toBe(true);
  expect(Scm.discardLabel(files)).toBe("Discard 3 files");
  await run(Scm.undoDiscard(repo, files));
  expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("edited\n");
  expect([...readFileSync(join(path, "bin.dat"))]).toEqual([9, 0, 9, 200]);
  expect(readFileSync(join(path, "d", "u.sh"), "utf8")).toBe("#!/bin/sh\n");
  expect(statSync(join(path, "d", "u.sh")).mode & 0o111).not.toBe(0);
});

test("undo discard refuses when the file changed since", async () => {
  const { path, repo } = project();
  writeFileSync(join(path, "a.txt"), "edited\n");
  const s = await run(Scm.readStatus(repo));
  const files = await run(Scm.discard(repo, ["a.txt"], s.entries));
  writeFileSync(join(path, "a.txt"), "someone else\n");
  expect(await refusal(Scm.undoDiscard(repo, files))).toContain("changed since the discard");
  expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("someone else\n");
});

test("undo discard never writes through a folder swapped for a link out of the repo", async () => {
  const { path, repo } = project();
  mkdirSync(join(path, "x"));
  writeFileSync(join(path, "x", "f.txt"), "mine\n");
  const s = await run(Scm.readStatus(repo));
  const files = await run(Scm.discard(repo, ["x/f.txt"], s.entries));
  const outside = join(dir, `outside-${n}`);
  mkdirSync(outside);
  rmSync(join(path, "x"), { recursive: true, force: true });
  symlinkSync(outside, join(path, "x"));
  expect(await refusal(Scm.undoDiscard(repo, files))).toContain("link out of the repository");
  expect(existsSync(join(outside, "f.txt"))).toBe(false);
});

test("branches: create, list, switch; bad names refused", async () => {
  const { path, repo } = project();
  await run(Scm.switchBranch(repo, "feature/x", true));
  expect(out(path, "symbolic-ref", "--short", "HEAD")).toBe("feature/x");
  const list = await run(Scm.branches(repo));
  expect(list.map((b) => b.name).sort()).toEqual(["feature/x", "main"]);
  expect(list.find((b) => b.current)?.name).toBe("feature/x");
  await run(Scm.switchBranch(repo, "main", false));
  expect(out(path, "symbolic-ref", "--short", "HEAD")).toBe("main");
  expect(await refusal(Scm.switchBranch(repo, "-x", true))).toContain("not a valid branch name");
  expect(await refusal(Scm.switchBranch(repo, "aftermath/card", true))).toContain("belong to their cards");
});

test("push publishes a new branch and sets its upstream; a rejected push says Pull first", async () => {
  const { path, repo } = project();
  await run(Scm.switchBranch(repo, `pub${n}`, true));
  writeFileSync(join(path, "p.txt"), "p\n");
  await run(Scm.stage(repo, ["p.txt"]));
  await run(Scm.commit(repo, "pub", 1));
  const res = await run(Scm.push(repo, await run(Scm.pushTarget(repo))));
  expect(res.message).toBe(`Published pub${n} to origin`);
  expect(out(path, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe(`origin/pub${n}`);

  // Another clone moves main on: this one's push of main is rejected (never forced).
  const other = project();
  writeFileSync(join(other.path, "o.txt"), `o${n}\n`);
  await run(Scm.stage(other.repo, ["o.txt"]));
  await run(Scm.commit(other.repo, "other", 1));
  await run(Scm.push(other.repo, await run(Scm.pushTarget(other.repo))));
  await run(Scm.switchBranch(repo, "main", false));
  writeFileSync(join(path, "mine.txt"), "m\n");
  await run(Scm.stage(repo, ["mine.txt"]));
  await run(Scm.commit(repo, "mine", 1));
  expect(await refusal(Scm.push(repo, await run(Scm.pushTarget(repo))))).toContain("Pull first");
});

test("pull: fetch then fast-forward only; diverged refused", async () => {
  const { path, repo } = project();
  const other = project();
  writeFileSync(join(other.path, "q.txt"), `q${n}\n`);
  await run(Scm.stage(other.repo, ["q.txt"]));
  await run(Scm.commit(other.repo, "q", 1));
  await run(Scm.push(other.repo, await run(Scm.pushTarget(other.repo))));
  await run(Scm.fetch(repo, path));
  const plan = await run(Scm.pullPlan(repo));
  expect(plan.kind).toBe("ff");
  if (plan.kind !== "ff") return;
  const log = memoryLog();
  expect(await run(Scm.pullMove(repo, plan, log))).toEqual({ message: "Pulled 1 commit" });
  expect(out(path, "rev-parse", "HEAD")).toBe(out(other.path, "rev-parse", "HEAD"));
  expect(log.moves[0]?.reason).toBe("pull");
  expect((await run(Scm.pullPlan(repo))).kind).toBe("up-to-date");

  // Diverge.
  writeFileSync(join(path, "local.txt"), "l\n");
  await run(Scm.stage(repo, ["local.txt"]));
  await run(Scm.commit(repo, "local", 1));
  writeFileSync(join(other.path, "r.txt"), `r${n}\n`);
  await run(Scm.stage(other.repo, ["r.txt"]));
  await run(Scm.commit(other.repo, "r", 1));
  await run(Scm.push(other.repo, await run(Scm.pushTarget(other.repo))));
  await run(Scm.fetch(repo, path));
  expect(await refusal(Scm.pullPlan(repo))).toContain("Diverged: 1 ahead, 1 behind");
});

test("push refuses a branch whose upstream has another name (it would land on that branch)", async () => {
  const { path, repo } = project();
  const remoteMain = out(bare, "rev-parse", "main");
  git(path, "switch", "-q", "-c", `feature${n}`, "--track", "origin/main");
  writeFileSync(join(path, "f.txt"), "f\n");
  await run(Scm.stage(repo, ["f.txt"]));
  await run(Scm.commit(repo, "feature work", 1));
  expect(await refusal(Scm.push(repo, await run(Scm.pushTarget(repo))))).toContain("tracks origin/main, a branch of another name");
  expect(out(bare, "rev-parse", "main")).toBe(remoteMain);
});

test("push honours remote.pushDefault and branch.<b>.pushRemote (a fork set-up)", async () => {
  const { path, repo } = project();
  const fork = join(dir, `fork${n}.git`);
  git(dir, "clone", "-q", "--bare", bare, fork);
  git(path, "remote", "add", "fork", fork);
  git(path, "config", "remote.pushDefault", "fork");
  const upstreamMain = out(bare, "rev-parse", "main");
  writeFileSync(join(path, "fk.txt"), "f\n");
  await run(Scm.stage(repo, ["fk.txt"]));
  const rec = await run(Scm.commit(repo, "to the fork", 1));
  expect((await run(Scm.push(repo, await run(Scm.pushTarget(repo))))).message).toBe("Pushed main to fork");
  expect(out(fork, "rev-parse", "main")).toBe(rec.sha);
  expect(out(bare, "rev-parse", "main")).toBe(upstreamMain);
  // A feature tracking origin/main, with a push remote: pushed to its own name on that remote.
  git(path, "switch", "-q", "-c", `tri${n}`, "--track", "origin/main");
  git(path, "config", `branch.tri${n}.pushRemote`, "fork");
  writeFileSync(join(path, "tri.txt"), "t\n");
  await run(Scm.stage(repo, ["tri.txt"]));
  const tri = await run(Scm.commit(repo, "tri", 1));
  await run(Scm.push(repo, await run(Scm.pushTarget(repo))));
  expect(out(fork, "rev-parse", `tri${n}`)).toBe(tri.sha);
  expect(out(bare, "rev-parse", "main")).toBe(upstreamMain);
});

test("a discard that fails part-way still records what it changed", async () => {
  const { path, repo } = project();
  writeFileSync(join(path, "a.txt"), "edited\n");
  mkdirSync(join(path, "locked"));
  writeFileSync(join(path, "locked", "u.txt"), "u\n");
  // The file can't be moved or removed from a read-only folder: the Trash step fails.
  chmodSync(join(path, "locked"), 0o555);
  try {
    const s = await run(Scm.readStatus(repo));
    const recorded: Scm.DiscardedFile[][] = [];
    const exit = await Effect.runPromiseExit(
      Scm.discard(repo, ["a.txt", "locked/u.txt"], s.entries, (files) => Effect.sync(() => void recorded.push([...files]))),
    );
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("could not be moved to the Trash");
    // The tracked file was reverted, and the record holds it (and only what changed).
    expect(readFileSync(join(path, "a.txt"), "utf8")).not.toBe("edited\n");
    expect(recorded.map((r) => r.map((f) => f.path))).toEqual([["a.txt"]]);
    await run(Scm.undoDiscard(repo, recorded[0] ?? []));
    expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("edited\n");
  } finally {
    chmodSync(join(path, "locked"), 0o755);
  }
});

test("the owner's hooks keep their own pathspec globs", async () => {
  const { path, repo } = project();
  const hook = join(path, ".git", "hooks", "pre-commit");
  mkdirSync(join(path, ".git", "hooks"), { recursive: true });
  // Fails unless the glob matches the staged .txt file (it would not under literal pathspecs).
  writeFileSync(hook, "#!/bin/sh\ntest -n \"$(git diff --cached --name-only -- '*.txt')\" || { echo 'glob matched nothing' >&2; exit 1; }\n");
  chmodSync(hook, 0o755);
  writeFileSync(join(path, "a.txt"), `glob ${n}\n`);
  await run(Scm.stage(repo, ["a.txt"]));
  const rec = await run(Scm.commit(repo, "with hook", 1));
  expect(rec.sha).toBe(out(path, "rev-parse", "HEAD"));
});

test("pure helpers: line counts and DiffFile shapes", () => {
  const patch = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-a\n+b\n+c\n";
  expect(Scm.countLines(patch)).toEqual({ additions: 2, deletions: 1 });
  expect(Scm.toDiffFile("x", undefined, null, true)).toMatchObject({ kind: "too-large", patch: null });
  expect(Scm.toDiffFile("x", undefined, "diff --git a/x b/x\nBinary files a/x and b/x differ\n", false)).toMatchObject({
    kind: "binary",
  });
  expect(Scm.ownerText(`fatal: ${dir}/x failed\nhint: do y`, dir)).toBe("fatal: <repo>/x failed");
});

test("amend puts the staged changes into the last commit, keeps or replaces its message, and undoes; a pushed commit is refused", async () => {
  const { path, repo } = project();
  writeFileSync(join(path, "a.txt"), "two\n");
  git(path, "add", "a.txt");
  // The last commit is the remote's own: never rewritten.
  const pushed = out(path, "rev-parse", "HEAD");
  expect(await refusal(Scm.amend(repo, "", 1))).toContain("already pushed");
  expect(out(path, "rev-parse", "HEAD")).toBe(pushed);

  const first = await run(Scm.commit(repo, "Mine\n\nWhy", 1));
  expect(await refusal(Scm.amend(repo, " ", 0))).toContain("nothing-staged");
  writeFileSync(join(path, "b.txt"), "b\n");
  git(path, "add", "b.txt");
  const kept = await run(Scm.amend(repo, "", 1));
  expect(kept.parent).toBe(first.sha);
  expect(kept.subject).toBe("Mine");
  expect(out(path, "log", "-1", "--format=%B")).toBe("Mine\n\nWhy");
  expect(out(path, "rev-parse", "HEAD^")).toBe(pushed);
  expect(out(path, "show", "--format=", "--name-only", "HEAD").split("\n")).toEqual(["a.txt", "b.txt"]);
  // Only the message.
  const renamed = await run(Scm.amend(repo, "Ours", 0));
  expect(out(path, "log", "-1", "--format=%B")).toBe("Ours");
  expect(Scm.amendLabel(renamed.subject, renamed.ref)).toBe("Amend “Ours” on main");

  // Undone one by one: the commit it replaced comes back, the added file staged.
  await run(Scm.undoCommit(repo, renamed, NO_MOVE_LOG));
  await run(Scm.undoCommit(repo, kept, NO_MOVE_LOG));
  expect(out(path, "rev-parse", "HEAD")).toBe(first.sha);
  expect(out(path, "status", "--porcelain")).toBe("A  b.txt");
});
