import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isE2eSpecPath } from "@aftermath/contracts";
import { Effect } from "effect";
import { afterAll, beforeAll, expect } from "vite-plus/test";
import { gitTest as test } from "../test-support/git-test.js";
import { worktreeChangeTouches } from "./worktree.js";

/** A test run's "Test-writing turn" (auto): does the card's change already touch an e2e spec? */

let root = "";
let tree = "";
let base = "";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
const touches = () => Effect.runPromise(worktreeChangeTouches(tree, base, isE2eSpecPath));
const write = (rel: string, text: string) => {
  mkdirSync(join(tree, rel, ".."), { recursive: true });
  writeFileSync(join(tree, rel), text);
};

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-touch-")));
  git(root, "init", "-q", "-b", "main");
  mkdirSync(join(root, "e2e"));
  writeFileSync(join(root, "e2e", "old.spec.ts"), "test('a', () => {});\n");
  writeFileSync(join(root, "a.ts"), "one\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "init");
  base = git(root, "rev-parse", "HEAD").trim();
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/x", "-b", "aftermath/x");
  tree = join(root, ".aftermath", "worktrees", "x");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

test("e2e spec paths, at any depth of an e2e folder", () => {
  expect(isE2eSpecPath("e2e/phase-6.spec.ts")).toBe(true);
  expect(isE2eSpecPath("apps/web/e2e/flows/login.spec.tsx")).toBe(true);
  expect(isE2eSpecPath("e2e/helpers/board.ts")).toBe(false);
  expect(isE2eSpecPath("apps/web/src/x.spec.ts")).toBe(false);
  expect(isE2eSpecPath("e2e/artifacts/phase-6/report.json")).toBe(false);
});

test("a change with no spec: false; a committed source change does not count", async () => {
  expect(await touches()).toBe(false);
  write("a.ts", "two\n");
  git(tree, "commit", "-qam", "src");
  expect(await touches()).toBe(false);
});

test("an untracked new spec counts", async () => {
  write("e2e/new.spec.ts", "test('b', () => {});\n");
  expect(await touches()).toBe(true);
  rmSync(join(tree, "e2e", "new.spec.ts"));
  expect(await touches()).toBe(false);
});

test("an uncommitted edit to a spec counts, and so does a committed one", async () => {
  write("e2e/old.spec.ts", "test('a2', () => {});\n");
  expect(await touches()).toBe(true);
  git(tree, "commit", "-qam", "spec");
  expect(await touches()).toBe(true);
});

test("a path that is not a worktree of the project fails", async () => {
  await expect(Effect.runPromise(worktreeChangeTouches(join(root, "nope"), base, isE2eSpecPath))).rejects.toBeDefined();
});
