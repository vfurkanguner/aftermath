/*
 * The one git binary every git child of the server runs, resolved once per process to an
 * absolute path. A packaged app launched from Finder inherits launchd's minimal PATH, so a bare
 * `git` would miss the owner's Homebrew git, and `/usr/bin/git` without the Command Line Tools
 * is only Apple's installer stub (running it pops an install dialog). Resolution order:
 *
 *   1. each `git` on the owner's login-shell PATH (`../login-path.ts`, which also gives that PATH
 *      to every child of the server);
 *   2. `/usr/bin/git`, only when it is a real git and not the stub. A `/usr/bin/git` (either way)
 *      resolves to the active developer dir's git itself, never the shim (`developerGit`).
 *
 * Among the real ones, the first with worktree support (>= WORKTREE_MIN) wins; failing that, the
 * first real one (diffs work with older git; worktree calls then fail closed as `git-too-old`).
 * With no git at all, `gitBinary` resolves to a path that does not exist, so every spawn fails
 * with ENOENT exactly as a missing `git` on PATH did ("missing" / NotGitRepo).
 */
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { loginPathGaveUp, resolveLoginPath } from "../login-path.js";
import { gitBaseEnv } from "./env.js";

const SYSTEM_GIT = "/usr/bin/git";
/** Asks for the active developer dir without ever prompting an install. */
const XCODE_SELECT = "/usr/bin/xcode-select";
/** Never spawned: a missing git surfaces as ENOENT at each call site, as before. */
const NO_GIT = "/nonexistent/aftermath-no-git/git";
/** Card worktrees need `--attr-source` and friends (phase 6's ATTR_SOURCE_MIN). */
export const WORKTREE_MIN: readonly [number, number] = [2, 46];
const PROBE_TIMEOUT_MS = 3_000;
const PROBE_MAX_BYTES = 64 * 1024;
const VERSION_PATTERN = /git version (\d+)\.(\d+)/;

interface Found {
  readonly path: string;
  readonly version: readonly [number, number];
}

/** One lookup child; `signal` (the resolution's deadline) kills it mid-run. */
const run = (
  file: string,
  args: readonly string[],
  timeout: number,
  signal: AbortSignal,
): Promise<string | null> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve(null);
    execFile(
      file,
      [...args],
      { env: gitBaseEnv(), timeout, maxBuffer: PROBE_MAX_BYTES, windowsHide: true, signal },
      (error, stdout) => resolve(error === null ? String(stdout) : null),
    );
  });

const isExecutable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * `/usr/bin/git` is a shim that runs the active developer dir's git. Without Xcode or the CLT
 * there is none and the shim would open the installer, so it counts only when that git exists.
 * That git is what runs, not the shim: each call through the shim is three execs (shim, xcrun,
 * git), which on a loaded Mac (a merge check beside other card runs) made every git call 3× slower
 * (2026-12-09: ~250 ms each, a thread move of ~60 calls past its tests' 10 s). Same git, same
 * exec path and config; the shim only adds compiler env (SDKROOT, CPATH) no git call here uses.
 */
const developerGit = async (signal: AbortSignal): Promise<string | null> =>
  developerDirGit((await run(XCODE_SELECT, ["-p"], PROBE_TIMEOUT_MS, signal))?.trim());

/** The git inside a developer dir (`xcode-select -p`'s answer: Xcode's or the CLT's), if it has one. */
export const developerDirGit = (dir: string | undefined): string | null => {
  if (dir === undefined || dir === "") return null;
  const git = join(dir, "usr", "bin", "git");
  return existsSync(git) && isExecutable(git) ? git : null;
};

/**
 * Only macOS's `/usr/bin/git` is the Xcode shim (three execs per call, through `xcrun`); on Linux
 * it is git itself, and there is no `xcode-select` to ask (Cloud 1).
 */
export const isXcodeShim = (real: string, platform: NodeJS.Platform = process.platform): boolean =>
  platform === "darwin" && real === SYSTEM_GIT;

const probe = async (candidate: string, signal: AbortSignal): Promise<Found | null> => {
  if (!isExecutable(candidate)) return null;
  let real: string;
  try {
    real = realpathSync(candidate);
  } catch {
    return null;
  }
  const path = isXcodeShim(real) ? await developerGit(signal) : candidate;
  if (path === null) return null;
  const out = await run(path, ["--version"], PROBE_TIMEOUT_MS, signal);
  const m = out === null ? null : VERSION_PATTERN.exec(out);
  return m === null ? null : { path, version: [Number(m[1]), Number(m[2])] };
};

export const versionAtLeast = (v: readonly [number, number], min: readonly [number, number]) =>
  v[0] > min[0] || (v[0] === min[0] && v[1] >= min[1]);

/** What one resolution found, and whether the login shell answered (a failed one is retried). */
interface Resolution {
  readonly found: Found | null;
  readonly loginPathFailed: boolean;
}

const resolve = async (signal: AbortSignal): Promise<Resolution> => {
  const login = await resolveLoginPath(signal);
  const candidates = [...(login ?? []).map((dir) => join(dir, "git")), SYSTEM_GIT];
  // A login shell the server gave up on is final: the git found without it is not retried.
  const loginPathFailed = login === null && !loginPathGaveUp();
  const seen = new Set<string>();
  let fallback: Found | null = null;
  for (const candidate of candidates) {
    if (signal.aborted) return { found: null, loginPathFailed };
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    const found = await probe(candidate, signal);
    if (found === null) continue;
    if (versionAtLeast(found.version, WORKTREE_MIN)) return { found, loginPathFailed };
    fallback ??= found;
  }
  return { found: fallback, loginPathFailed };
};

/**
 * One deadline over the whole resolution (login shell plus every probe): past it the result
 * counts as a failure, logged and retried later, so no caller waits on a stuck shell for long.
 */
const RESOLVE_DEADLINE_MS = 10_000;
/** A failed or empty resolution is retried by the next git call after this long. */
const RETRY_AFTER_MS = 30_000;

let resolving: Promise<string> | undefined;
/** The settled resolution's path (undefined while one runs). */
let resolved: string | undefined;
/**
 * When the memoised resolution must be redone: it came back with no git (`NO_GIT`), or with a git
 * found while the login shell failed (A-I4). Undefined while the result is final.
 */
let failedAt: number | undefined;
/** The last failure (a timed-out one) was followed by an immediate retry: the next waits the backoff. */
let immediateRetried = false;

const withDeadline = <A>(promise: Promise<A>, ms: number, onTimeout: A): Promise<A> =>
  new Promise((done) => {
    const timer = setTimeout(() => done(onTimeout), ms);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        done(value);
      },
      () => {
        clearTimeout(timer);
        done(onTimeout);
      },
    );
  });

