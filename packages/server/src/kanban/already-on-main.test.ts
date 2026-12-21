import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BugProof } from "@aftermath/contracts";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { type BugTestRunner, bugTestOfCheck, checkBugTestOnMain, readAlreadyOnMain } from "../git/already-on-main.js";
import { runCheck } from "./merge-checks.js";
import { gitTest } from "../test-support/git-test.js";
import {
  type AlreadyOnMainFacts,
  alreadyOnMainLine,
  alreadyOnMainOutcome,
  namedShas,
  needsBugTestCheck,
} from "./already-on-main.js";

/* Harness 2026-12-14: a card whose work is already on main closes as "already on main". */

const facts = (over: Partial<AlreadyOnMainFacts> = {}): AlreadyOnMainFacts => ({
  main: "main",
  mainSha: "a".repeat(40),
  netEmpty: true,
  ownCommits: 1,
  treeIsMain: true,
  commits: [],
  ...over,
});
const proof: BugProof = {
  testFile: "src/a.test.ts",
  testName: "a works",
  command: "npm test",
  failedBefore: "fail",
  passedAfter: "pass",
  recordedAt: "2026-12-14T00:00:00Z",
};

describe("alreadyOnMainOutcome (pure)", () => {
  test("no net diff and commits of its own: closes, naming main's commits", () => {
    expect(alreadyOnMainOutcome(facts({ commits: ["a33f38b4d", "51082cd75"] }), null, { kind: "none" })).toEqual({
      kind: "close",
      line: "Already on main in a33f38b4d, 51082cd75: closed as merged, no merge made",
    });
    expect(alreadyOnMainOutcome(facts(), null, { kind: "none" })).toEqual({
      kind: "close",
      line: "Already on main: closed as merged, no merge made",
    });
  });

  test("a net diff, no commits of its own, or unreadable git: nothing changes", () => {
    expect(alreadyOnMainOutcome(facts({ netEmpty: false }), null, { kind: "none" }).kind).toBe("no");
    expect(alreadyOnMainOutcome(facts({ ownCommits: 0 }), null, { kind: "none" }).kind).toBe("no");
    expect(alreadyOnMainOutcome(null, null, { kind: "none" }).kind).toBe("no");
  });

  test("AFT-605: the reviewer's approve on an empty diff closes a branch that adds nothing to main, own commits seen or not", () => {
    expect(alreadyOnMainOutcome(facts({ ownCommits: 0, commits: ["a33f38b4d"] }), null, { kind: "none" }, true)).toEqual({
      kind: "close",
      line: "Already on main in a33f38b4d: closed as merged, no merge made",
    });
    expect(alreadyOnMainOutcome(facts({ commits: [] }), null, { kind: "none" }, true).kind).toBe("close");
    // Still never with a net diff, or with git unreadable.
    expect(alreadyOnMainOutcome(facts({ ownCommits: 0, netEmpty: false }), null, { kind: "none" }, true).kind).toBe("no");
    expect(alreadyOnMainOutcome(null, null, { kind: "none" }, true).kind).toBe("no");
  });

  test("AFT-614: an approve on a branch with no commits of its own and no main commit named does not close it", () => {
    expect(alreadyOnMainOutcome(facts({ ownCommits: 0, commits: [] }), null, { kind: "none" }, true).kind).toBe("no");
  });

  test("a bug's recorded test: closes only when it passes on main, else the owner is told", () => {
    expect(alreadyOnMainOutcome(facts(), proof, { kind: "passed" }).kind).toBe("close");
    const missing = alreadyOnMainOutcome(facts(), proof, { kind: "missing" });
    expect(missing.kind).toBe("owner");
    expect(missing.kind === "owner" && missing.message).toContain("src/a.test.ts (a works) is not on main");
    const failed = alreadyOnMainOutcome(facts(), proof, { kind: "failed", detail: "1 failed" });
    expect(failed.kind === "owner" && failed.message).toContain("fails on main: 1 failed");
    const unchecked = alreadyOnMainOutcome(facts(), proof, { kind: "unchecked", why: "timed out" });
    expect(unchecked.kind === "owner" && unchecked.message).toContain("could not be checked on main: timed out");
    expect(unchecked.kind === "owner" && unchecked.line).toBe("Already on main, but its regression test did not hold there → waiting for the owner");
  });

  test("only a bug with a recorded test needs the check", () => {
    expect(needsBugTestCheck("bug", proof)).toBe(true);
    expect(needsBugTestCheck("bug", null)).toBe(false);
    expect(needsBugTestCheck("feature", proof)).toBe(false);
    expect(needsBugTestCheck(null, proof)).toBe(false);
  });

  test("namedShas: sha-looking words, each once, never plain words or numbers", () => {
    expect(namedShas(["Landed via a33f38b4d / 51082cd75; see A33F38B4D again", "deadbeef is not, 12345678 is not, abcdefab not"])).toEqual([
      "a33f38b4d",
      "51082cd75",
    ]);
    expect(namedShas(["a1b2c3d4 e5f6a7b8"], 1)).toEqual(["a1b2c3d4"]);
  });

  test("the line names at most five commits", () => {
    expect(alreadyOnMainLine("main", ["a1", "a2", "a3", "a4", "a5", "a6"])).toBe(
      "Already on main in a1, a2, a3, a4, a5: closed as merged, no merge made",
    );
  });
});

