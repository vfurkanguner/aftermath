/*
 * The owner's login-shell PATH, resolved once (and retried while it fails) and given to every
 * child the server starts. A packaged app launched from Finder inherits launchd's minimal PATH
 * (`/usr/bin:/bin:/usr/sbin:/sbin`), so without this a `claude` child could not find the owner's
 * `node`, `npx`, `uvx` or Homebrew tools for its MCP servers, hooks and Bash tool, and a terminal
 * would start without them.
 *
 * - The lookup is `$SHELL -l -c 'printenv PATH'` with the owner's passwd shell, in its own
 *   process group: at `SHELL_TIMEOUT_MS` the whole group is killed, so a profile script's
 *   children (a stuck `nvm`, `brew shellenv`, a prompt) never outlive it. Concurrent callers
 *   share one lookup; a caller's own deadline only stops its wait.
 * - A success is kept for the process. A failure is not, but retries are bounded: the next
 *   lookup waits `RETRY_AFTER_MS` after a failure, and after `MAX_FAILURES` failures the server
 *   stops asking for the life of the process (children keep the start PATH; logged once).
 * - Once resolved, `process.env.PATH` becomes the merged PATH (`mergeChildPath`), so every child
 *   that copies the server env (the `claude` child through `childEnvFor`, terminals, `claude auth
 *   status`, git) gets the same value with no per-site plumbing. Before it resolves they get the
 *   start PATH.
 * - The sandbox's R9-7c rule (sandbox/policy.ts) reads `childPathDirs()`: the very PATH the
 *   children get, never the start PATH alone.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { gitBaseEnv } from "./git/env.js";

/** macOS's default login shell; elsewhere (a Linux host with no passwd shell) the POSIX one. */
const DEFAULT_SHELL = process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
const PRINTENV = "/usr/bin/printenv";
const SHELL_TIMEOUT_MS = 5_000;
const SHELL_MAX_BYTES = 64 * 1024;
/** After a failed lookup, the next one runs no sooner than this. */
const RETRY_AFTER_MS = 30_000;
/** Failed lookups after which the server stops running the login shell for the life of the process. */
const MAX_FAILURES = 3;
const KILL_SIGNAL = "SIGKILL";
/** launchd's default PATH for an app started from Finder: what the login PATH must come before. */
export const LAUNCHD_PATH_DIRS: ReadonlyArray<string> = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/** The PATH the server process was started with (read once at load, before any merge). */
const STARTUP_PATH: string = process.env.PATH ?? "";

/** The last successful lookup; undefined until one succeeds. */
let resolved: ReadonlyArray<string> | undefined;

const loginShell = (): string => {
  try {
    const shell = userInfo().shell;
    if (shell && isAbsolute(shell)) return shell;
  } catch {
    // No passwd entry: fall through.
  }
  return DEFAULT_SHELL;
};

const splitPath = (path: string): string[] => path.split(delimiter).filter((dir) => isAbsolute(dir));

const PATH_START = "__AFTERMATH_PATH_START__";
const PATH_END = "__AFTERMATH_PATH_END__";

const newestVersionBin = (root: string, suffix: string): string | null => {
  try {
    const entries = readdirSync(root)
      .filter((e) => !e.startsWith("."))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const entry of entries) {
      const bin = join(root, entry, suffix);
      if (existsSync(bin)) return bin;
    }
  } catch {
    // Missing or unreadable version-manager directory.
  }
  return null;
};

/**
 * Standard CLI bin directories on macOS/Linux that installers write into `~/.zshrc` (often missed
 * by non-interactive shells or when a login shell times out). Only existing directories are added.
 */
export const fallbackPathDirs = (home: string = homedir()): string[] => {
  const candidates = [
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    join(home, ".local/bin"),
    join(home, ".claude/local"),
    join(home, ".volta/bin"),
    join(home, ".local/share/mise/shims"),
    join(home, ".asdf/shims"),
    join(home, ".bun/bin"),
    join(home, "Library/pnpm"),
    join(home, ".npm-global/bin"),
    newestVersionBin(join(home, ".nvm/versions/node"), "bin"),
    newestVersionBin(join(home, ".fnm/node-versions"), "installation/bin"),
  ];
  return candidates.filter((dir): dir is string => dir !== null && isAbsolute(dir) && existsSync(dir));
};

