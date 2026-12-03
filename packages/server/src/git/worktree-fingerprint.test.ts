import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { worktreeFingerprint } from "./worktree.js";

/** Kanban agent pipeline (Task 4): the worktree fingerprint the review guard compares. */

let root = "";
let tree = "";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
  });
const fingerprint = () => Effect.runPromise(worktreeFingerprint(tree));

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-fp-")));
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a.txt"), "one\n");
  git(root, "add", "a.txt");
  git(root, "commit", "-q", "-m", "init");
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/x", "-b", "aftermath/x");
  tree = join(root, ".aftermath", "worktrees", "x");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

test("same tree, same fingerprint", async () => {
  const first = await fingerprint();
  expect(first.head).toMatch(/^[0-9a-f]{40,64}$/);
  expect(first.statusSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(await fingerprint()).toEqual(first);
});

test("an untracked file changes it", async () => {
  const before = await fingerprint();
  writeFileSync(join(tree, "new.txt"), "x");
  const after = await fingerprint();
  expect(after.head).toBe(before.head);
  expect(after.statusSha256).not.toBe(before.statusSha256);
});

test("a modified tracked file changes it", async () => {
  const before = await fingerprint();
  writeFileSync(join(tree, "a.txt"), "two\n");
  const after = await fingerprint();
  expect(after.head).toBe(before.head);
  expect(after.statusSha256).not.toBe(before.statusSha256);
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
