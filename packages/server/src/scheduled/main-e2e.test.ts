import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, expect } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import { gitTest } from "../test-support/git-test.js";
import { makeMainE2e, NIGHTLY_DIR } from "./main-e2e.js";

/*
 * The nightly's git (2026-12-10): main's head, the merges into it since the last green sha, and the
 * suite in a fresh detached worktree of main's head that is removed after the run.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd }).toString().trim();

gitTest("main's head, the merges since the last green sha, and a fresh worktree of main removed after the suite", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "main-e2e-")));
  dirs.push(root);
  const repo = join(root, "repo");
  git(root, "init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "a.txt"), "1");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "first");
  const green = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "-b", "feature");
  writeFileSync(join(repo, "b.txt"), "2");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "feature work");
  git(repo, "checkout", "-q", "main");
  git(repo, "merge", "-q", "--no-ff", "-m", "Merge feature: badges", "feature");
  writeFileSync(join(repo, "c.txt"), "3");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "direct commit");
  const head = git(repo, "rev-parse", "HEAD");
  // The checkout may sit on another branch: main is read by name.
  git(repo, "checkout", "-q", "feature");

  await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      const project = yield* Projects.insertOrGet({ name: "repo", path: repo });
      const seen: Array<{ dir: string; head: string; file: string }> = [];
      const seams = makeMainE2e({
        db,
        runMainSuite: (p) =>
          Effect.sync(() => {
            seen.push({ dir: p.dir, head: git(p.dir, "rev-parse", "HEAD"), file: readFileSync(join(p.dir, "c.txt"), "utf8") });
            return { kind: "passed", report: { passed: 1, failed: 0, durationMs: 1, failures: [] } } as const;
          }),
      });
      expect(yield* seams.head(project.id)).toEqual({ sha: head, branch: "main" });
      const merges = yield* seams.merges(project.id, green, head);
      expect(merges.map((m) => m.subject)).toEqual(["Merge feature: badges"]);
      // Review 2026-12-14: each merge carries its first parent (here main's last green commit).
      expect(merges[0]?.parent).toBe(green);
      // A sha not under main: no merges claimed.
      expect(yield* seams.merges(project.id, git(repo, "rev-parse", "feature"), green)).toEqual([]);

      const result = yield* seams.runSuite({ projectId: project.id, runId: "r1", sha: head, onWaiting: () => Effect.void });
      expect(result).toEqual({ kind: "passed" });
      expect(seen).toEqual([{ dir: join(repo, NIGHTLY_DIR, project.id), head, file: "3" }]);
      // Removed after the run, and unregistered from the repo's worktrees.
      expect(existsSync(seen[0]!.dir)).toBe(false);
      expect(git(repo, "worktree", "list")).not.toContain(NIGHTLY_DIR);
      // The owner's checkout was not touched.
      expect(git(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature");
    }).pipe(Effect.provide(dbLayer(root)), Effect.scoped, Effect.orDie),
  );
});
