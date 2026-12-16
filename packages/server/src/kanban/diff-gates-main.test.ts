import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, expect } from "vite-plus/test";
import { gatesBase } from "../git/worktree.js";
import { gitTest as test } from "../test-support/git-test.js";
import { checkDiffGates, DIFF_GATES_UNREAD_COPY, readDiffGates, withoutAcceptedRuleFiles } from "./diff-gates.js";
import { ruleFileCopy } from "./pipeline.js";

/**
 * Harness 2026-12-15: the gates judge only what the card itself changed. Files that reached the
 * card's branch by merging main (workflows the owner committed there) are main's, not the card's;
 * a recorded base that a history rewrite dropped falls back to the merge base with main.
 */

// Built at run time, so this file never holds a string the scanner would flag.
const ghp = "ghp" + "_" + "a1B2c3D4e5".repeat(3) + "f6G7h8";

let root = "";
let tree = "";
let baseSha = "";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
  });
const head = (cwd: string) => execFileSync("git", ["rev-parse", "HEAD"], { cwd }).toString().trim();
const write = (dir: string, rel: string, text: string) => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const commitAll = (dir: string, message: string) => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
};

/**
 * Main gains three workflows and a secret after the card branched; the card then merges main.
 * Returns main's commit, standing for the newest main commit the harness recorded
 * (`git_ref_moves`: a later landing or sync).
 */
