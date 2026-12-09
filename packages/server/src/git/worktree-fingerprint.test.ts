import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, expect } from "vite-plus/test";
import { gitTest as test } from "../test-support/git-test.js";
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
  expect(await Effect.runPromise(changedFiles(newTree("z"), baseSha))).toEqual([]);
});

/** A fresh card worktree of the project, named `name`. */
const newTree = (name: string): string => {
  git(root, "worktree", "add", "-q", `.aftermath/worktrees/${name}`, "-b", `aftermath/${name}`);
  return join(root, ".aftermath", "worktrees", name);
};
const fingerprintOf = (dir: string) => Effect.runPromise(worktreeFingerprint(dir));
const changedOf = async (dir: string) => {
  const files = await Effect.runPromise(changedFiles(dir, baseSha));
  return new Map(files.map((f) => [f.path, f]));
};

test("a same-size rewrite of a file over 1 MB changes the fingerprint and its sha256", async () => {
  const dir = newTree("big");
  const size = 1024 * 1024 + 17;
  writeFileSync(join(dir, "big.txt"), Buffer.alloc(size, "a"));
  const before = await fingerprintOf(dir);
  const shaBefore = (await changedOf(dir)).get("big.txt")?.sha256;
  const rewritten = Buffer.alloc(size, "a");
  rewritten[size - 1] = "b".charCodeAt(0);
  writeFileSync(join(dir, "big.txt"), rewritten);
  const after = await fingerprintOf(dir);
  const shaAfter = (await changedOf(dir)).get("big.txt")?.sha256;
  expect(after.treeSha256).not.toBe(before.treeSha256);
  expect(shaAfter).toBe(createHash("sha256").update(rewritten).digest("hex"));
  expect(shaAfter).not.toBe(shaBefore);
});

test("a same-size rewrite of a binary untracked file changes the fingerprint and its sha256", async () => {
  const dir = newTree("bin");
  writeFileSync(join(dir, "blob.bin"), Buffer.from([0, 1, 2, 3, 0, 5]));
  const before = await fingerprintOf(dir);
  const shaBefore = (await changedOf(dir)).get("blob.bin")?.sha256;
  writeFileSync(join(dir, "blob.bin"), Buffer.from([0, 1, 2, 3, 0, 6]));
  const after = await fingerprintOf(dir);
  const shaAfter = (await changedOf(dir)).get("blob.bin")?.sha256;
  expect(after.treeSha256).not.toBe(before.treeSha256);
  expect(shaAfter).toBe(createHash("sha256").update(Buffer.from([0, 1, 2, 3, 0, 6])).digest("hex"));
  expect(shaAfter).not.toBe(shaBefore);
});

