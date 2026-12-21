import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { Data, Effect } from "effect";
import type { WorktreeError } from "@aftermath/contracts";
import { gitBinary } from "./binary.js";
import { gitBaseEnv } from "./env.js";
import { withGitDetail } from "./project-git-dir.js";
import { GIT_MAX_BUFFER, projectReadContext } from "./worktree.js";

/*
 * C2 §1, §6: the ONE git runner that may reach a remote. `git/worktree.ts`'s runner keeps every
 * transport off; this one, in `network` mode, allows exactly `https` and `ssh` (`file`, `ext`,
 * `git`, `http` and every transport helper refused, per protocol so a repo's own
 * `protocol.<name>.allow` cannot widen it). The `file` protocol is added only by the explicit
 * test option (unit tests, and C2's e2e through its own test switch): production callers never
 * pass it. In `local` mode every transport is off, as in `worktree.ts`.
 *
 * What it runs against a remote is exactly `git fetch --no-recurse-submodules
 * --no-auto-maintenance <remote>` with `gc.auto=0`: remote-tracking refs only, no `--prune` (the
 * owner's `fetch.prune` decides), the remote read from `branch.<b>.remote`, never assumed.
 * It never prompts or opens a dialog (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`,
 * `SSH_ASKPASS_REQUIRE=never`, `core.askPass` blanked, `ssh -o BatchMode=yes` unless the repo
 * sets `core.sshCommand`); credentials are the owner's own (HOME, SSH_AUTH_SOCK, credential
 * helpers inherited). Hooks, fsmonitor and submodule recursion are off. Never reachable from a
 * card turn or an agent tool: only the server's own git status/sync calls it.
 * Logs carry a reason tag only, never a path, a URL or git output.
 */

export const NETWORK_TIMEOUT_MS = 60_000;
const LOCAL_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 5_000;
/** What a fetch error shows the owner, at most. */
const ERROR_MESSAGE_MAX = 400;
const PATH_PLACEHOLDER = "<path>";

const ALLOWED_PROTOCOLS = ["https", "ssh"] as const;
const REFUSED_PROTOCOLS = ["file", "ext", "git", "http"] as const;

/** A remote name as `git remote add` makes them; never an option, a URL or a path. */
const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HTTPS_URL = /^https:\/\//i;
const SSH_URL = /^ssh:\/\//i;
/** scp-like `[user@]host:path`: no `/` before the first `:`, and not a `helper::address`. */
const SCP_LIKE = /^(?:[^@/:\s]+@)?[^@/:\s]+:(?!:)/;
const FILE_URL = /^file:\/\//i;

/** git's own messages under LC_ALL=C. */
const AUTH_FAILURE =
  /Authentication failed|could not read (?:Username|Password)|terminal prompts disabled|Permission denied \(|Host key verification failed|returned error: 40[13]|Repository not found/i;
/**
 * Only a lock file another git holds right now. A ref D/F conflict ("cannot lock ref …: '…' exists;
 * cannot create …") fails every fetch the same way: that is a `git-error`, shown, not "busy".
 */
const LOCK_CONTENTION = /Unable to create '[^']*\.lock': File exists/i;

const EXIT_CONFIG_NONE = 1;

export type RemoteErrorReason =
  /** Not a git checkout, or git could not say. */
  | "no-git"
  /** The project's `.git` is not in its checked shape (`layoutOf`): no git ran. */
  | "unsafe-repo"
  /** No branch checked out (or no branch with a commit): nothing has an upstream. */
  | "detached"
  /** The branch has no `branch.<b>.remote`. */
  | "no-upstream"
  /** The remote's URL (after `insteadOf`) is not https or ssh, a helper is configured, or git refused its transport. */
  | "refused-url"
  /** A configured fetch refspec would write outside `refs/remotes/` (a local branch). */
  | "refused-refspec"
  /** The remote refused the owner's credentials (background fetch stops until "Fetch now"). */
  | "auth"
  | "timeout"
  /** An `index.lock`/ref lock held by the owner's own git: retried next cycle, not an error. */
  | "busy"
  | "git-error";

export class RemoteError extends Data.TaggedError("RemoteError")<{
  readonly reason: RemoteErrorReason;
  /** For the owner (status line): git's own message, paths scrubbed, capped. Never logged. */
  readonly message: string;
}> {}

