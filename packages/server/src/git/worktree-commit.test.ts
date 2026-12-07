import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit } from "effect";
import { afterAll, beforeAll, expect } from "vite-plus/test";
import { gitTest as test } from "../test-support/git-test.js";
import { sandboxSkip } from "../test-support/sandbox-skip.js";
import { changedFiles, commitWorktreeChanges, HARNESS_COMMITTER, uncommittedPaths, worktreeFingerprint } from "./worktree.js";

/** C0 §4 (Done means committed): the harness's commit of a card's uncommitted work. */

let root = "";
let baseSha = "";
let n = 0;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
  });
const out = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd }).toString().trim();
const MESSAGE = "feat: a card\n\nCommitted by Aftermath before Done.\n";

/** A fresh card worktree on `aftermath/<slug>` at the base. */
const card = () => {
  n += 1;
  const slug = `c${n}`;
  git(root, "worktree", "add", "-q", `.aftermath/worktrees/${slug}`, "-b", `aftermath/${slug}`, baseSha);
  return join(root, ".aftermath", "worktrees", slug);
};

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-commit-")));
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a.txt"), "a\n");
  writeFileSync(join(root, ".gitignore"), "ignored.log\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  baseSha = out(root, "rev-parse", "HEAD");
  // What `ensureExcluded` writes: the card's own `.aftermath/` output is never the card's change.
  writeFileSync(join(root, ".git", "info", "exclude"), "/.aftermath/\n");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a clean worktree has nothing uncommitted", async () => {
  expect(await Effect.runPromise(uncommittedPaths(card()))).toEqual([]);
});

test("uncommitted paths: modified, untracked, never ignored or the card's own output", async () => {
  const tree = card();
  writeFileSync(join(tree, "a.txt"), "changed\n");
  writeFileSync(join(tree, "new.txt"), "new\n");
  writeFileSync(join(tree, "ignored.log"), "noise\n");
  mkdirSync(join(tree, ".aftermath", "e2e"), { recursive: true });
  writeFileSync(join(tree, ".aftermath", "e2e", "report.txt"), "suite\n");
  expect([...(await Effect.runPromise(uncommittedPaths(tree)))].sort()).toEqual(["a.txt", "new.txt"]);
});

