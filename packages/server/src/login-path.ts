/*
 * The owner's login-shell PATH, resolved once (and retried while it fails) and given to every
 * child the server starts. A packaged app launched from Finder inherits launchd's minimal PATH
 * (`/usr/bin:/bin:/usr/sbin:/sbin`), so without this a `claude` child could not find the owner's
 * `node`, `npx`, `uvx` or Homebrew tools for its MCP servers, hooks and Bash tool, and a terminal
 * would start without them.
 *
 * - The lookup is `$SHELL -l -c 'printenv PATH'` with the owner's passwd shell, bounded by the
 *   caller's deadline (git/binary.ts's resolution runs it at boot). A success is kept for the
 *   process; a failure or timeout is not, so the next resolution (after git/binary.ts's
 *   `RETRY_AFTER_MS` backoff) runs the shell again.
 * - Once resolved, `process.env.PATH` becomes the merged PATH (`mergeChildPath`), so every child
 *   that copies the server env (the `claude` child through `childEnvFor`, terminals, `claude auth
 *   status`, git) gets the same value with no per-site plumbing. Before it resolves they get the
 *   start PATH.
 * - The sandbox's R9-7c rule (sandbox/policy.ts) reads `childPathDirs()`: the very PATH the
 *   children get, never the start PATH alone.
 */
import { execFile } from "node:child_process";
import { userInfo } from "node:os";
import { delimiter, isAbsolute } from "node:path";
import { gitBaseEnv } from "./git/env.js";

const DEFAULT_SHELL = "/bin/zsh";
const PRINTENV = "/usr/bin/printenv";
const SHELL_TIMEOUT_MS = 5_000;
const SHELL_MAX_BYTES = 64 * 1024;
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

/**
 * The PATH a child gets: the start PATH's own additions (any dir outside launchd's default, e.g. a
 * dir the launcher put first on purpose) keep their precedence, then the login-shell PATH, then
 * the rest of the start PATH; each dir once. Without a resolved login PATH it is the start PATH.
 */
export const mergeChildPath = (startup: string, login: ReadonlyArray<string> | undefined): string => {
  const start = splitPath(startup);
  if (login === undefined || login.length === 0) return start.join(delimiter);
  const system = new Set(LAUNCHD_PATH_DIRS);
  const ordered = [...start.filter((dir) => !system.has(dir)), ...login, ...start];
  return [...new Set(ordered)].join(delimiter);
};

/** The PATH every child of the server gets (and `process.env.PATH` once resolved). */
export const childPath = (): string => mergeChildPath(STARTUP_PATH, resolved);

/** R9-7c's input: the absolute dirs of `childPath()`. */
export const childPathDirs = (): string[] => splitPath(childPath());

/** The resolved login-shell PATH dirs, or undefined while none has been resolved. */
export const loginPathDirs = (): ReadonlyArray<string> | undefined => resolved;

const lookup = (signal: AbortSignal): Promise<string[] | null> =>
  new Promise((done) => {
    if (signal.aborted) return done(null);
    execFile(
      loginShell(),
      ["-l", "-c", `${PRINTENV} PATH`],
      { env: gitBaseEnv(), timeout: SHELL_TIMEOUT_MS, maxBuffer: SHELL_MAX_BYTES, windowsHide: true, signal },
      (error, stdout) => {
        if (error !== null) return done(null);
        // Profile scripts may print first; PATH is the last line.
        const last = String(stdout).trimEnd().split("\n").pop() ?? "";
        const dirs = splitPath(last);
        done(dirs.length === 0 ? null : dirs);
      },
    );
  });

/**
 * The owner's login-shell PATH dirs, or null when the shell failed or timed out (`signal` is the
 * caller's deadline; it kills the shell). A success is kept for the process and merged into
 * `process.env.PATH`; a failure is not kept, so the caller's next attempt runs the shell again.
 */
export const resolveLoginPath = async (signal: AbortSignal): Promise<ReadonlyArray<string> | null> => {
  if (resolved !== undefined) return resolved;
  const dirs = await lookup(signal);
  if (dirs === null || signal.aborted) return null;
  resolved = dirs;
  process.env.PATH = childPath();
  console.error(`[server] login PATH: ${dirs.length} dirs`);
  return resolved;
};

/** `loginPathReady`'s own bound: the shell's timeout plus a margin for the spawn. */
const READY_DEADLINE_MS = SHELL_TIMEOUT_MS + 1_000;
let ready: Promise<void> | undefined;

/**
 * Resolves once the login PATH is in `process.env.PATH`, or once this call's own deadline
 * (`READY_DEADLINE_MS`) passes; never rejects. For turn setup: a turn that awaits it starts its
 * child with the merged PATH whenever the shell answers in time. Calls share one pending lookup;
 * after a failure the next call looks again.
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