/** Reasons that are the fetch failing (shown as `fetchError`), not "nothing to fetch". */
const FETCH_FAILURES: ReadonlySet<RemoteErrorReason> = new Set([
  "refused-url",
  "refused-refspec",
  "auth",
  "timeout",
  "git-error",
]);

/**
 * Normal states, not failures: nothing to fetch (no checkout, no branch, no upstream) or the owner's
 * own git busy. The loop meets them every 5 min and on every focus, so they are never logged.
 */
const QUIET_REASONS: ReadonlySet<RemoteErrorReason> = new Set(["no-git", "detached", "no-upstream", "busy"]);

// ---------------------------------------------------------------------------------------------
// The runner.
// ---------------------------------------------------------------------------------------------

type Failure = "exit" | "timeout" | "overflow" | "missing";

/** Internal: one call that did not succeed. */
export class RemoteRunError {
  readonly _tag = "RemoteRunError";
  constructor(
    readonly failure: Failure,
    readonly exitCode: number | null,
    readonly stderr: string,
  ) {}
}

export type RemoteMode = "network" | "local";

export type RunOpts = {
  readonly mode: RemoteMode;
  /**
   * Kill (SIGTERM, then SIGKILL) git after this long; default by mode. `null`: never on a timer,
   * for a local step that must not be cut half-way (only an interrupt stops it then).
   */
  readonly timeoutMs?: number | null;
  readonly maxBuffer?: number;
  /** `GIT_OPTIONAL_LOCKS=0`: a read never takes (or refreshes) the index lock. */
  readonly readOnly?: boolean;
  /** TEST ONLY (unit tests, C2's e2e switch): `network` mode also allows the `file` protocol. */
  readonly testAllowFileProtocol?: boolean;
  /** Streams stdout here instead of buffering it (no `maxBuffer` cap; resolves to ""). */
  readonly onStdout?: (chunk: Buffer) => void;
  /** Written to git's stdin, which is then closed (git panel: a commit message). Absent: no stdin. */
  readonly stdin?: string | Buffer;
  /**
   * Git panel §2: the owner's own git hooks run (a commit on the project checkout). Never for a
   * card worktree, a fetch or any read. Everything else (transports, prompts) stays as the mode says.
   */
  readonly ownerHooks?: boolean;
  /** Exit codes besides 0 that still resolve with stdout (`diff --no-index` exits 1 on a difference). */
  readonly acceptExit?: readonly number[];
};

const HOOKS_OFF = "core.hooksPath=/dev/null";

const COMMON_FLAGS: readonly string[] = [
  "-c",
  HOOKS_OFF,
  "-c",
  "core.fsmonitor=false",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "submodule.recurse=false",
  "-c",
  "fetch.recurseSubmodules=false",
  // git's own prompts: an empty askPass beats SSH_ASKPASS too, and the terminal prompt is off.
  "-c",
  "core.askPass=",
  "-c",
  "core.quotepath=off",
];

/** The transport flags for a mode. Exported for the test that git itself honours them. */
export const protocolFlags = (mode: RemoteMode, testAllowFileProtocol = false): readonly string[] => {
  const flags = ["-c", "protocol.allow=never"];
  for (const p of REFUSED_PROTOCOLS) {
    const allow = mode === "network" && p === "file" && testAllowFileProtocol ? "always" : "never";
    flags.push("-c", `protocol.${p}.allow=${allow}`);
  }
  for (const p of ALLOWED_PROTOCOLS) {
    flags.push("-c", `protocol.${p}.allow=${mode === "network" ? "always" : "never"}`);
  }
  return flags;
};

export const killGroup = (pid: number | undefined, signal: NodeJS.Signals) => {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
};

/**
 * One git call in `dir` (stdout as UTF-8), in its own process group: a timeout, an overflow or an
 * interrupted fiber signals the whole group (SIGTERM, then SIGKILL) and returns once git is gone.
 */