test("the commit takes exactly the uncommitted work, one commit on the card branch", async () => {
  const tree = card();
  writeFileSync(join(tree, "a.txt"), "changed\n");
  writeFileSync(join(tree, "new.txt"), "new\n");
  writeFileSync(join(tree, "ignored.log"), "noise\n");
  mkdirSync(join(tree, ".aftermath", "e2e"), { recursive: true });
  writeFileSync(join(tree, ".aftermath", "e2e", "report.txt"), "suite\n");
  const filesBefore = await Effect.runPromise(changedFiles(tree, baseSha));
  const head = await Effect.runPromise(commitWorktreeChanges(tree, MESSAGE));
  expect(head).toBe(out(tree, "rev-parse", "HEAD"));
  expect(out(tree, "rev-list", "--count", `${baseSha}..HEAD`)).toBe("1");
  expect(out(tree, "symbolic-ref", "HEAD")).toMatch(/^refs\/heads\/aftermath\/c\d+$/);
  expect(out(tree, "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual(["a.txt", "new.txt"]);
  expect(out(tree, "log", "-1", "--format=%B")).toBe(MESSAGE.trim());
  // Nothing left but what git ignores; the card's change list against its base is unchanged.
  expect(await Effect.runPromise(uncommittedPaths(tree))).toEqual([]);
  const filesAfter = await Effect.runPromise(changedFiles(tree, baseSha));
  expect(filesAfter.map((f) => [f.path, f.sha256])).toEqual(
    [...filesBefore].sort((x, y) => x.path.localeCompare(y.path)).map((f) => [f.path, f.sha256]),
  );
  // The fingerprint moves with HEAD (what the approval's re-save is for).
  const fp = await Effect.runPromise(worktreeFingerprint(tree));
  expect(fp.head).toBe(head);
});

test("a deleted tracked file is committed as a deletion", async () => {
  const tree = card();
  rmSync(join(tree, "a.txt"));
  await Effect.runPromise(commitWorktreeChanges(tree, MESSAGE));
  expect(out(tree, "show", "--name-status", "--format=", "HEAD")).toBe("D\ta.txt");
});

test("no hook runs", async () => {
  const tree = card();
  const hooks = join(root, ".git", "hooks");
  mkdirSync(hooks, { recursive: true });
  const marker = join(root, "hook-ran");
  writeFileSync(join(hooks, "pre-commit"), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
  try {
    writeFileSync(join(tree, "h.txt"), "h\n");
    await Effect.runPromise(commitWorktreeChanges(tree, MESSAGE));
    expect(out(tree, "rev-list", "--count", `${baseSha}..HEAD`)).toBe("1");
    expect(() => execFileSync("test", ["-e", marker])).toThrow();
  } finally {
    rmSync(join(hooks, "pre-commit"), { force: true });
  }
});

test("refused off the card's branch (a detached HEAD)", async () => {
  const tree = card();
  git(tree, "checkout", "-q", "--detach");
  writeFileSync(join(tree, "d.txt"), "d\n");
  const exit = await Effect.runPromiseExit(commitWorktreeChanges(tree, MESSAGE));
  expect(Exit.isFailure(exit)).toBe(true);
  expect(out(tree, "rev-parse", "HEAD")).toBe(baseSha);
});

test("refused with an untracked nested repository", async () => {
  const tree = card();
  mkdirSync(join(tree, "inner"));
  git(join(tree, "inner"), "init", "-q");
  writeFileSync(join(tree, "inner", "x.txt"), "x\n");
  const exit = await Effect.runPromiseExit(commitWorktreeChanges(tree, MESSAGE));
  expect(Exit.isFailure(exit)).toBe(true);
  expect(out(tree, "rev-parse", "HEAD")).toBe(baseSha);
});

// The `/usr/bin/git` shim spawns xcodebuild with a scratch HOME, which the merge queue's sandbox refuses.
const NO_IDENTITY = "a home with no git identity commits as the harness";
sandboxSkip(test, NO_IDENTITY, "the /usr/bin/git shim spawns xcodebuild with a scratch HOME, which the sandbox refuses")(NO_IDENTITY, async () => {
  const tree = card();
  writeFileSync(join(tree, "i.txt"), "i\n");
  const home = mkdtempSync(join(tmpdir(), "aftermath-home-"));
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = home;
  try {
    await Effect.runPromise(commitWorktreeChanges(tree, MESSAGE));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(home, { recursive: true, force: true });
  }
  // The repo itself sets no identity (the test's `git` passes it per call), so none was found.
  expect(out(tree, "log", "-1", "--format=%an <%ae>")).toBe(`${HARNESS_COMMITTER.name} <${HARNESS_COMMITTER.email}>`);
});

test("refused with an empty message", async () => {
  const tree = card();
  writeFileSync(join(tree, "e.txt"), "e\n");
  expect(Exit.isFailure(await Effect.runPromiseExit(commitWorktreeChanges(tree, "  ")))).toBe(true);
});

test("the commit never carries generated e2e output, staged or not; it stays in the tree", async () => {
  const tree = card();
  mkdirSync(join(tree, "e2e", "artifacts", "phase-1"), { recursive: true });
  writeFileSync(join(tree, "e2e", "artifacts", "phase-1", "keep.png"), "png\n");
  writeFileSync(join(tree, "e2e", "artifacts", "phase-1", "gone.json"), "{}\n");
  git(tree, "add", ".");
  git(tree, "commit", "-q", "-m", "artifacts");
  const before = out(tree, "rev-parse", "HEAD");
  // A test run's churn: one rewritten (and staged by an agent), one deleted, one new.
  writeFileSync(join(tree, "e2e", "artifacts", "phase-1", "keep.png"), "png 2\n");
  git(tree, "add", "e2e/artifacts/phase-1/keep.png");
  rmSync(join(tree, "e2e", "artifacts", "phase-1", "gone.json"));
  writeFileSync(join(tree, "e2e", "artifacts", "phase-1", "new.png"), "new\n");
  writeFileSync(join(tree, "work.ts"), "work\n");
  const head = await Effect.runPromise(commitWorktreeChanges(tree, MESSAGE));
  expect(out(tree, "diff", "--name-only", before, head)).toBe("work.ts");
  // The churn is left in the worktree, uncommitted.
  expect([...(await Effect.runPromise(uncommittedPaths(tree)))].sort()).toEqual([
    "e2e/artifacts/phase-1/gone.json",
    "e2e/artifacts/phase-1/keep.png",
    "e2e/artifacts/phase-1/new.png",
  ]);
});