/**
 * The PATH a child gets: the start PATH's own additions (any dir outside launchd's default, e.g. a
 * dir the launcher put first on purpose) keep their precedence, then the login-shell PATH, then
 * fallback bin dirs, then the rest of the start PATH; each dir once.
 */
export const mergeChildPath = (
  startup: string,
  login: ReadonlyArray<string> | undefined,
  fallbacks: ReadonlyArray<string> = [],
): string => {
  const start = splitPath(startup);
  const system = new Set(LAUNCHD_PATH_DIRS);
  if ((login === undefined || login.length === 0) && fallbacks.length === 0) return start.join(delimiter);
  const ordered = [
    ...start.filter((dir) => !system.has(dir)),
    ...(login ?? []),
    ...fallbacks.filter((dir) => isAbsolute(dir)),
    ...start,
  ];
  return [...new Set(ordered)].join(delimiter);
};

/** The PATH every child of the server gets (and `process.env.PATH` once resolved). */
export const childPath = (): string => mergeChildPath(STARTUP_PATH, resolved, fallbackPathDirs());

/** R9-7c's input: the absolute dirs of `childPath()`. */
export const childPathDirs = (): string[] => splitPath(childPath());

/** The resolved login-shell PATH dirs, or undefined while none has been resolved. */
export const loginPathDirs = (): ReadonlyArray<string> | undefined => resolved;

/** Kills the shell's whole process group (it leads its own group), ignoring a group already gone. */
const killGroup = (pid: number | undefined): void => {
  if (pid === undefined) return;
  try {
    process.kill(-pid, KILL_SIGNAL);
  } catch {
    // Already exited.
  }
};

const parseDelimitedPath = (output: string): string[] | null => {
  const startIdx = output.lastIndexOf(PATH_START);
  const endIdx = startIdx >= 0 ? output.indexOf(PATH_END, startIdx + PATH_START.length) : -1;
  const raw =
    startIdx >= 0 && endIdx >= 0
      ? output.slice(startIdx + PATH_START.length, endIdx)
      : output.trimEnd().split("\n").pop() ?? "";
  const dirs = splitPath(raw.trim());
  return dirs.length === 0 ? null : dirs;
};

const runShellPath = (args: string[], timeoutMs: number): Promise<string[] | null> =>
  new Promise((done) => {
    let settled = false;
    let bytes = 0;
    const chunks: Buffer[] = [];
    const finish = (dirs: string[] | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(dirs);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(loginShell(), args, {
        env: gitBaseEnv(),
        stdio: ["ignore", "pipe", "ignore"],
        detached: true,
        windowsHide: true,
      });
    } catch {
      return done(null);
    }
    const timer = setTimeout(() => {
      killGroup(child.pid);
      finish(null);
    }, timeoutMs);
    timer.unref();
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > SHELL_MAX_BYTES) {
        killGroup(child.pid);
        return finish(null);
      }
      chunks.push(chunk);
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      // A profile script may have left a background child in the group: it goes with the shell.
      killGroup(child.pid);
      if (code !== 0) return finish(null);
      finish(parseDelimitedPath(Buffer.concat(chunks).toString("utf8")));
    });
  });

/**
 * One login-shell run, bounded by `SHELL_TIMEOUT_MS` and `SHELL_MAX_BYTES`; null on any failure.
 * Tries an interactive login shell first so `~/.zshrc` / `~/.bashrc` PATH exports (where Claude
 * Code, nvm, volta, fnm, mise, bun, etc. install) are captured, falling back to non-interactive
 * `-l -c` if the interactive profile fails or stalls.
 */
const INTERACTIVE_SHELL_TIMEOUT_MS = 3_000;
const FALLBACK_SHELL_TIMEOUT_MS = 2_000;

const lookup = async (): Promise<string[] | null> => {
  const cmd = `printf '${PATH_START}'; ${PRINTENV} PATH; printf '${PATH_END}\\n'`;
  // Budget both attempts within `SHELL_TIMEOUT_MS` (5 s) so `READY_DEADLINE_MS` (6 s) always
  // covers falling back to non-interactive `-l -c` when an interactive `~/.zshrc` stalls.
  const interactive = await runShellPath(["-i", "-l", "-c", cmd], INTERACTIVE_SHELL_TIMEOUT_MS);
  if (interactive !== null) return interactive;
  return runShellPath(["-l", "-c", cmd], FALLBACK_SHELL_TIMEOUT_MS);
};