type Outcome = { readonly found: Found; readonly retry: boolean } | "none" | "failed";

/** The last outcome logged (`none`, `failed` or a version): a retry that changes nothing stays quiet. */
let lastLogged: string | undefined;
const logOnChange = (key: string, line: string): void => {
  if (key === lastLogged) return;
  lastLogged = key;
  console.error(line);
};

/**
 * One resolution under `RESOLVE_DEADLINE_MS`: at the deadline the lookup is aborted, which kills
 * the login shell or probe still running (and skips the rest), and the outcome is `failed`.
 */
const resolveOnce = (): Promise<string> => {
  let timedOut = false;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), RESOLVE_DEADLINE_MS);
  timer.unref();
  return resolve(deadline.signal)
    .then(
      ({ found, loginPathFailed }): Outcome =>
        deadline.signal.aborted
          ? "failed"
          : found === null
            ? loginPathFailed
              ? "failed"
              : "none"
            : // A login shell that failed or timed out may have hidden the owner's newer git (and
              // their PATH from every child): keep this git, but resolve again after the backoff
              // instead of pinning it for the life of the process.
              { found, retry: loginPathFailed },
      (): Outcome => "failed",
    )
    .then((outcome) => {
      clearTimeout(timer);
      timedOut = deadline.signal.aborted;
      if (outcome === "none" || outcome === "failed") {
        // No path and no output: only whether the search found nothing or did not finish.
        logOnChange(
          outcome,
          outcome === "none"
            ? "[server] git: none"
            : "[server] git: none (resolution failed or timed out; will retry)",
        );
        // A resolution that overran its deadline (a slow boot, a loaded machine) is no answer
        // about git: the next call resolves again at once, but only once in a row. Holding it for
        // `RETRY_AFTER_MS` made every git call of the next 30 s fail (a valid repo refused as
        // NotGitRepo) after one slow boot; retrying every time would make each call of a lasting
        // failure wait the whole deadline. A failure that finished (no git found, or the search
        // failed without timing out) is an answer and keeps the 30 s backoff.
        const immediate = timedOut && !immediateRetried;
        immediateRetried = immediate;
        failedAt = immediate ? Date.now() - RETRY_AFTER_MS : Date.now();
        return NO_GIT;
      }
      immediateRetried = false;
      failedAt = outcome.retry ? Date.now() : undefined;
      const [major, minor] = outcome.found.version;
      const worktrees = versionAtLeast(outcome.found.version, WORKTREE_MIN) ? "yes" : "no";
      const retry = outcome.retry ? "; login shell failed or timed out, will retry" : "";
      logOnChange(
        `${major}.${minor}${retry}`,
        `[server] git: ${major}.${minor} (worktrees: ${worktrees}${retry})`,
      );
      return outcome.found.path;
    });
};

/**
 * Starts the resolution (boot calls it once; later calls share it) and resolves to the absolute
 * git path, or to a path that does not exist when there is no usable git. A resolution that failed
 * or timed out is retried by the next call; one that found none, or that found a git while the
 * login shell failed or timed out, is retried by a call made `RETRY_AFTER_MS` later (a git
 * installed, or a slow login shell at boot).
 * Logs the version and worktree support, never the path.
 */
export const resolveGitBinary = (): Promise<string> => {
  if (
    resolving === undefined ||
    (failedAt !== undefined && Date.now() - failedAt >= RETRY_AFTER_MS) ||
    resolvedGone(resolved)
  ) {
    failedAt = undefined;
    resolved = undefined;
    resolving = resolveOnce().then((path) => {
      resolved = path;
      return path;
    });
  }
  return resolving;
};

/**
 * A resolved git that is no longer there (the developer dir's git after `xcode-select -s` to the
 * CLT and Xcode removed, a Homebrew git uninstalled) is resolved again by the next call, instead of
 * every call failing with ENOENT until a restart. `NO_GIT` is never "gone": its retry is the backoff.
 */
export const resolvedGone = (path: string | undefined): boolean =>
  path !== undefined && path !== NO_GIT && !existsSync(path);

/**
 * The resolved git, or null when it is not known within `ms` (the caller then answers as for no
 * git). Lets a caller with its own budget (a panel header) never wait on resolution beyond it.
 */
export const resolveGitBinaryWithin = (ms: number): Promise<string | null> =>
  withDeadline<string | null>(resolveGitBinary(), ms, null);

/** The resolved git path for Effect-based callers. */
export const gitBinary: Effect.Effect<string> = Effect.promise(resolveGitBinary);