export const runRemoteGit = (
  dir: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  opts: RunOpts,
): Effect.Effect<string, RemoteRunError> =>
  gitBinary.pipe(
    Effect.flatMap((git) =>
      Effect.callback<string, RemoteRunError>((resume, signal) => {
        const maxBuffer = opts.maxBuffer ?? GIT_MAX_BUFFER;
        const common = opts.ownerHooks === true ? COMMON_FLAGS.filter((f, i, all) => f !== HOOKS_OFF && all[i + 1] !== HOOKS_OFF) : COMMON_FLAGS;
        const flags = [...common, ...protocolFlags(opts.mode, opts.testAllowFileProtocol === true)];
        const child = spawn(git, ["-C", dir, ...flags, ...args], {
          cwd: dir,
          env: opts.readOnly === true ? { ...env, GIT_OPTIONAL_LOCKS: "0" } : env,
          windowsHide: true,
          detached: true,
          stdio: [opts.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        });
        if (opts.stdin !== undefined && child.stdin !== null) {
          // A git that exits before reading it all (a refused commit) closes the pipe: not an error here.
          child.stdin.on("error", () => undefined);
          child.stdin.end(opts.stdin);
        }
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        let outLen = 0;
        let errLen = 0;
        let failure: Failure | null = null;
        let done = false;
        let killTimer: NodeJS.Timeout | undefined;
        const stop = (why: Failure) => {
          if (failure === null) failure = why;
          killGroup(child.pid, "SIGTERM");
          killTimer ??= setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
        };
        const defaultTimeout = opts.mode === "network" ? NETWORK_TIMEOUT_MS : LOCAL_TIMEOUT_MS;
        const timer =
          opts.timeoutMs === null ? undefined : setTimeout(() => stop("timeout"), opts.timeoutMs ?? defaultTimeout);
        const onAbort = () => stop("timeout");
        signal.addEventListener("abort", onAbort, { once: true });
        let closed: () => void = () => {};
        const exited = new Promise<void>((resolve) => {
          closed = resolve;
        });
        child.stdout?.on("data", (chunk: Buffer) => {
          if (opts.onStdout !== undefined) return opts.onStdout(chunk);
          outLen += chunk.length;
          if (outLen > maxBuffer) return stop("overflow");
          out.push(chunk);
        });
        child.stderr?.on("data", (chunk: Buffer) => {
          if (errLen >= GIT_MAX_BUFFER) return;
          errLen += chunk.length;
          err.push(chunk);
        });
        const finish = (code: number | null, spawnError: boolean) => {
          if (done) return;
          done = true;
          closed();
          clearTimeout(timer);
          if (killTimer !== undefined) clearTimeout(killTimer);
          signal.removeEventListener("abort", onAbort);
          const stderr = Buffer.concat(err).toString("utf8");
          if (spawnError) return resume(Effect.fail(new RemoteRunError("missing", null, "")));
          if (failure !== null) return resume(Effect.fail(new RemoteRunError(failure, code, stderr)));
          if (code === 0 || (code !== null && opts.acceptExit?.includes(code) === true)) {
            return resume(Effect.succeed(Buffer.concat(out).toString("utf8")));
          }
          resume(Effect.fail(new RemoteRunError("exit", code, stderr)));
        };
        child.on("error", () => finish(null, true));
        child.on("close", (code) => finish(code, false));
        return Effect.promise(() => {
          if (!done) stop("timeout");
          return exited;
        });
      }),
    ),
  );

// ---------------------------------------------------------------------------------------------
// Fetch records: what the status line shows as `lastFetchAt` / `fetchError`.
// ---------------------------------------------------------------------------------------------

type FetchRecord = { readonly okAt: number | null; readonly error: string | null };
const records = new Map<string, FetchRecord>();

/** The app's last fetch of the checkout at `realRoot` (its physical path), since start. */
export const fetchRecord = (realRoot: string): FetchRecord => records.get(realRoot) ?? { okAt: null, error: null };

/** Tests only: forget every record. */
export const resetFetchRecords = (): void => records.clear();

// ---------------------------------------------------------------------------------------------
// Fetch.
// ---------------------------------------------------------------------------------------------

/** `scheme://user:secret@` → `scheme://***@`: a credential in a URL never reaches the UI. */
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/\s']*@/gi;

/** git's stderr for the owner: the project path and URL credentials scrubbed, `hint:` lines dropped, one capped line. */
const ownerMessage = (stderr: string, realRoot: string): string => {
  const text = stderr
    .split(realRoot)
    .join(PATH_PLACEHOLDER)
    .replace(URL_USERINFO, "$1***@")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("hint:"))
    .join(" ");
  return text.length > ERROR_MESSAGE_MAX ? `${text.slice(0, ERROR_MESSAGE_MAX - 1)}…` : text;
};

