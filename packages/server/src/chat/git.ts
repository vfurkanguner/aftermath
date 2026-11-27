import { execFile } from "node:child_process";
import { realpath } from "node:fs";
import { promisify } from "node:util";
import { NotGitRepo } from "@aftermath/contracts";
import { Effect } from "effect";

const GIT_TIMEOUT_MS = 10_000;
/** The native realpath: canonical casing, the same spelling the approval gate compares against. */
const realpathNative = promisify(realpath.native);

/** The work tree's top-level folder, or null when `dir` is not inside a work tree. */
const topLevel = (dir: string): Promise<string | null> =>
  new Promise((resolve) => {
    // execFile: no shell, the path is a single argv entry.
    execFile(
      "git",
      ["-C", dir, "rev-parse", "--show-toplevel"],
      { timeout: GIT_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => {
        const top = String(stdout).trim();
        resolve(error === null && top !== "" ? top : null);
      },
    );
  });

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
