import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, expect } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as GitRefMoves from "../db/git-ref-moves.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import { workingTreeDiff } from "../git/diff.js";
import { gitTest as test } from "../test-support/git-test.js";
import { baseOf } from "./review.js";

/*
 * GetDiff / GetDiffSummary's `base` (the side panel's Changes tab): a worktree chat diffs against
 * its branch point by default, and against HEAD of the same worktree when `head` is asked.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });
const out = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd }).toString().trim();

test("a worktree chat: the branch point by default, HEAD of its worktree with base head", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-base-")));
  dirs.push(dir);
  const repo = join(dir, "proj");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const baseSha = out(repo, "rev-parse", "HEAD");
  const worktree = join(repo, ".aftermath", "worktrees", "chat");
  git(repo, "worktree", "add", "-q", "-b", "aftermath/chat", worktree);
  // Committed on the worktree's branch, plus one file left uncommitted.
  writeFileSync(join(worktree, "committed.txt"), "c\n");
  git(worktree, "add", ".");
  git(worktree, "commit", "-q", "-m", "c");
  writeFileSync(join(worktree, "loose.txt"), "l\n");

  const dataDir = mkdtempSync(join(tmpdir(), "review-base-db-"));
  dirs.push(dataDir);
  await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: repo });
      yield* Threads.insert({ id: "th-1", projectId: project.id, title: "t", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" });
      yield* Worktrees.insert({
        id: "wt-1",
        projectId: project.id,
        cardId: null,
        threadId: "th-1",
        path: worktree,
        branch: "aftermath/chat",
        baseRef: "refs/heads/main",
        baseSha,
        baseDirty: false,
        state: "active",
        origin: "chat",
      });

      const branch = yield* baseOf("th-1", undefined);
      expect(branch.workdir).toBe(worktree);
      expect(branch.base.kind).toBe("branch-point");
      expect(yield* baseOf("th-1", "default")).toEqual(branch);
      const head = yield* baseOf("th-1", "head");
      expect(head).toEqual({ workdir: worktree, base: { kind: "head" } });

      const paths = (r: { state: string; files?: ReadonlyArray<{ path: string }> }) => (r.files ?? []).map((f) => f.path).sort();
      expect(paths(yield* workingTreeDiff(branch.workdir, branch.base, "full"))).toEqual(["committed.txt", "loose.txt"]);
      expect(paths(yield* workingTreeDiff(head.workdir, head.base, "full"))).toEqual(["loose.txt"]);
    }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped),
  );
});

/** `git diff --shortstat` as numbers (no insertions or deletions: 0). */
const shortstat = (cwd: string, range: string) => {
  const line = out(cwd, "diff", "--shortstat", range);
  const num = (re: RegExp) => Number(re.exec(line)?.[1] ?? 0);
  return { files: num(/(\d+) files? changed/), additions: num(/(\d+) insertions?/), deletions: num(/(\d+) deletions?/) };
};

test("a card that merged main counts only its own changes: the same as git diff main...branch", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-base-main-")));
  dirs.push(dir);
  const repo = join(dir, "proj");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, ".git", "info", "exclude"), ".aftermath/\n");
  writeFileSync(join(repo, "a.txt"), "a\n");
  // Docs main later deletes (the 2026-12-15 history cleanup).
  writeFileSync(join(repo, "docs.md"), Array.from({ length: 500 }, (_, i) => `line ${i}\n`).join(""));
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const baseSha = out(repo, "rev-parse", "HEAD");
  const worktree = join(repo, ".aftermath", "worktrees", "card");
  git(repo, "worktree", "add", "-q", "-b", "aftermath/card", worktree);
  // The card's own change: one file, three lines.
  writeFileSync(join(worktree, "card.txt"), "1\n2\n3\n");
  git(worktree, "add", ".");
  git(worktree, "commit", "-q", "-m", "card");
  // Main deletes the docs; the card merges main.
  git(repo, "rm", "-q", "docs.md");
  git(repo, "commit", "-q", "-m", "cleanup");
  const mainSha = out(repo, "rev-parse", "HEAD");
  git(worktree, "merge", "-q", "--no-edit", "main");

  const dataDir = mkdtempSync(join(tmpdir(), "review-base-main-db-"));
  dirs.push(dataDir);
  await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: repo });
      yield* Threads.insert({ id: "th-2", projectId: project.id, title: "t", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" });
      yield* Worktrees.insert({
        id: "wt-2",
        projectId: project.id,
        cardId: null,
        threadId: "th-2",
        path: worktree,
        branch: "aftermath/card",
        baseRef: "main",
        baseSha,
        baseDirty: false,
        state: "active",
        origin: "chat",
      });
      // The harness recorded main's move (a landing or sync), as it does for every main it moves.
      yield* GitRefMoves.record({ projectId: project.id, ref: "refs/heads/main", oldSha: baseSha, newSha: mainSha, reason: "sync" });

      const spec = yield* baseOf("th-2", undefined);
      expect(spec.base).toMatchObject({ kind: "branch-point", sha: mainSha });
      const summary = yield* workingTreeDiff(spec.workdir, spec.base, "summary");
      if (summary.state !== "ok") throw new Error(`diff ${summary.state}`);
      const { files, additions, deletions } = summary.totals;
      expect({ files, additions, deletions }).toEqual(shortstat(repo, "main...aftermath/card"));
      expect({ files, additions, deletions }).toEqual({ files: 1, additions: 3, deletions: 0 });
    }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped),
  );
});

test("no main move recorded: the card's branch point, as before", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "review-base-nomain-")));
  dirs.push(dir);
  const repo = join(dir, "proj");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  const baseSha = out(repo, "rev-parse", "HEAD");
  const worktree = join(repo, ".aftermath", "worktrees", "card");
  git(repo, "worktree", "add", "-q", "-b", "aftermath/card", worktree);
  const dataDir = mkdtempSync(join(tmpdir(), "review-base-nomain-db-"));
  dirs.push(dataDir);
  await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: repo });
      yield* Threads.insert({ id: "th-3", projectId: project.id, title: "t", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" });
      yield* Worktrees.insert({
        id: "wt-3",
        projectId: project.id,
        cardId: null,
        threadId: "th-3",
        path: worktree,
        branch: "aftermath/card",
        baseRef: "main",
        baseSha,
        baseDirty: false,
        state: "active",
        origin: "chat",
      });
      expect((yield* baseOf("th-3", undefined)).base).toMatchObject({ kind: "branch-point", sha: baseSha });
    }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped),
  );
});
