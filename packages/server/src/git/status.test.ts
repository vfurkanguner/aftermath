import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, expect } from "vite-plus/test";
import { gitTest as test } from "../test-support/git-test.js";
import { resetFetchRecords } from "./remote.js";
import { parseAheadBehind, parseStatusCount, projectGitStatus, statusCounter } from "./status.js";

/** C2 §2: a project checkout's git status, from local reads only. */

let dir = "";
let bare = "";
let seed = "";
let n = 0;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
  });
const out = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd }).toString().trim();
const commit = (cwd: string, name: string) => {
  writeFileSync(join(cwd, name), `${name}\n`);
  git(cwd, "add", name);
  git(cwd, "commit", "-q", "-m", name);
  return out(cwd, "rev-parse", "HEAD");
};
const project = () => {
  n += 1;
  const path = join(dir, `p${n}`);
  git(dir, "clone", "-q", bare, path);
  return path;
};
const status = (root: string) => Effect.runPromise(projectGitStatus(root));

beforeAll(() => {
  resetFetchRecords();
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-status-")));
  bare = join(dir, "remote.git");
  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  seed = join(dir, "seed");
  git(dir, "clone", "-q", bare, seed);
  git(seed, "checkout", "-q", "-b", "main");
  commit(seed, "a.txt");
  git(seed, "push", "-q", "origin", "main");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("parseAheadBehind", () => {
  expect(parseAheadBehind("2\t5\n")).toEqual({ ahead: 2, behind: 5 });
  expect(parseAheadBehind("0\t0")).toEqual({ ahead: 0, behind: 0 });
  expect(parseAheadBehind("")).toEqual({ ahead: 0, behind: 0 });
  expect(parseAheadBehind("fatal: no upstream")).toEqual({ ahead: 0, behind: 0 });
});

test("parseStatusCount: entries, rename sources skipped, .aftermath never counted", () => {
  expect(parseStatusCount(Buffer.from(""))).toBe(0);
  expect(parseStatusCount(Buffer.from(" M a.txt\0?? new.txt\0"))).toBe(2);
  expect(parseStatusCount(Buffer.from("R  new.txt\0old.txt\0 D gone.txt\0"))).toBe(2);
  expect(parseStatusCount(Buffer.from("?? .aftermath/\0?? .aftermath/worktrees/x\0 M b\0"))).toBe(1);
  // A record split across chunks counts once.
  const c = statusCounter();
  c.push(Buffer.from(" M a.t"));
  c.push(Buffer.from("xt\0?? n"));
  c.push(Buffer.from("ew\0"));
  expect(c.total()).toBe(2);
});

test("a clean clone: branch, upstream, 0/0, clean", async () => {
  const p = project();
  expect(await status(p)).toMatchObject({
    state: "branch",
    branch: "main",
    upstream: "origin/main",
    remote: "origin",
    ahead: 0,
    behind: 0,
    diverged: false,
    dirty: 0,
    fetchError: null,
  });
});

test("ahead, behind, diverged and dirty", async () => {
  const p = project();
  commit(seed, `s${n}.txt`);
  git(seed, "push", "-q", "origin", "main");
  git(p, "fetch", "-q");
  expect(await status(p)).toMatchObject({ ahead: 0, behind: 1, diverged: false });
  commit(p, "mine.txt");
  expect(await status(p)).toMatchObject({ ahead: 1, behind: 1, diverged: true });
  writeFileSync(join(p, "a.txt"), "changed\n");
  writeFileSync(join(p, "untracked.txt"), "u\n");
  mkdirSync(join(p, ".aftermath", "worktrees"), { recursive: true });
  writeFileSync(join(p, ".aftermath", "worktrees", "x"), "card\n");
  expect(await status(p)).toMatchObject({ dirty: 2 });
});

test("a feature branch without an upstream: upstream and remote null", async () => {
  const p = project();
  git(p, "checkout", "-q", "-b", "feature");
  expect(await status(p)).toMatchObject({
    state: "branch",
    branch: "feature",
    upstream: null,
    upstreamGone: false,
    remote: null,
    ahead: 0,
    behind: 0,
  });
});

test("an upstream whose ref is gone: upstream null, upstreamGone", async () => {
  const p = project();
  expect(await status(p)).toMatchObject({ upstream: "origin/main", upstreamGone: false });
  git(p, "update-ref", "-d", "refs/remotes/origin/main");
  expect(await status(p)).toMatchObject({ state: "branch", upstream: null, upstreamGone: true, remote: "origin" });
});

test("a local-branch upstream: remote '.'", async () => {
  const p = project();
  git(p, "checkout", "-q", "-b", "side", "--track", "main");
  expect(await status(p)).toMatchObject({ state: "branch", upstream: "main", remote: "." });
});

test("detached HEAD: the sha, no upstream lookup", async () => {
  const p = project();
  const sha = out(p, "rev-parse", "HEAD");
  git(p, "checkout", "-q", "--detach");
  expect(await status(p)).toEqual({ state: "detached", sha, dirty: 0 });
});

test("unborn HEAD: no commits", async () => {
  const p = join(dir, "unborn");
  mkdirSync(p);
  git(p, "init", "-q", "-b", "trunk");
  writeFileSync(join(p, "x"), "x\n");
  expect(await status(p)).toEqual({ state: "unborn", branch: "trunk", dirty: 1 });
});

test("not a repo, a missing folder: no-git", async () => {
  const plain = join(dir, "plain");
  mkdirSync(plain);
  expect(await status(plain)).toEqual({ state: "no-git" });
  expect(await status(join(dir, "missing"))).toEqual({ state: "no-git" });
});

test("a root that is itself a linked worktree: unsafe-repo, no git run", async () => {
  const p = project();
  const linked = join(dir, `linked-${n}`);
  git(p, "worktree", "add", "-q", linked, "-b", `linked-${n}`);
  // AFT-615: the status carries the failed check's detail (the Git page and a skipped sync show it).
  const got = await status(linked);
  expect(got.state).toBe("unsafe-repo");
  expect(got.state === "unsafe-repo" && typeof got.detail === "string" && got.detail.length > 0).toBe(true);
});
