import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs";
import { promisify } from "node:util";
import { NotGitRepo, type ProjectHead } from "@aftermath/contracts";
import { Effect } from "effect";
import { resolveGitBinaryWithin } from "../git/binary.js";
import { workdirGitCheck } from "../git/project-git-dir.js";
import { gitBaseEnv } from "../git/env.js";

const GIT_TIMEOUT_MS = 10_000;
/** The native realpath: canonical casing, the same spelling the approval gate compares against. */
const realpathNative = promisify(realpath.native);

/** The work tree's top-level folder, or null when `dir` is not inside a work tree. */
const topLevel = async (dir: string): Promise<string | null> => {
  // Waiting for the git lookup comes out of the same budget as the call itself.
  const git = await resolveGitBinaryWithin(GIT_TIMEOUT_MS);
  if (git === null) return null;
  return new Promise((resolve) => {
    // execFile: no shell, the path is a single argv entry.
    execFile(
      git,
      ["-C", dir, "rev-parse", "--show-toplevel"],
      // The one cleaned env (git/env.ts): an inherited GIT_DIR/GIT_WORK_TREE cannot redirect it.
      { env: gitBaseEnv(), timeout: GIT_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => {
        const top = String(stdout).trim();
        resolve(error === null && top !== "" ? top : null);
      },
    );
  });
};

/**
 * The canonical (realpath) root of the git work tree that contains `path`. A subfolder
 * resolves to its repo's root, so one repo is always one project with one cwd (diffs and
 * worktrees in later phases assume the root). A missing folder, a non-git folder (or a
 * bare repo / `.git` dir, which has no top level) or a missing `git` binary all fail
 * with NotGitRepo.
 */
export const gitRoot = (path: string): Effect.Effect<string, NotGitRepo> =>
  Effect.gen(function* () {
    const real = yield* Effect.tryPromise({
      try: () => realpathNative(path),
      catch: () => new NotGitRepo({ path }),
    });
    const top = yield* Effect.promise(() => topLevel(real));
    if (top === null) return yield* Effect.fail(new NotGitRepo({ path }));
    return yield* Effect.tryPromise({
      try: () => realpathNative(top),
      catch: () => new NotGitRepo({ path }),
    });
  });

const statNative = promisify(stat);
/** A panel header must not wait on a hung git: a timeout reads as "no git". */
const HEAD_TIMEOUT_MS = 3_000;
/** What a header call keeps for git itself when the lookup ate nearly all of its budget. */
const MIN_LEFT_MS = 250;
const HEAD_MAX_BYTES = 4096;

/** Trimmed stdout of one git command, or null on failure or empty output. */
const gitLine = async (dir: string, args: readonly string[]): Promise<string | null> => {
  // A header never waits on the git lookup beyond its own budget: unknown reads as "no git".
  const startedAt = Date.now();
  const git = await resolveGitBinaryWithin(HEAD_TIMEOUT_MS);
  if (git === null) return null;
  const timeout = Math.max(MIN_LEFT_MS, HEAD_TIMEOUT_MS - (Date.now() - startedAt));
  return new Promise((resolve) => {
    execFile(
      git,
      ["-C", dir, ...args],
      { cwd: dir, env: gitBaseEnv(), timeout, maxBuffer: HEAD_MAX_BYTES, windowsHide: true },
      (error, stdout) => {
        const line = String(stdout).trim();
        resolve(error === null && line !== "" ? line : null);
      },
    );
  });
};

/** What a panel header shows for `path`: a branch, a detached short sha, no git, or a missing folder. Never fails. */
export const projectHead = (path: string): Effect.Effect<ProjectHead> =>
  Effect.promise(async (): Promise<ProjectHead> => {
    const isDir = await statNative(path).then(
      (s) => s.isDirectory(),
      () => false,
    );
    if (!isDir) return { state: "missing" };
    // R9-8: no git runs in a folder whose links into its `.git` are not in their checked shape.
    if (!workdirGitCheck(path).ok) return { state: "no-git" };
    const name = await gitLine(path, ["branch", "--show-current"]); // bare name even when a tag shares it; empty when detached
    if (name !== null) return { state: "branch", name };
    const sha = await gitLine(path, ["rev-parse", "--short=7", "HEAD"]);
    if (sha !== null) return { state: "detached", sha };
    return { state: "no-git" };
  });