let failures = 0;
let failedAt: number | undefined;
let inFlight: Promise<ReadonlyArray<string> | null> | undefined;

/** True once `MAX_FAILURES` lookups failed: the server no longer runs the login shell. */
export const loginPathGaveUp = (): boolean => resolved === undefined && failures >= MAX_FAILURES;

/** One shared lookup (or null at once inside the backoff, or after giving up). */
const sharedLookup = (): Promise<ReadonlyArray<string> | null> => {
  if (resolved !== undefined) return Promise.resolve(resolved);
  if (loginPathGaveUp()) return Promise.resolve(null);
  if (inFlight !== undefined) return inFlight;
  if (failedAt !== undefined && Date.now() - failedAt < RETRY_AFTER_MS) return Promise.resolve(null);
  inFlight = lookup()
    .then((dirs) => {
      if (dirs === null) {
        failures += 1;
        failedAt = Date.now();
        console.error(
          failures >= MAX_FAILURES
            ? `[server] login PATH: failed ${failures} times; children keep the start PATH`
            : `[server] login PATH: failed (${failures}/${MAX_FAILURES}); will retry`,
        );
        return null;
      }
      resolved = dirs;
      process.env.PATH = childPath();
      console.error(`[server] login PATH: ${dirs.length} dirs`);
      return resolved;
    })
    .finally(() => {
      inFlight = undefined;
    });
  return inFlight;
};

/**
 * The owner's login-shell PATH dirs, or null when the shell failed, timed out, is inside its
 * retry backoff, was given up on, or did not answer before the caller's `signal` (which only ends
 * this caller's wait: the shared lookup keeps its own bound). A success is kept for the process
 * and merged into `process.env.PATH`.
 */
export const resolveLoginPath = (signal: AbortSignal): Promise<ReadonlyArray<string> | null> => {
  if (resolved !== undefined) return Promise.resolve(resolved);
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((done) => {
    const onAbort = (): void => done(null);
    signal.addEventListener("abort", onAbort, { once: true });
    void sharedLookup().then((dirs) => {
      signal.removeEventListener("abort", onAbort);
      done(signal.aborted ? null : dirs);
    });
  });
};

/** `refreshLoginPath`'s floor between two fresh lookups. */
const REFRESH_MIN_MS = 10_000;
let refreshedAt: number | undefined;
let refreshing: Promise<boolean> | undefined;

/**
 * AFT-598: a fresh login-shell lookup, even after one succeeded: a tool the owner installed since
 * (corepack in `~/.local/bin`, a newer pnpm) is found on the next try, not only after a restart.
 * True when the PATH changed. At most one per `REFRESH_MIN_MS`, shared by concurrent callers; a
 * failed lookup keeps the PATH as it is. For a step that found a tool missing (a Retry re-probes).
 */
export const refreshLoginPath = (): Promise<boolean> => {
  if (refreshing !== undefined) return refreshing;
  if (refreshedAt !== undefined && Date.now() - refreshedAt < REFRESH_MIN_MS) return Promise.resolve(false);
  refreshedAt = Date.now();
  refreshing = lookup()
    .then((dirs) => {
      if (dirs === null) return false;
      const before = childPath();
      resolved = dirs;
      process.env.PATH = childPath();
      return process.env.PATH !== before;
    })
    .finally(() => {
      refreshing = undefined;
    });
  return refreshing;
};

/** `loginPathReady`'s own bound: the shell's timeout plus a margin for the spawn. */
const READY_DEADLINE_MS = SHELL_TIMEOUT_MS + 1_000;
let ready: Promise<void> | undefined;

/**
 * Resolves once the login PATH is in `process.env.PATH`, or once this call's own deadline
 * (`READY_DEADLINE_MS`) passes; never rejects. For turn setup: a turn that awaits it starts its
 * child with the merged PATH whenever the shell answers in time. Calls share one pending lookup;
 * after a failure the next call looks again only past the retry backoff, and never after the
 * server gave up (`loginPathGaveUp`).
 */
export const loginPathReady = (): Promise<void> => {
  if (resolved !== undefined) return Promise.resolve();
  ready ??= resolveLoginPath(AbortSignal.timeout(READY_DEADLINE_MS))
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      ready = undefined;
    });
  return ready;
};
