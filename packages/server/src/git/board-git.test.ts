import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectGitStatus } from "@aftermath/contracts";
import { Effect } from "effect";
import { afterAll, beforeAll, expect } from "vite-plus/test";
import { gitTest as test } from "../test-support/git-test.js";
import type { GitRefMoveRow } from "../db/git-ref-moves.js";
import { boardGitLine, readBoardGit } from "./board-git.js";

let dir = "";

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

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-board-git-")));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const A = "a".repeat(40);
const B = "b".repeat(40);
const branch = (over: Partial<Extract<ProjectGitStatus, { state: "branch" }>> = {}): ProjectGitStatus => ({
  state: "branch",
  branch: "main",
  upstream: "origin/main",
  upstreamGone: false,
  remote: "origin",
  ahead: 0,
  behind: 0,
  diverged: false,
  dirty: 0,
  lastFetchAt: null,
  fetchError: null,
  ...over,
});
const move = (over: Partial<GitRefMoveRow> = {}): GitRefMoveRow => ({
  id: 1,
  projectId: "p",
  ref: "refs/heads/main",
  oldSha: A,
  newSha: B,
  reason: "sync",
  at: 0,
  ...over,
});
const heads = { ref: "refs/heads/main", head: B, upstream: B };
const line = (over: Partial<Parameters<typeof boardGitLine>[0]> = {}) =>
  boardGitLine({ status: branch(), heads, last: null, syncEnabled: true, fetchPaused: false, ...over });

test("boardGitLine: the note is why the checkout was not fast-forwarded, in the sync's words", () => {
  expect(line().note).toBeNull();
  expect(line({ status: branch({ behind: 1, dirty: 1 }) }).note).toBe("1 behind — local changes");
  expect(line({ status: branch({ ahead: 2, behind: 5, diverged: true }) }).note).toBe("diverged: 2 ahead, 5 behind");
  expect(line({ status: branch({ upstream: null }) }).note).toBe("not on its upstream branch");
  // Behind and clean: a sync is about to move it (no note), unless sync is off or was undone.
  expect(line({ status: branch({ behind: 1 }) }).note).toBeNull();
  expect(line({ status: branch({ behind: 1 }), syncEnabled: false }).note).toBe("sync is off");
  const undone = move({ reason: "undo", oldSha: B, newSha: A });
  expect(line({ status: branch({ behind: 1 }), heads: { ref: "refs/heads/main", head: A, upstream: B }, last: undone }).note).toBe(
    "last sync was undone",
  );
  expect(line({ fetchPaused: true }).fetchPaused).toBe(true);
});

test("boardGitLine: Undo is offered only while the branch still points where the last sync left it", () => {
  expect(line().canUndo).toBe(false);
  expect(line({ last: move() }).canUndo).toBe(true);
  // A dirty tree still offers it: the refusal says why.
  expect(line({ last: move(), status: branch({ dirty: 1 }) }).canUndo).toBe(true);
  expect(line({ last: move(), heads: { ...heads, head: A } }).canUndo).toBe(false);
  expect(line({ last: move(), heads: { ...heads, ref: "refs/heads/feature" } }).canUndo).toBe(false);
  expect(line({ last: move({ reason: "undo" }) }).canUndo).toBe(false);
  expect(line({ last: move(), heads: null }).canUndo).toBe(false);
});

test("boardGitLine: a card's update from main is offered for Undo while its branch still points at the merge", () => {
  const cardMove = move({ reason: "card-sync:c1", ref: "refs/heads/aftermath/c1", oldSha: A, newSha: B });
  expect(line({ last: cardMove, lastRefHead: B }).canUndo).toBe(true);
  expect(line({ last: cardMove, lastRefHead: A }).canUndo).toBe(false);
  expect(line({ last: cardMove, lastRefHead: null }).canUndo).toBe(false);
  // The checkout's own branch does not matter for a card's move.
  expect(line({ last: cardMove, lastRefHead: B, heads: null }).canUndo).toBe(true);
  // While that card runs, Undo would only be refused: not offered.
  expect(line({ last: cardMove, lastRefHead: B, lastCardLive: true }).canUndo).toBe(false);
});

test("boardGitLine: an undo of main keeps its note when a card's update from main is the newest move", () => {
  const undone = move({ reason: "undo", oldSha: B, newSha: A });
  const cardMove = move({ reason: "card-sync:c1", ref: "refs/heads/aftermath/c1", oldSha: A, newSha: B });
  const behind = { status: branch({ behind: 1 }), heads: { ref: "refs/heads/main", head: A, upstream: B } };
  expect(line({ ...behind, last: cardMove, lastOnHead: undone }).note).toBe("last sync was undone");
  expect(line({ ...behind, last: cardMove, lastOnHead: null }).note).toBeNull();
});

test("readBoardGit: the status line, and each card's base counted against HEAD (> 0 only)", async () => {
  const repo = join(dir, "r1");
  git(dir, "init", "-q", "-b", "main", repo);
  const base = commit(repo, "a.txt");
  const mid = commit(repo, "b.txt");
  commit(repo, "c.txt");
  writeFileSync(join(repo, "dirty.txt"), "x\n");
  const r = await Effect.runPromise(
    readBoardGit(repo, {
      last: null,
      syncEnabled: true,
      fetchPaused: false,
      bases: [
        { cardId: "old", baseSha: base },
        { cardId: "mid", baseSha: mid },
        { cardId: "now", baseSha: out(repo, "rev-parse", "HEAD") },
        { cardId: "bad", baseSha: "--output=/tmp/x" },
        { cardId: "gone", baseSha: "f".repeat(40) },
      ],
    }),
  );
  expect(r.git.status).toMatchObject({ state: "branch", branch: "main", upstream: null, dirty: 1 });
  expect(r.git.note).toBe("not on its upstream branch");
  expect([...r.baseBehind.entries()].sort()).toEqual([
    ["mid", 1],
    ["old", 2],
  ]);
});

test("readBoardGit: not a git checkout reads as no-git with no stale bases", async () => {
  const plain = join(dir, "plain");
  execFileSync("mkdir", ["-p", plain]);
  const r = await Effect.runPromise(
    readBoardGit(plain, { last: null, syncEnabled: true, fetchPaused: false, bases: [{ cardId: "x", baseSha: A }] }),
  );
  expect(r.git.status.state).toBe("no-git");
  expect(r.baseBehind.size).toBe(0);
});