const mainMovesOnAndCardMergesIt = () => {
  write(root, ".github/workflows/deploy-auth-worker.yml", "on: push\n");
  write(root, ".github/workflows/release-mac.yml", "on: push\n");
  write(root, ".github/workflows/deploy-landing.yml", "on: push\n");
  write(root, "ops/keys.txt", `token=${ghp}\n`);
  commitAll(root, "owner: workflows");
  git(tree, "merge", "-q", "--no-edit", "main");
  return head(root);
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-gates-main-")));
  git(root, "init", "-q", "-b", "main");
  // The card's worktree lives inside the root checkout, as in the app: never part of main's commits.
  writeFileSync(join(root, ".git", "info", "exclude"), ".aftermath/\n");
  write(root, "README.md", "hello\n");
  commitAll(root, "init");
  baseSha = head(root);
  git(root, "worktree", "add", "-q", ".aftermath/worktrees/x", "-b", "aftermath/x");
  tree = join(root, ".aftermath", "worktrees", "x");
  // The card's own change, made before main moved on.
  write(tree, "src/a.ts", "export const a = 1;\n");
  commitAll(tree, "card: a");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test("a card that merged main, with .github only on main's side, passes the gates", async () => {
  const recorded = mainMovesOnAndCardMergesIt();
  write(tree, "src/b.ts", "export const b = 2;\n");
  commitAll(tree, "card: b");
  const got = await Effect.runPromise(checkDiffGates(tree, baseSha, recorded));
  expect(got).toEqual({ ruleFiles: [], ruleFileStates: [], secrets: [] });
});

test("a card that edits a .github file itself, after merging main, is still held", async () => {
  const recorded = mainMovesOnAndCardMergesIt();
  write(tree, ".github/workflows/release-mac.yml", "on: push\njobs: {}\n");
  write(tree, ".github/workflows/card.yml", "on: push\n");
  write(tree, "src/c.ts", `export const t = "${ghp}";\n`);
  commitAll(tree, "card: workflows");
  const got = await Effect.runPromise(checkDiffGates(tree, baseSha, recorded));
  expect(got.ruleFiles).toEqual([".github/workflows/card.yml", ".github/workflows/release-mac.yml"]);
  expect(got.secrets.map((s) => s.file)).toEqual(["src/c.ts"]);
});

// Review finding 1: the live `refs/heads/main` is writable to a card turn; the gates never read it.
test("a card that moves refs/heads/main onto its own commits is still held", async () => {
  const recorded = mainMovesOnAndCardMergesIt();
  write(tree, ".github/workflows/card.yml", "on: push\n");
  write(tree, "src/c.ts", `export const t = "${ghp}";\n`);
  commitAll(tree, "card: workflow");
  git(tree, "update-ref", "refs/heads/main", "HEAD");
  const got = await Effect.runPromise(checkDiffGates(tree, baseSha, recorded));
  expect(got.ruleFiles).toEqual([".github/workflows/card.yml"]);
  expect(got.secrets.map((s) => s.file)).toEqual(["src/c.ts"]);
  // With nothing recorded for main, the gates judge from the card's base: still held.
  expect((await Effect.runPromise(checkDiffGates(tree, baseSha, null))).ruleFiles).toContain(".github/workflows/card.yml");
});

test("main's commits the harness never recorded still count (fail closed)", async () => {
  const recorded = head(root);
  mainMovesOnAndCardMergesIt();
  // The recorded main is older than what the card merged: the merge base stops there.
  expect(await Effect.runPromise(gatesBase(tree, baseSha, recorded))).toBe(baseSha);
  expect((await Effect.runPromise(checkDiffGates(tree, baseSha, recorded))).ruleFiles).toHaveLength(3);
});

test("a card that never merged main is judged from its base, as before", async () => {
  write(tree, ".github/workflows/card.yml", "on: push\n");
  commitAll(tree, "card: workflow");
  // Main moves on without the card merging it: nothing of main's is on the branch.
  write(root, ".github/workflows/release-mac.yml", "on: push\n");
  commitAll(root, "owner: workflow");
  const recorded = head(root);
  expect(await Effect.runPromise(gatesBase(tree, baseSha, recorded))).toBe(baseSha);
  expect((await Effect.runPromise(checkDiffGates(tree, baseSha, recorded))).ruleFiles).toEqual([".github/workflows/card.yml"]);
});

test("a recorded base that no longer exists falls back to the merge base with main", async () => {
  const recorded = mainMovesOnAndCardMergesIt();
  write(tree, ".github/workflows/card.yml", "on: push\n");
  commitAll(tree, "card: workflow");
  const gone = "0123456789abcdef0123456789abcdef01234567";
  expect(await Effect.runPromise(gatesBase(tree, gone, recorded))).toBe(recorded);
  const got = await Effect.runPromise(readDiffGates(tree, gone, recorded));
  expect(got).toEqual({
    ruleFiles: [".github/workflows/card.yml"],
    ruleFileStates: [expect.objectContaining({ path: ".github/workflows/card.yml" })],
    secrets: [],
  });
  // Neither a recorded base nor a recorded main (none, or gone too): the gates fail closed.
  expect(await Effect.runPromise(readDiffGates(tree, gone, null))).toEqual({ unread: DIFF_GATES_UNREAD_COPY });
  expect(await Effect.runPromise(readDiffGates(tree, gone, gone))).toEqual({ unread: DIFF_GATES_UNREAD_COPY });
});

// Follow-up finding f4166915e: the gate still holds main's unrecorded commits, and says why.
test("rule files main changed in commits the harness never recorded are named for the owner", async () => {
  const recorded = head(root);
  mainMovesOnAndCardMergesIt();
  write(tree, ".github/workflows/card.yml", "on: push\n");
  commitAll(tree, "card: workflow");
  const got = await Effect.runPromise(readDiffGates(tree, baseSha, recorded, "main"));
  if ("unread" in got) throw new Error(got.unread);
  expect(got.ruleFiles).toHaveLength(4);
  // The card's own workflow is not main's: only main's three are named.
  expect(got.unrecordedMain).toEqual([
    ".github/workflows/deploy-auth-worker.yml",
    ".github/workflows/deploy-landing.yml",
    ".github/workflows/release-mac.yml",
  ]);
  const copy = ruleFileCopy(got.ruleFiles, got.unrecordedMain);
  expect(copy).toContain("also changed on main in commits Aftermath has not recorded");
  // Review finding: a card can move main, so the words send the owner to main's log, never vouch.
  expect(copy).toContain("check main's log for who changed them before letting them through");
  expect(copy).not.toMatch(/: let them through/);
  // Once main is recorded, those files leave the gates and nothing unrecorded is left to name.
  const later = await Effect.runPromise(readDiffGates(tree, baseSha, head(root), "refs/heads/main"));
  expect(later).toEqual({
    ruleFiles: [".github/workflows/card.yml"],
    ruleFileStates: [expect.objectContaining({ path: ".github/workflows/card.yml" })],
    secrets: [],
  });
  // Owner-accepted files drop out of the hint with the rule files.
  const accepted = withoutAcceptedRuleFiles(
    got,
    got.ruleFileStates.filter((f) => f.path.endsWith("release-mac.yml")),
  );
  expect(accepted.unrecordedMain).toEqual([".github/workflows/deploy-auth-worker.yml", ".github/workflows/deploy-landing.yml"]);
  expect(ruleFileCopy([".github/workflows/card.yml"])).not.toContain("main");
});