const REMOTE_REFS = "refs/remotes/";

/**
 * Does every `remote.<r>.fetch` refspec write under `refs/remotes/` (or nowhere: a negative
 * `^…` refspec, or one without a destination, which only fills FETCH_HEAD)?
 */
export const refspecsWriteOnlyRemoteRefs = (refspecs: readonly string[]): boolean =>
  refspecs.every((raw) => {
    const spec = raw.trim().replace(/^\+/, "");
    if (spec === "" || spec.startsWith("^")) return true;
    const colon = spec.indexOf(":");
    if (colon === -1) return true;
    const dst = spec.slice(colon + 1);
    return dst === "" || (dst.startsWith(REMOTE_REFS) && !dst.includes(".."));
  });

/** Is `url` (as `ls-remote --get-url` resolves it) one the network runner may fetch? */
export const isAllowedRemoteUrl = (url: string, testAllowFileProtocol = false): boolean => {
  if (HTTPS_URL.test(url) || SSH_URL.test(url)) return true;
  if (testAllowFileProtocol && (FILE_URL.test(url) || url.startsWith("/"))) return true;
  // Any other `scheme://` or `helper::address` is a transport we refuse.
  if (url.includes("://") || url.includes("::")) return false;
  return SCP_LIKE.test(url) && !url.startsWith("-");
};

const classify = (e: RemoteRunError, realRoot: string): RemoteError => {
  if (e.failure === "timeout") {
    return new RemoteError({ reason: "timeout", message: `fetch timed out after ${NETWORK_TIMEOUT_MS / 1000} s` });
  }
  if (e.failure === "missing") return new RemoteError({ reason: "no-git", message: "git is not available" });
  const message = ownerMessage(e.stderr, realRoot) || `git fetch failed (exit ${e.exitCode ?? "?"})`;
  if (/transport '[^']*' not allowed|unsupported protocol/i.test(e.stderr)) {
    return new RemoteError({ reason: "refused-url", message });
  }
  if (LOCK_CONTENTION.test(e.stderr)) return new RemoteError({ reason: "busy", message });
  if (AUTH_FAILURE.test(e.stderr)) return new RemoteError({ reason: "auth", message });
  return new RemoteError({ reason: "git-error", message });
};

const fromWorktreeError = (e: WorktreeError): RemoteError =>
  e.reason === "unsafe-repo"
    ? new RemoteError({
        reason: "unsafe-repo",
        message: withGitDetail("the project's .git is not in a shape the app trusts", e.detail),
      })
    : e.reason === "git-timeout"
      ? new RemoteError({ reason: "timeout", message: "git did not answer" })
      : new RemoteError({ reason: "no-git", message: "not a git checkout" });

export type FetchOptions = {
  /** TEST ONLY: allow a `file://` (or absolute path) remote, e.g. a local bare repo. */
  readonly testAllowFileProtocol?: boolean;
};

export type FetchResult = {
  /** When the fetch finished (epoch ms). */
  readonly at: number;
  /** The remote fetched; `null` when the upstream is a local branch (`.`): nothing was fetched. */
  readonly remote: string | null;
};

/**
 * C2 §3: fetch the checked-out branch's remote (`branch.<b>.remote`) into its remote-tracking
 * refs. Moves no local branch, HEAD, index or file. Records the outcome for the status line:
 * success clears the error; a refused URL, an auth failure, a timeout or another git error is
 * kept as `fetchError`; lock contention (`busy`) and "nothing to fetch" leave the record alone.
 */
export const fetchUpstream = (root: string, opts: FetchOptions = {}): Effect.Effect<FetchResult, RemoteError> =>
  Effect.promise(() =>
    lstat(join(root, ".git")).then(
      () => true,
      () => false,
    ),
  ).pipe(
    Effect.flatMap((hasGit) =>
      hasGit
        ? projectReadContext(root).pipe(Effect.mapError(fromWorktreeError))
        : Effect.fail(new RemoteError({ reason: "no-git", message: "not a git checkout" })),
    ),
    Effect.flatMap(({ realRoot }) =>
      fetchIn(realRoot, opts.testAllowFileProtocol === true).pipe(
        Effect.tapError((e) => Effect.sync(() => recordFailure(realRoot, e))),
      ),
    ),
    Effect.tapError((e) =>
      QUIET_REASONS.has(e.reason)
        ? Effect.void
        : Effect.logWarning("git fetch failed").pipe(Effect.annotateLogs({ reason: e.reason })),
    ),
  );

