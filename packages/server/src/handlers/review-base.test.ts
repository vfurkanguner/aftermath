import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, expect } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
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