test("a non-ASCII path is reported as git spells it, committed or untracked", async () => {
  const dir = newTree("utf");
  mkdirSync(join(dir, "çalışma"));
  writeFileSync(join(dir, "çalışma", "ünlü.ts"), "export {};\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "utf");
  writeFileSync(join(dir, "çalışma", "şarkı.ts"), "x\n");
  const files = await changedOf(dir);
  expect(files.get("çalışma/ünlü.ts")).toEqual({
    path: "çalışma/ünlü.ts",
    sha256: sha256("export {};\n"),
    untracked: false,
  });
  expect(files.get("çalışma/şarkı.ts")).toEqual({ path: "çalışma/şarkı.ts", sha256: sha256("x\n"), untracked: true });
});

test("non-ASCII paths split across stdout chunks stay whole", async () => {
  const dir = newTree("many");
  mkdirSync(join(dir, "çalışma"));
  // ~250 KB of names that are almost all 2-byte characters, so git's stdout arrives in several
  // chunks and the chunk boundaries cut characters.
  const names = Array.from({ length: 3000 }, (_, i) => `çalışma/${"ş".repeat(36)}${i}ü.ts`);
  for (const name of names) writeFileSync(join(dir, name), "");
  const files = await changedOf(dir);
  expect([...files.keys()].sort()).toEqual([...names].sort());
  for (const f of files.values()) expect(f.sha256).toBe(sha256(""));
  await fingerprintOf(dir);
  // 3000 files written and hashed twice: seconds on a loaded machine (a full parallel run, a merge
  // check in its sandbox), so not the default 5 s; 30 s ran out in the merge queue's full parallel
  // run (132 files at once).
}, 120_000);

test("a symlink hashes its link text and is never followed", async () => {
  const dir = newTree("link");
  const outside = join(root, "outside.txt");
  writeFileSync(outside, "outside one\n");
  symlinkSync(outside, join(dir, "out-link"));
  const before = await fingerprintOf(dir);
  const sha = (await changedOf(dir)).get("out-link")?.sha256;
  expect(sha).toMatch(/^[0-9a-f]{64}$/);
  expect(sha).not.toBe(sha256("outside one\n"));
  // Editing the target is not a change of the worktree; pointing the link elsewhere is.
  writeFileSync(outside, "outside two\n");
  expect((await fingerprintOf(dir)).treeSha256).toBe(before.treeSha256);
  expect((await changedOf(dir)).get("out-link")?.sha256).toBe(sha);
  unlinkSync(join(dir, "out-link"));
  symlinkSync(join(root, "elsewhere.txt"), join(dir, "out-link"));
  expect((await fingerprintOf(dir)).treeSha256).not.toBe(before.treeSha256);
  expect((await changedOf(dir)).get("out-link")?.sha256).not.toBe(sha);
});

test("a path with a space and a newline is reported exactly", async () => {
  const dir = newTree("odd");
  const name = "a b\nc.txt";
  writeFileSync(join(dir, name), "odd\n");
  git(dir, "add", "--", name);
  git(dir, "commit", "-q", "-m", "odd");
  writeFileSync(join(dir, name), "odder\n");
  writeFileSync(join(dir, "new one\n.txt"), "n\n");
  const files = await changedOf(dir);
  expect(files.get(name)).toEqual({ path: name, sha256: sha256("odder\n"), untracked: false });
  expect(files.get("new one\n.txt")).toEqual({ path: "new one\n.txt", sha256: sha256("n\n"), untracked: true });
  const before = await fingerprintOf(dir);
  writeFileSync(join(dir, "new one\n.txt"), "m\n");
  expect((await fingerprintOf(dir)).treeSha256).not.toBe(before.treeSha256);
});

test("an unreadable untracked file fails closed", async () => {
  const dir = newTree("locked");
  const file = join(dir, "secret.txt");
  writeFileSync(file, "s\n");
  chmodSync(file, 0o000);
  try {
    await expect(fingerprintOf(dir)).rejects.toBeDefined();
    await expect(Effect.runPromise(changedFiles(dir, baseSha))).rejects.toBeDefined();
  } finally {
    chmodSync(file, 0o644);
  }
});

test("an untracked nested repository fails closed", async () => {
  const dir = newTree("nested");
  const inner = join(dir, "inner");
  mkdirSync(inner);
  git(inner, "init", "-q", "-b", "main");
  writeFileSync(join(inner, "f.txt"), "f\n");
  git(inner, "add", ".");
  git(inner, "commit", "-q", "-m", "inner");
  await expect(fingerprintOf(dir)).rejects.toBeDefined();
  await expect(Effect.runPromise(changedFiles(dir, baseSha))).rejects.toBeDefined();
});

test("uncommitted e2e/artifacts churn leaves it equal; a test or product edit beside it does not", async () => {
  const dir = newTree("artifacts");
  mkdirSync(join(dir, "e2e", "artifacts", "phase-1"), { recursive: true });
  mkdirSync(join(dir, "e2e", "artifacts", "phase-2"), { recursive: true });
  writeFileSync(join(dir, "e2e", "artifacts", "phase-1", "shot.png"), "png1");
  writeFileSync(join(dir, "e2e", "artifacts", "phase-2", "report.json"), "{}\n");
  writeFileSync(join(dir, "e2e", "x.spec.ts"), "spec\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "artifacts");
  const before = await fingerprintOf(dir);
  // What a partial e2e run leaves: one phase rewritten, another deleted, a new file.
  writeFileSync(join(dir, "e2e", "artifacts", "phase-1", "shot.png"), "png2");
  unlinkSync(join(dir, "e2e", "artifacts", "phase-2", "report.json"));
  mkdirSync(join(dir, "e2e", "artifacts", "phase-9"));
  writeFileSync(join(dir, "e2e", "artifacts", "phase-9", "new.json"), "{}\n");
  expect(await fingerprintOf(dir)).toEqual(before);
  // A real test file beside it still counts.
  writeFileSync(join(dir, "e2e", "x.spec.ts"), "spec 2\n");
  const spec = await fingerprintOf(dir);
  expect(spec.treeSha256).not.toBe(before.treeSha256);
  // A product file too.
  writeFileSync(join(dir, "p.ts"), "p\n");
  expect((await fingerprintOf(dir)).treeSha256).not.toBe(spec.treeSha256);
  // The changed-file list still shows the churn (the product-change check skips it by path).
  const files = await changedOf(dir);
  expect(files.has("e2e/artifacts/phase-1/shot.png")).toBe(true);
  expect(files.has("e2e/artifacts/phase-9/new.json")).toBe(true);
});