/**
 * The project's `origin` URL as configured (`remote.origin.url`), local only: no transport runs.
 * Null when the project is not a git checkout in its checked shape, has no `origin`, or git failed.
 * Shared boards match projects by it (`remoteKey`).
 */
export const originUrl = (root: string): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const hasGit = yield* Effect.promise(() =>
      lstat(join(root, ".git")).then(
        () => true,
        () => false,
      ),
    );
    if (!hasGit) return null;
    const { realRoot } = yield* projectReadContext(root);
    const url = yield* runRemoteGit(realRoot, ["config", "--get", "remote.origin.url"], gitBaseEnv(), { mode: "local", readOnly: true, acceptExit: [EXIT_CONFIG_NONE] });
    return url.trim() === "" ? null : url.trim();
  }).pipe(Effect.orElseSucceed(() => null));

const recordFailure = (realRoot: string, e: RemoteError): void => {
  if (!FETCH_FAILURES.has(e.reason)) return;
  records.set(realRoot, { okAt: fetchRecord(realRoot).okAt, error: e.message });
};

const fetchIn = (realRoot: string, allowFile: boolean): Effect.Effect<FetchResult, RemoteError> =>
  Effect.gen(function* () {
    const env = gitBaseEnv();
    const local = (args: readonly string[]) =>
      runRemoteGit(realRoot, args, env, { mode: "local", readOnly: true }).pipe(
        Effect.map((s) => s.trim()),
        Effect.catchIf(
          (e: RemoteRunError) => e.failure === "exit" && e.exitCode === EXIT_CONFIG_NONE,
          () => Effect.succeed(""),
        ),
        Effect.mapError((e) => classify(e, realRoot)),
      );
    const branch = yield* local(["symbolic-ref", "-q", "--short", "HEAD"]);
    if (branch === "") return yield* new RemoteError({ reason: "detached", message: "no branch is checked out" });
    const remote = yield* local(["config", "--get", `branch.${branch}.remote`]);
    if (remote === "") return yield* new RemoteError({ reason: "no-upstream", message: `${branch} has no upstream` });
    if (remote === ".") return { at: Date.now(), remote: null };
    if (!REMOTE_NAME.test(remote)) {
      return yield* new RemoteError({ reason: "refused-url", message: "the upstream is not a named remote" });
    }
    // The URL git would use (`insteadOf` applied), checked before any transport starts. The
    // protocol flags below refuse the same transports again inside git.
    const url = yield* local(["ls-remote", "--get-url", remote]);
    if (!isAllowedRemoteUrl(url, allowFile)) {
      return yield* new RemoteError({ reason: "refused-url", message: "the remote's URL is not https or ssh" });
    }
    // `remote.<r>.vcs` picks a `git-remote-<vcs>` helper whatever the URL says.
    if ((yield* local(["config", "--get", `remote.${remote}.vcs`])) !== "") {
      return yield* new RemoteError({ reason: "refused-url", message: "the remote uses a transport helper" });
    }
    // Fetch moves remote-tracking refs only: a configured refspec writing anywhere else (a
    // mirror's `refs/heads/*:refs/heads/*`) is refused, never run.
    const refspecs = (yield* local(["config", "--get-all", `remote.${remote}.fetch`])).split("\n");
    if (!refspecsWriteOnlyRemoteRefs(refspecs)) {
      return yield* new RemoteError({
        reason: "refused-refspec",
        message: `the remote's fetch refspec writes outside ${REMOTE_REFS}`,
      });
    }
    const sshCommand = yield* local(["config", "--get", "core.sshCommand"]);
    const networkEnv: NodeJS.ProcessEnv = {
      ...env,
      GCM_INTERACTIVE: "never",
      SSH_ASKPASS_REQUIRE: "never",
      ...(sshCommand === "" ? { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" } : {}),
    };
    yield* runRemoteGit(
      realRoot,
      ["fetch", "--no-recurse-submodules", "--no-auto-maintenance", remote],
      networkEnv,
      { mode: "network", testAllowFileProtocol: allowFile },
    ).pipe(Effect.mapError((e) => classify(e, realRoot)));
    const at = Date.now();
    records.set(realRoot, { okAt: at, error: null });
    return { at, remote };
  });
