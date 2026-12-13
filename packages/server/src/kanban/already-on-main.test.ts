import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BugProof } from "@aftermath/contracts";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { checkBugTestOnMain, readAlreadyOnMain } from "../git/already-on-main.js";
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
      line: "Already on main in a33f38b4d, 51082cd75: moved to Done (not merged by this card)",
    });
    expect(alreadyOnMainOutcome(facts(), null, { kind: "none" })).toEqual({
      kind: "close",
      line: "Already on main: moved to Done (not merged by this card)",
    });
  });

  test("a net diff, no commits of its own, or unreadable git: nothing changes", () => {
    expect(alreadyOnMainOutcome(facts({ netEmpty: false }), null, { kind: "none" }).kind).toBe("no");
    expect(alreadyOnMainOutcome(facts({ ownCommits: 0 }), null, { kind: "none" }).kind).toBe("no");
    expect(alreadyOnMainOutcome(null, null, { kind: "none" }).kind).toBe("no");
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
      "Already on main in a1, a2, a3, a4, a5: moved to Done (not merged by this card)",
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

  gitTest("the regression test on main: missing, passing, failing", async () => {
    const p = project();
    write(p.path, "a.test.sh", "exit 0\n");
    git(p.path, "add", ".");
    git(p.path, "commit", "-qm", "fix with test");
    const f = await read(p);
    const check = (command: string, testFile = "a.test.sh") =>
      Effect.runPromise(checkBugTestOnMain({ root: p.root, worktreePath: p.path, facts: f!, proof: { ...proof, testFile, command } }));
    // Not on main yet.
    expect(await check("sh a.test.sh")).toEqual({ kind: "missing" });
    write(p.root, "a.test.sh", "exit 0\n");
    git(p.root, "add", ".");
    git(p.root, "commit", "-qm", "landed elsewhere");
    git(p.path, "merge", "-q", "--no-edit", "main");
    const onMain = await read(p);
    expect(onMain).toMatchObject({ netEmpty: true, treeIsMain: true });
    const run = (command: string) =>
      Effect.runPromise(checkBugTestOnMain({ root: p.root, worktreePath: p.path, facts: onMain!, proof: { ...proof, testFile: "a.test.sh", command } }));
    expect(await run("sh a.test.sh")).toEqual({ kind: "passed" });
    expect(await run("echo boom; exit 3")).toEqual({ kind: "failed", detail: "boom" });
    expect(await check("sh a.test.sh", "../x")).toMatchObject({ kind: "unchecked" });
  });
});