describe("readAlreadyOnMain / checkBugTestOnMain (git)", () => {
  let dir = "";
  let n = 0;
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "already-on-main-git-")));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  const write = (cwd: string, file: string, text: string) => {
    mkdirSync(join(cwd, file, ".."), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  /** A project on main and a card worktree made from it. */
  const project = () => {
    n += 1;
    const root = join(dir, `p${n}`);
    mkdirSync(root);
    git(root, "init", "-q", "-b", "main");
    write(root, "app.ts", "export const a = 1;\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "base");
    writeFileSync(join(root, ".git", "info", "exclude"), ".aftermath/\n");
    git(root, "worktree", "add", "-q", ".aftermath/worktrees/t", "-b", "aftermath/t");
    return { root, path: join(root, ".aftermath", "worktrees", "t") };
  };
  const read = (p: { root: string; path: string }, named: string[] = []) =>
    Effect.runPromise(readAlreadyOnMain({ root: p.root, worktreePath: p.path, baseRef: "main", named }));

  gitTest("the same fix landed on main through another commit: no net diff, the named main commit found", async () => {
    const p = project();
    write(p.path, "app.ts", "export const a = 2;\n");
    git(p.path, "commit", "-qam", "fix");
    const own = git(p.path, "rev-parse", "HEAD");
    write(p.root, "app.ts", "export const a = 2;\n");
    git(p.root, "commit", "-qam", "other card: fix");
    const mainFix = git(p.root, "rev-parse", "HEAD");
    const f = await read(p, [mainFix.slice(0, 10), own.slice(0, 10), "abcdef1"]);
    expect(f).toMatchObject({ main: "main", netEmpty: true, ownCommits: 1, treeIsMain: true, commits: [mainFix.slice(0, 9)] });
    // Main merged in (as the update from main does): still nothing to add.
    git(p.path, "merge", "-q", "--no-edit", "main");
    expect(await read(p)).toMatchObject({ netEmpty: true, treeIsMain: true });
  });

  gitTest("a change main lacks, uncommitted work, or no commits of its own: not already on main", async () => {
    const p = project();
    expect(await read(p)).toMatchObject({ netEmpty: true, ownCommits: 0 });
    write(p.path, "app.ts", "export const a = 3;\n");
    expect(await read(p)).toMatchObject({ netEmpty: false });
    git(p.path, "commit", "-qam", "own change");
    expect(await read(p)).toMatchObject({ netEmpty: false, ownCommits: 1 });
  });

  gitTest("AFT-614: a branch with no commits of its own naming its base sha names no main work; a later main commit counts", async () => {
    const p = project();
    const base = git(p.path, "rev-parse", "HEAD");
    const f = await read(p, [base.slice(0, 10)]);
    expect(f).toMatchObject({ netEmpty: true, ownCommits: 0, commits: [] });
    expect(alreadyOnMainOutcome(f, null, { kind: "none" }, true).kind).toBe("no");
    write(p.root, "app.ts", "export const a = 9;\n");
    git(p.root, "commit", "-qam", "landed elsewhere");
    const landed = git(p.root, "rev-parse", "HEAD");
    expect(await read(p, [base.slice(0, 10), landed.slice(0, 10)])).toMatchObject({ ownCommits: 0, commits: [landed.slice(0, 9)] });
  });

  gitTest("AFT-614: the review's update from main merges the landed commit in: naming it still closes, naming the base does not", async () => {
    const p = project();
    const base = git(p.path, "rev-parse", "HEAD");
    write(p.root, "app.ts", "export const a = 9;\n");
    git(p.root, "commit", "-qam", "another card: the work");
    const landed = git(p.root, "rev-parse", "HEAD");
    // As `updateCardFromMain` does before a review run: a two-parent merge even with nothing of its own.
    git(p.path, "merge", "-q", "--no-ff", "--no-edit", "main");
    const f = await read(p, [base.slice(0, 10), landed.slice(0, 10)]);
    expect(f).toMatchObject({ netEmpty: true, ownCommits: 0, commits: [landed.slice(0, 9)] });
    expect(alreadyOnMainOutcome(f, null, { kind: "none" }, true)).toEqual({
      kind: "close",
      line: `Already on main in ${landed.slice(0, 9)}: closed as merged, no merge made`,
    });
    const onlyBase = await read(p, [base.slice(0, 10)]);
    expect(onlyBase).toMatchObject({ ownCommits: 0, commits: [] });
    expect(alreadyOnMainOutcome(onlyBase, null, { kind: "none" }, true).kind).toBe("no");
  });

  gitTest("AFT-583: a branch rebased onto main and then fast-forwarded by hand still counts its own commit", async () => {
    const p = project();
    write(p.path, "feature.ts", "export const f = 1;\n");
    git(p.path, "add", ".");
    git(p.path, "commit", "-qm", "card feature");
    write(p.root, "other.ts", "export const o = 2;\n");
    git(p.root, "add", ".");
    git(p.root, "commit", "-qm", "main moved");
    // Rebase the card branch onto main, then fast-forward main onto the rebased branch.
    git(p.path, "rebase", "-q", "main");
    const rebased = git(p.path, "rev-parse", "HEAD");
    git(p.root, "merge", "-q", "--ff-only", rebased);
    const f = await read(p);
    expect(f).toMatchObject({ netEmpty: true, ownCommits: 1 });
    expect(alreadyOnMainOutcome(f, null, { kind: "none" }).kind).toBe("close");
  });

  gitTest("the regression test on main: missing, passing, failing, and only ever through the sandboxed runner", async () => {
    const p = project();
    write(p.path, "a.test.sh", "exit 0\n");
    git(p.path, "add", ".");
    git(p.path, "commit", "-qm", "fix with test");
    const f = await read(p);
    /** The engine's runner is `runCheck` under `harnessSandbox`; here `runCheck` with no policy (its test seam), same safe env. */
    const ran: string[] = [];
    const runner: BugTestRunner = (cwd, command, timeoutMs) => {
      ran.push(command);
      return runCheck({ cwd, command, sandbox: null, timeoutMs });
    };
    const check = (command: string, testFile = "a.test.sh", facts = f!, run: BugTestRunner = runner) =>
      Effect.runPromise(checkBugTestOnMain({ root: p.root, worktreePath: p.path, facts, proof: { ...proof, testFile, command }, run }));
    // Not on main yet: nothing runs.
    expect(await check("sh a.test.sh")).toEqual({ kind: "missing" });
    expect(await check("sh a.test.sh", "../x")).toMatchObject({ kind: "unchecked" });
    expect(ran).toEqual([]);
    write(p.root, "a.test.sh", "exit 0\n");
    git(p.root, "add", ".");
    git(p.root, "commit", "-qm", "landed elsewhere");
    git(p.path, "merge", "-q", "--no-edit", "main");
    const onMain = await read(p);
    expect(onMain).toMatchObject({ netEmpty: true, treeIsMain: true });
    expect(await check("sh a.test.sh", "a.test.sh", onMain!)).toEqual({ kind: "passed" });
    expect(await check("echo boom; exit 3", "a.test.sh", onMain!)).toEqual({ kind: "failed", detail: "boom" });
    // Review 2026-12-14: the agent's command never sees the harness's own env (credentials).
    process.env.AFTERMATH_ALREADY_ON_MAIN_SECRET = "s3cret";
    try {
      expect(await check('test -z "$AFTERMATH_ALREADY_ON_MAIN_SECRET"', "a.test.sh", onMain!)).toEqual({ kind: "passed" });
    } finally {
      delete process.env.AFTERMATH_ALREADY_ON_MAIN_SECRET;
    }
    // No sandbox could be built: the command does not run, the owner is told.
    expect(await check("sh a.test.sh", "a.test.sh", onMain!, () => Effect.succeed(null))).toEqual({
      kind: "unchecked",
      why: "no sandbox could be built to run it",
    });
  });
});

describe("bugTestOfCheck (pure)", () => {
  test("a check's outcome as the bug test's result", () => {
    expect(bugTestOfCheck({ kind: "passed" }, 1000)).toEqual({ kind: "passed" });
    expect(bugTestOfCheck({ kind: "failed", exitCode: 1, tail: "", timedOut: false }, 1000)).toEqual({ kind: "failed", detail: "exit code 1" });
    expect(bugTestOfCheck({ kind: "failed", exitCode: null, tail: "x", timedOut: true }, 2000)).toEqual({ kind: "unchecked", why: "the command ran past 2 s" });
    expect(bugTestOfCheck(null, 1000).kind).toBe("unchecked");
  });
});
