import { spawnSync } from "node:child_process";
import { accessSync, constants, mkdirSync, readlinkSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { developerDirGit } from "../git/binary.js";

/*
 * Test setup (vite.config.ts `setupFiles`): a bare `git` in a test (fixture repos, `execFileSync("git")`)
 * runs the developer dir's git itself, not Apple's `/usr/bin/git` shim, as the server does
 * (`git/binary.ts`). Through the shim each call is three execs (shim, xcrun, git); the merge check
 * runs the suite on a Mac at load average ~500 (2026-12-09), where that alone took git-heavy tests
 * past their timeouts, one file after another (thread-move, patch-select, sync, merge-revert).
 *
 * A `git` symlink to that binary goes first on PATH (git keeps its own exec path through it). Only
 * when PATH's git is the shim, and only once the link is seen to run: anywhere else (Homebrew git
 * first, Linux, a sandbox that refuses it) PATH is left as it was.
 */

const SHIM = "/usr/bin/git";

const firstOnPath = (name: string): string | null => {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      // Not here.
    }
  }
  return null;
};

const realOf = (path: string): string | null => {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
};

/** The dir holding a `git` link to `target` (made once per user, replaced atomically when stale). */
const linkDir = (target: string): string => {
  const dir = join(tmpdir(), `aftermath-test-git-${process.getuid?.() ?? "u"}`);
  mkdirSync(dir, { recursive: true });
  const link = join(dir, "git");
  let current: string | null = null;
  try {
    current = readlinkSync(link);
  } catch {
    // No link yet.
  }
  if (current !== target) {
    const tmp = join(dir, `git.${process.pid}.${Date.now()}`);
    symlinkSync(target, tmp);
    renameSync(tmp, link);
  }
  return dir;
};

/** The dir of a working `git` link to the developer dir's git, or null when PATH is left as it is. */
export const resolveDirectGitDir = (): string | null => {
  if (process.platform !== "darwin") return null;
  const onPath = firstOnPath("git");
  if (onPath === null || realOf(onPath) !== SHIM) return null;
  const selected = spawnSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8", timeout: 10_000 });
  const target = developerDirGit(selected.status === 0 ? selected.stdout.trim() : undefined);
  if (target === null) return null;
  let dir: string;
  try {
    dir = linkDir(target);
  } catch {
    return null;
  }
  if (spawnSync(join(dir, "git"), ["--version"], { stdio: "ignore", timeout: 10_000 }).status !== 0) return null;
  return dir;
};

/**
 * Where the answer is kept for the run: set by the global setup (`direct-git-global.ts`, once, in
 * the main process) and inherited by every worker, so each test file's setup reads it instead of
 * spawning xcode-select and `git --version` again (two execs per file at ~500 files). Empty: none.
 */
export const DIRECT_GIT_ENV = "AFTERMATH_TEST_DIRECT_GIT_DIR";

export const useDirectGit = (resolve: () => string | null = resolveDirectGitDir): void => {
  const cached = process.env[DIRECT_GIT_ENV];
  const dir = cached === undefined ? resolve() : cached === "" ? null : cached;
  process.env[DIRECT_GIT_ENV] = dir ?? "";
  if (dir === null) return;
  const path = process.env.PATH ?? "";
  if (path.split(delimiter)[0] === dir) return;
  process.env.PATH = `${dir}${delimiter}${path}`;
};

useDirectGit();
