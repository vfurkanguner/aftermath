import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { changedFiles, worktreeFingerprint } from "./worktree.js";

/** Kanban agent pipeline (Task 4), C0 §4: the worktree fingerprint and the changed-file list. */

let root = "";
let tree = "";
let other = "";
let baseSha = "";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
  });
const fingerprint = () => Effect.runPromise(worktreeFingerprint(tree));
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-fp-")));
  git(root, "init", "-q", "-b", "main");
  for (const name of ["a.txt", "b.txt", "c.txt", "d.txt"]) writeFileSync(join(root, name), `${name}\n`);
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root }).toString().trim();
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/x", "-b", "aftermath/x");
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/y", "-b", "aftermath/y");
  tree = join(root, ".aftermath", "worktrees", "x");
  other = join(root, ".aftermath", "worktrees", "y");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

test("same tree, same fingerprint", async () => {
  const first = await fingerprint();
  expect(first.head).toMatch(/^[0-9a-f]{40,64}$/);
  expect(first.treeSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(await fingerprint()).toEqual(first);
});

test("an untracked file changes it", async () => {
  const before = await fingerprint();
  writeFileSync(join(tree, "new.txt"), "x");
  const after = await fingerprint();
  expect(after.head).toBe(before.head);
  expect(after.treeSha256).not.toBe(before.treeSha256);
});

test("editing an untracked file changes it", async () => {
  const before = await fingerprint();
  writeFileSync(join(tree, "new.txt"), "y");
  const after = await fingerprint();
  expect(after.treeSha256).not.toBe(before.treeSha256);
});

test("a modified tracked file changes it", async () => {
  const before = await fingerprint();
  writeFileSync(join(tree, "a.txt"), "two\n");
  const after = await fingerprint();
  expect(after.head).toBe(before.head);
  expect(after.treeSha256).not.toBe(before.treeSha256);
});

test("editing an already-modified file changes it", async () => {
  const before = await fingerprint();
  writeFileSync(join(tree, "a.txt"), "three\n");
  const after = await fingerprint();
  expect(after.head).toBe(before.head);
  expect(after.treeSha256).not.toBe(before.treeSha256);
});

test("no edit keeps it equal", async () => {
  const before = await fingerprint();
  expect(await fingerprint()).toEqual(before);
});

test("a commit changes head", async () => {
  const before = await fingerprint();
  git(tree, "commit", "-q", "--allow-empty", "-m", "e");
  const after = await fingerprint();
  expect(after.head).not.toBe(before.head);
});

test("a path that is not a worktree of the project fails", async () => {
  await expect(Effect.runPromise(worktreeFingerprint(join(root, "nope")))).rejects.toBeDefined();
});

test("changedFiles lists committed, unstaged, untracked, deleted and renamed files", async () => {
  writeFileSync(join(other, "a.txt"), "committed\n");
  git(other, "commit", "-q", "-am", "edit a");
  writeFileSync(join(other, "b.txt"), "unstaged\n");
  writeFileSync(join(other, "u.txt"), "untracked\n");
  unlinkSync(join(other, "c.txt"));
  git(other, "mv", "d.txt", "e.txt");

  const files = await Effect.runPromise(changedFiles(other, baseSha));
  const byPath = new Map(files.map((f) => [f.path, f]));
  expect([...byPath.keys()].sort()).toEqual(["a.txt", "b.txt", "c.txt", "d.txt", "e.txt", "u.txt"]);
  expect(byPath.get("a.txt")).toEqual({ path: "a.txt", sha256: sha256("committed\n"), untracked: false });
  expect(byPath.get("b.txt")).toEqual({ path: "b.txt", sha256: sha256("unstaged\n"), untracked: false });
  expect(byPath.get("u.txt")).toEqual({ path: "u.txt", sha256: sha256("untracked\n"), untracked: true });
  expect(byPath.get("c.txt")).toEqual({ path: "c.txt", sha256: null, untracked: false });
  expect(byPath.get("d.txt")).toEqual({ path: "d.txt", sha256: null, untracked: false });
  expect(byPath.get("e.txt")).toEqual({ path: "e.txt", sha256: sha256("d.txt\n"), untracked: false });
});

test("changedFiles of an unchanged worktree is empty", async () => {
  const fresh = join(root, ".aftermath", "worktrees", "z");
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/z", "-b", "aftermath/z");
  expect(await Effect.runPromise(changedFiles(fresh, baseSha))).toEqual([]);
});
