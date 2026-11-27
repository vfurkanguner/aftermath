import { execFile } from "node:child_process";
import { realpath } from "node:fs";
import { promisify } from "node:util";
import { NotGitRepo } from "@aftermath/contracts";
import { Effect } from "effect";

const GIT_TIMEOUT_MS = 10_000;
/** The native realpath: canonical casing, the same spelling the approval gate compares against. */
const realpathNative = promisify(realpath.native);
const INSIDE_WORK_TREE = "true";

const insideWorkTree = (dir: string): Promise<boolean> =>
  new Promise((resolve) => {
    // execFile: no shell, the path is a single argv entry.
    execFile(
      "git",
      ["-C", dir, "rev-parse", "--is-inside-work-tree"],
      { timeout: GIT_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => resolve(error === null && String(stdout).trim() === INSIDE_WORK_TREE),
    );
  });

/**
 * The canonical (realpath) form of `path` when it is inside a git work tree.
 * A missing folder, a non-git folder or a missing `git` binary all fail with NotGitRepo.
 */
export const gitRoot = (path: string): Effect.Effect<string, NotGitRepo> =>
  Effect.gen(function* () {
    const real = yield* Effect.tryPromise({
      try: () => realpathNative(path),
      catch: () => new NotGitRepo({ path }),
    });
    const ok = yield* Effect.promise(() => insideWorkTree(real));
    if (!ok) return yield* Effect.fail(new NotGitRepo({ path }));
    return real;
  });
