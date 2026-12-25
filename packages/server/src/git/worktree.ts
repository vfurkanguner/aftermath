import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants, existsSync, type Dirent } from "node:fs";
import { appendFile, lstat, mkdir, open, readdir, readFile, readlink, realpath, rmdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import {
  BOARD_CARDS_MAX,
  BRANCH_PREFIX,
  EXCLUDE_LINE,
  isSafeBranchName,
  isSafeSlug,
  type RemoveWorktreeResult,
  WORKTREES_DIR,
  WorktreeError,
} from "@aftermath/contracts";
import { Effect, Semaphore } from "effect";
import { candidates, slugify } from "../kanban/slug.js";
import { gitBinary } from "./binary.js";
import { gitBaseEnv } from "./env.js";
import { GENERATED_ONLY_PATHSPECS, WITHOUT_GENERATED_PATHSPECS } from "./generated-paths.js";
import { type ProjectGitCheck, projectGitDir, worktreeGitDir } from "./project-git-dir.js";
import { cardWorktreesDir, legacyCardWorktreesDir, rootOfCardWorktree } from "./worktree-location.js";

/*
 * Card worktrees in the owner's repository. What this module may do there is exactly:
 * - `git worktree add --no-track -b aftermath/<slug> <path> <base-sha>`, and the rollback of
 *   that same worktree and branch when the command itself fails;
 * - append one `/.aftermath/` line to `<git-common-dir>/info/exclude`;
 * - `git worktree add [-f] <path> aftermath/<slug>` (Recreate, re-entry after a removal);
 * - `git worktree remove [--force] <path>` and `git branch -d aftermath/<slug>`;
 * - UI v3 P8b "New worktree": `git worktree add <path> <branch>` of the owner's existing local
 *   branch (never a card's, never one checked out elsewhere), at `<worktrees dir>/branch-<slug>`,
 *   with the same checks, env and rollback as a card worktree's (`addBranchWorktree`);
 * - in a card worktree on its own `aftermath/<slug>` branch only, before the card enters Done:
 *   `git add -A` and `git commit` of its uncommitted work (C0 §4, `commitWorktreeChanges`);
 * - for a card tree a removal stopped part-way only: write back its own `.git` link file, and
 *   `ls-files -d` | `checkout-index -u --stdin` against that worktree's admin dir (restores
 *   deleted tracked files, never overwrites one).
 * Never `.gitignore`, the root's index or HEAD, another branch or worktree, `worktree prune`,
 * `branch -D`, `reset`, `clean` or a `checkout` in the root, and never an adopted branch.
 *
 * No repo-configured program runs (phase 5's hardening, extended for checkouts):
 * - `spawn` with no shell, `windowsHide`, its own process group (a timeout kills git AND its
 *   checkout children), a timeout and byte caps; every inherited GIT_* variable dropped;
 * - hooks, fsmonitor, submodule recursion and every transport off (`protocol.allow=never` and
 *   each `protocol.<name>.allow=never`, which beat a repo's own per-protocol setting), plus
 *   `GIT_NO_LAZY_FETCH`: a partial clone's missing object fails the command, never fetches;
 * - filters are made impossible, not just blanked: attributes come from the EMPTY tree
 *   (`GIT_ATTR_SOURCE` + `attr.tree`, so no `.gitattributes` names a filter) and
 *   `core.attributesFile=/dev/null`. Defence in depth: every filter driver named in
 *   `info/attributes`, configured at any scope, or defined in ANY include/includeIf target
 *   (read with no condition applied, recursively) is emptied. A git too old to honour the
 *   attribute source fails closed as `unsupported`.
 * Every slug, branch, sha and path is re-checked right before the call that names it. Paths
 * are resolved asynchronously (symlinks and `..` the way the kernel walks them), once per call.
 * Logs carry a reason tag and counts only, never a path, a branch or git output.
 */

export const GIT_TIMEOUT_MS = 10_000;
export const WORKTREE_ADD_TIMEOUT_MS = 120_000;
/**
 * `worktree remove` deletes the working files before its admin dir, so a kill mid-way leaves a
 * half-deleted tree. Its timeout grows with the tree: a base plus a per-entry allowance (about
 * 20x what APFS needs to unlink one entry), capped. Entries are counted by a bounded walk.
 */
export const WORKTREE_REMOVE_BASE_MS = 120_000;
export const WORKTREE_REMOVE_PER_ENTRY_MS = 2;
export const WORKTREE_REMOVE_MAX_MS = 30 * 60_000;
/** The walk stops counting here (the timeout is then the cap) and after this long. */
const REMOVE_COUNT_MAX = (WORKTREE_REMOVE_MAX_MS - WORKTREE_REMOVE_BASE_MS) / WORKTREE_REMOVE_PER_ENTRY_MS;
const REMOVE_COUNT_BUDGET_MS = 15_000;
export const GIT_MAX_BUFFER = 65_536;
/** `worktree list` and `for-each-ref` name every card: room for every card of a full board. */
const LIST_MAX_BUFFER = BOARD_CARDS_MAX * 4096;
/** After SIGTERM to the process group, SIGKILL follows this much later. */
const KILL_GRACE_MS = 5_000;
/** `attr.tree` (and the GIT_ATTR_SOURCE that children inherit) is honoured from this git on. */
const ATTR_SOURCE_MIN: readonly [number, number] = [2, 46];
/** git's own include depth limit. */
const INCLUDE_DEPTH_MAX = 10;
const INCLUDE_FILES_MAX = 256;
const SYMLINK_HOPS_MAX = 40;

const FILTER_KEYS = ["clean", "smudge", "process"] as const;
const FILTER_KEY_REGEX = "^filter\\..*\\.(clean|smudge|process)$";
const INCLUDE_KEY_REGEX = "^include(if\\..+)?\\.path$";
const FILTER_ATTRIBUTE = /(?:^|\s)filter=(\S+)/g;
const BRANCH_REF_PREFIX = "refs/heads/";
const EXCLUDE_BLOCK = `\n# Aftermath card worktrees (never edit .gitignore)\n${EXCLUDE_LINE}\n`;
const AFTERMATH_DIR = WORKTREES_DIR.split("/")[0] ?? ".aftermath";
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const EMPTY_TREE: Readonly<Record<string, string>> = {
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};
const ENOENT = "ENOENT";
const EXIT_NOT_ANCESTOR = 1;
const EXIT_CONFIG_NONE = 1;
const LOCK_INITIALIZING = "initializing";
const PATH_PLACEHOLDER = "<path>";
const PROTOCOLS = ["file", "ext", "ssh", "git", "http", "https"] as const;

/** git's own messages under LC_ALL=C, matched after every known path is scrubbed out. */
const BRANCH_EXISTS = /a branch named '[^']*' already exists/;
const DIRTY_REFUSAL = /contains modified or untracked files/;
const LOCKED_REFUSAL = /cannot remove a locked working tree/;
const NOT_A_WORKTREE = /is not a working tree/;
const UNMERGED_REFUSAL = /is not fully merged/;
const CHECKED_OUT_REFUSAL = /(?:checked out|used by worktree) at/;

/** On every call. A child git inherits them through GIT_CONFIG_PARAMETERS. */
const GLOBAL_FLAGS: readonly string[] = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "gc.auto=0",
  "-c",
  "submodule.recurse=false",
  "-c",
  "protocol.allow=never",
  ...PROTOCOLS.flatMap((p) => ["-c", `protocol.${p}.allow=never`]),
  // Nothing under `.git/logs` for the card branch: the only ref writes are refs/heads/aftermath/*.
  "-c",
  "core.logAllRefUpdates=false",
  "-c",
  "core.quotepath=off",
];

/** Every call but the read-only attribute reads: no global/XDG attributes file. */
const NO_ATTRIBUTES_FILE: readonly string[] = ["-c", "core.attributesFile=/dev/null"];
/** `ls-tree -r` and `check-attr` of a whole base tree. */
const TREE_SCAN_MAX_BUFFER = 64 * 1024 * 1024;
/** check-attr values that mean "no value". */
const ATTR_NO_VALUE = new Set(["unspecified", "unset", "set"]);
/** The one filter allowed in a card worktree: `git-lfs clean` passes a pointer file through. */
const ALLOWED_FILTER = "lfs";

type GitFailure = "exit" | "timeout" | "overflow" | "missing";

/** Internal: one git call that did not succeed. Public functions map it to `WorktreeError`. */
class GitRunError {
  readonly _tag = "GitRunError";
  constructor(
    readonly failure: GitFailure,
    readonly exitCode: number | null,
    readonly stderr: string,
  ) {}
}

type GitOpts = {
  readonly timeoutMs?: number;
  readonly maxBuffer?: number;
  /** `GIT_OPTIONAL_LOCKS=0`: a read never takes (or refreshes) the index lock. */
  readonly readOnly?: boolean;
  /**
   * Read the owner's attributes as the owner's own git would (global/XDG attributes file).
   * Only for calls that run no program even with attributes on: `check-attr`, and `status`
   * with every filter driver emptied.
   */
  readonly ownerAttributes?: boolean;
  /** Bytes on stdin. */
  readonly input?: Buffer;
  /**
   * Streams stdout to this callback instead of buffering it: no `maxBuffer` cap applies, and the
   * call succeeds with an empty string (only the timeout bounds it).
   */
  readonly onStdout?: (chunk: Buffer) => void;
  /**
   * Not a worktree-engine call (the per-turn gitlink scan, the diff base): left out of
   * `worktreeEngineGitCalls`, so a root chat's turn counts nothing there.
   */
  readonly notEngine?: boolean;
};

/**
 * Diagnostics (phase 10 T12, `worktreeChat.engineGitCalls`): git invocations the worktree engine
 * has made since start (create, slug pick, facts, exclude, re-attach, restore, status, removal,
 * branch delete, and their safety probes). A count only; exposed by `GetDiagnostics`, which is
 * off outside test runs.
 */
let engineGitCalls = 0;
export const worktreeEngineGitCalls = (): number => engineGitCalls;

type Env = NodeJS.ProcessEnv;
type Reason = WorktreeError["reason"];

const fail = (reason: Reason, tag: string = reason) =>
  Effect.logWarning("worktree failed").pipe(
    Effect.annotateLogs({ reason: tag }),
    Effect.andThen(Effect.fail(new WorktreeError({ reason }))),
  );

/**
 * AFT-601: a `.git` check that failed, as `unsafe-repo` carrying the check's detail (which setting
 * or path, and the command that fixes it) for the owner. The log keeps the issue tag only.
 */
const failUnsafe = (check: Extract<ProjectGitCheck, { ok: false }>) =>
  Effect.logWarning("worktree failed").pipe(
    Effect.annotateLogs({ reason: "unsafe-repo", issue: check.issue }),
    Effect.andThen(Effect.fail(new WorktreeError({ reason: "unsafe-repo", detail: check.detail }))),
  );

/** Timeout → `git-timeout`; anything else → `git-error`. */
const toWorktreeError = (e: GitRunError) =>
  fail(e.failure === "timeout" ? "git-timeout" : "git-error", `git-${e.failure}`);

const isExit = (e: GitRunError) => e.failure === "exit";

const errnoCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "code" in error
    ? (error as { code: unknown }).code
    : undefined;

/** git's stderr with every known path replaced, so a path can never spell a marker. */
const scrub = (stderr: string, paths: readonly string[]): string => {
  let out = stderr;
  for (const p of [...paths].sort((a, b) => b.length - a.length)) {
    if (p !== "") out = out.split(p).join(PATH_PLACEHOLDER);
  }
  return out;
};

/** The inherited env, cleaned: the one shared with the diff (`git/env.ts`). */
const baseEnv = (): Env => gitBaseEnv();

/**
 * Starting a child is synchronous work on the event loop; spawns are serialized one per
 * macrotask so four card starts never stack their spawns into one loop turn.
 */
let spawnTurn: Promise<void> = Promise.resolve();
const nextSpawnTurn = Effect.promise(() => {
  const turn = spawnTurn.then(() => new Promise<void>((resolve) => setImmediate(resolve)));
  spawnTurn = turn;
  return turn;
});

const killGroup = (pid: number | undefined, signal: NodeJS.Signals) => {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
};

/**
 * One git call in `dir`: stdout as UTF-8. git runs in its own process group: a timeout, an
 * overflow or an interrupted fiber signals the whole group (SIGTERM, then SIGKILL), so a
 * checkout child never outlives the call that started it.
 */
const runGit = (
  dir: string,
  args: readonly string[],
  env: Env,
  opts: GitOpts = {},
): Effect.Effect<string, GitRunError> =>
  Effect.sync(() => {
    if (opts.notEngine !== true) engineGitCalls += 1;
  }).pipe(
    Effect.andThen(nextSpawnTurn),
    Effect.andThen(gitBinary),
    Effect.flatMap((git) =>
      Effect.callback<string, GitRunError>((resume, signal) => {
        const maxBuffer = opts.maxBuffer ?? GIT_MAX_BUFFER;
        const flags =
          opts.ownerAttributes === true ? GLOBAL_FLAGS : [...GLOBAL_FLAGS, ...NO_ATTRIBUTES_FILE];
        const child = spawn(git, ["-C", dir, ...flags, ...args], {
          cwd: dir,
          env: opts.readOnly === true ? { ...env, GIT_OPTIONAL_LOCKS: "0" } : env,
          windowsHide: true,
          detached: true,
          stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        });
        if (opts.input !== undefined && child.stdin !== null) {
          child.stdin.on("error", () => {});
          child.stdin.end(opts.input);
        }
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        let outLen = 0;
        let errLen = 0;
        let failure: GitFailure | null = null;
        let done = false;
        let killTimer: NodeJS.Timeout | undefined;
        const stop = (why: GitFailure) => {
          if (failure === null) failure = why;
          killGroup(child.pid, "SIGTERM");
          killTimer ??= setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_GRACE_MS);
        };
        const timer = setTimeout(() => stop("timeout"), opts.timeoutMs ?? GIT_TIMEOUT_MS);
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
          if (spawnError) return resume(Effect.fail(new GitRunError("missing", null, "")));
          if (failure !== null) return resume(Effect.fail(new GitRunError(failure, code, stderr)));
          if (code === 0) return resume(Effect.succeed(Buffer.concat(out).toString("utf8")));
          resume(Effect.fail(new GitRunError("exit", code, stderr)));
        };
        child.on("error", () => finish(null, true));
        child.on("close", (code) => finish(code, false));
        // An interrupted call (a cancel, the app quitting) kills the group and returns only once
        // git is gone, so a rollback that follows never races a checkout still writing files.
        return Effect.promise(() => {
          if (!done) stop("timeout");
          return exited;
        });
      }),
    ),
  );

/** A non-zero exit is `false` (a probe); a timeout/overflow still fails. */
const probe = (dir: string, args: readonly string[], env: Env) =>
  runGit(dir, args, env, { readOnly: true }).pipe(
    Effect.as(true),
    Effect.catchIf(isExit, () => Effect.succeed(false)),
  );

// ---------------------------------------------------------------------------------------------
// Paths: an async walk equal to phase 2's `physicalPath`, cached once per public call.
// ---------------------------------------------------------------------------------------------

const lstatOrNull = async (path: string) => {
  try {
    return await lstat(path);
  } catch (error) {
    if (errnoCode(error) === ENOENT) return null;
    throw error;
  }
};

/** Where the kernel would land `absolute` (symlinks followed before any later `..`). */
const walk = async (absolute: string, budget: { hops: number }): Promise<string> => {
  const { root } = parse(absolute);
  let current = root;
  let exists = true;
  for (const part of absolute.slice(root.length).split(sep)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      // `..` out of a missing directory could climb back past a symlink: fail closed.
      if (!exists) throw new Error("`..` after a missing component");
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    if (!exists) {
      current = next;
      continue;
    }
    const stats = await lstatOrNull(next);
    if (stats === null) {
      exists = false;
      current = next;
      continue;
    }
    if (!stats.isSymbolicLink()) {
      current = next;
      continue;
    }
    budget.hops += 1;
    if (budget.hops > SYMLINK_HOPS_MAX) throw new Error("too many symlink hops");
    const link = await readlink(next);
    current = await walk(isAbsolute(link) ? link : `${current}${sep}${link}`, budget);
    if ((await lstatOrNull(current)) === null) exists = false;
  }
  return current;
};

/** The native realpath of the deepest existing ancestor, plus the missing tail. */
const canonical = async (path: string): Promise<string> => {
  const tail: string[] = [];
  let current = path;
  for (;;) {
    try {
      return join(await realpath(current), ...tail.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) throw new Error("no existing ancestor");
      tail.push(basename(current));
      current = parent;
    }
  }
};

/** One public call's path resolver: each path is walked at most once per call. */
const makeResolver = () => {
  const cache = new Map<string, Promise<string>>();
  const resolveRaw = (path: string): Promise<string> => {
    let hit = cache.get(path);
    if (hit === undefined) {
      hit = walk(path, { hops: 0 }).then(canonical);
      cache.set(path, hit);
    }
    return hit;
  };
  return {
    /** Fails closed (`git-error`, `unresolvable-path`). */
    physical: (path: string) =>
      Effect.tryPromise({ try: () => resolveRaw(path), catch: () => "unresolvable-path" }).pipe(
        Effect.catch((tag: string) => fail("git-error", tag)),
      ),
    /** `null` when it cannot be resolved. */
    physicalOrNull: (path: string) =>
      Effect.promise(() =>
        resolveRaw(path).then(
          (p): string | null => p,
          () => null,
        ),
      ),
  };
};
type Resolver = ReturnType<typeof makeResolver>;

/**
 * `dir`: where new worktrees go (`cardWorktreesDir`, outside the project, AFT-584); `legacyDir`:
 * `<root>/.aftermath/worktrees`, where worktrees made before it live until they are moved.
 */
type Layout = { readonly realRoot: string; readonly dir: string; readonly legacyDir: string };

/** The root's physical path and its worktrees folders (no symlink or `..` on the way). */
const layoutOf = (paths: Resolver, root: string) =>
  Effect.gen(function* () {
    if (!isAbsolute(root)) return yield* fail("unsafe-input", "relative-root");
    // R9-8: every entry point resolves its layout here first; a project whose `.git` is not in
    // its checked shape (a planted `commondir` or config redirect) gets no git command at all.
    const gitCheck = projectGitDir(root);
    if (!gitCheck.ok) return yield* failUnsafe(gitCheck);
    const realRoot = yield* paths.physical(root);
    const dir = cardWorktreesDir(realRoot);
    if ((yield* paths.physical(dir)) !== dir) return yield* fail("git-error", "unsafe-path");
    const legacyDir = legacyCardWorktreesDir(realRoot);
    const layout: Layout = { realRoot, dir, legacyDir };
    return layout;
  });

/** `<worktrees dir>/<slug>`, verified to be exactly that on disk. */
const slugPath = (paths: Resolver, layout: Layout, slug: string, dir: string = layout.dir) =>
  Effect.gen(function* () {
    if (!isSafeSlug(slug)) return yield* fail("unsafe-input", "unsafe-slug");
    const path = join(dir, slug);
    if ((yield* paths.physical(path)) !== path) return yield* fail("git-error", "unsafe-path");
    return path;
  });

/**
 * A stored worktree path: must be `<worktrees dir>/<safe slug>` (or, until it is moved, the
 * legacy `<root>/.aftermath/worktrees/<safe slug>`), physically.
 */
const checkedPath = (paths: Resolver, layout: Layout, path: string) =>
  Effect.gen(function* () {
    const dir = dirname(path);
    if ((dir !== layout.dir && dir !== layout.legacyDir) || join(dir, basename(path)) !== path) {
      return yield* fail("unsafe-input", "path-shape");
    }
    return yield* slugPath(paths, layout, basename(path), dir);
  });

/** The root of a stored card worktree path (new or legacy layout), or `unsafe-input`. */
const rootOfPath = (path: string) => {
  const root = rootOfCardWorktree(path);
  return root === null ? fail("unsafe-input", "path-shape") : Effect.succeed(root);
};

const checkedBranch = (branch: string) =>
  isSafeBranchName(branch) ? Effect.succeed(branch) : fail("unsafe-input", "unsafe-branch");

const checkedSha = (sha: string) =>
  FULL_SHA.test(sha) ? Effect.succeed(sha) : fail("unsafe-input", "unsafe-sha");

const exists = (path: string) =>
  Effect.tryPromise({ try: () => lstatOrNull(path), catch: () => "lstat" }).pipe(
    Effect.map((s) => s !== null),
    Effect.catch((tag: string) => fail("git-error", tag)),
  );

const isDirectory = (path: string) =>
  Effect.promise(() =>
    lstat(path).then(
      (s) => s.isDirectory(),
      () => false,
    ),
  );

const io = <A>(f: () => Promise<A>, tag: string) =>
  Effect.tryPromise({ try: f, catch: () => tag }).pipe(
    Effect.catch((t: string) => fail("git-error", t)),
  );

// ---------------------------------------------------------------------------------------------
// The env for calls that may check out, compare content or run a child git.
// ---------------------------------------------------------------------------------------------

/**
 * git's version, cached per binary: every spawn runs the absolute path `gitBinary` resolved (not
 * whatever PATH names), so the key is that path plus `GIT_EXEC_PATH`. A parsed version is kept for
 * the process: a newer git that the resolution picks later (a retry after a slow login shell, a
 * git installed meanwhile) is a new key and is asked afresh, but an in-place upgrade of the same
 * path is seen only after a restart. An unparsable answer is never cached.
 */
const gitVersions = new Map<string, readonly [number, number]>();
const UNKNOWN_VERSION: readonly [number, number] = [0, 0];
const gitVersionOf = (dir: string, env: Env) =>
  gitBinary.pipe(
    Effect.flatMap((binary) => {
      const key = `${binary}\0${env.GIT_EXEC_PATH ?? ""}`;
      const known = gitVersions.get(key);
      return known !== undefined
        ? Effect.succeed(known)
        : runGit(dir, ["version"], env, { readOnly: true }).pipe(
            Effect.map((out) => {
              const m = /(\d+)\.(\d+)/.exec(out);
              if (m === null) return UNKNOWN_VERSION;
              const v: readonly [number, number] = [Number(m[1]), Number(m[2])];
              gitVersions.set(key, v);
              return v;
            }),
          );
    }),
  );

const versionAtLeast = (v: readonly [number, number], min: readonly [number, number]) =>
  v[0] > min[0] || (v[0] === min[0] && v[1] >= min[1]);

/** Filter driver names from `config --name-only -z` output. */
const driverNames = (out: string, into: Set<string>) => {
  for (const name of out.split("\0")) {
    const key = name.trim();
    const last = key.lastIndexOf(".");
    if (key.toLowerCase().startsWith("filter.") && last > "filter.".length) {
      into.add(key.slice("filter.".length, last));
    }
  }
};

/** An include path as git resolves it: `~/` from HOME, relative to the including file. */
const includeTarget = (value: string, fromFile: string | null): string | null => {
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  if (value.startsWith("~") || value.startsWith("%(")) return null;
  if (isAbsolute(value)) return value;
  return fromFile === null ? null : resolve(dirname(fromFile), value);
};

/** `key\nvalue` records of `config -z --get-regexp` → the values. */
const includeValues = (records: readonly string[]): string[] => {
  const values: string[] = [];
  for (const entry of records) {
    const nl = entry.indexOf("\n");
    if (nl !== -1) values.push(entry.slice(nl + 1));
  }
  return values;
};

/**
 * Every filter driver git could see from `dir`: the active config at every scope, plus every
 * include/includeIf target read with NO condition applied (an `onbranch:aftermath/**` or
 * `gitdir:` include activates only inside the new worktree), recursively.
 */
const configuredDrivers = (dir: string, env: Env, into: Set<string>) =>
  Effect.gen(function* () {
    const ro = { readOnly: true, maxBuffer: LIST_MAX_BUFFER } as const;
    /** Exit 1: no such key, nothing to read. */
    const none = (e: Effect.Effect<string, GitRunError>) =>
      e.pipe(
        Effect.catchIf(
          (x: GitRunError) => isExit(x) && x.exitCode === EXIT_CONFIG_NONE,
          () => Effect.succeed(""),
        ),
        Effect.catch(toWorktreeError),
      );
    driverNames(
      yield* none(
        runGit(dir, ["config", "--name-only", "-z", "--get-regexp", FILTER_KEY_REGEX], env, ro),
      ),
      into,
    );
    const top = yield* none(
      runGit(dir, ["config", "-z", "--show-origin", "--get-regexp", INCLUDE_KEY_REGEX], env, ro),
    );
    const pending: { target: string; depth: number }[] = [];
    const fields = top.split("\0");
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const origin = fields[i] ?? "";
      const from = origin.startsWith("file:") ? resolve(dir, origin.slice("file:".length)) : null;
      for (const value of includeValues([fields[i + 1] ?? ""])) {
        const target = includeTarget(value, from);
        if (target !== null) pending.push({ target, depth: 1 });
      }
    }
    const seen = new Set<string>();
    while (pending.length > 0) {
      const { target, depth } = pending.shift()!;
      if (seen.has(target) || depth > INCLUDE_DEPTH_MAX) continue;
      seen.add(target);
      if (seen.size > INCLUDE_FILES_MAX) return yield* fail("unsupported", "too-many-includes");
      const read = (args: readonly string[]) =>
        runGit(dir, ["config", "-f", target, "-z", ...args], env, ro).pipe(
          Effect.catchIf(isExit, () => Effect.succeed("")),
          Effect.catch(toWorktreeError),
        );
      driverNames(yield* read(["--name-only", "--get-regexp", FILTER_KEY_REGEX]), into);
      const nested = (yield* read(["--get-regexp", INCLUDE_KEY_REGEX])).split("\0");
      for (const value of includeValues(nested)) {
        const next = includeTarget(value, target);
        if (next !== null) pending.push({ target: next, depth: depth + 1 });
      }
    }
  });

/** Filter names any line of `<commonDir>/info/attributes` (or one of its macros) assigns. */
const infoAttributeDrivers = (commonDir: string, into: Set<string>) =>
  Effect.tryPromise({
    try: () => readFile(join(commonDir, "info", "attributes"), "utf8"),
    catch: (error) => errnoCode(error),
  }).pipe(
    Effect.catch((code) =>
      code === ENOENT ? Effect.succeed("") : fail("git-error", "attributes-read"),
    ),
    Effect.map((text) => {
      for (const m of text.matchAll(FILTER_ATTRIBUTE)) if (m[1] !== undefined) into.add(m[1]);
    }),
  );

/**
 * The env for one operation run from `dirs[0]` (reading config in every dir): attributes from
 * the empty tree, and every filter driver found anywhere emptied.
 */
const safeEnv = (dirs: readonly [string, ...string[]]) =>
  Effect.gen(function* () {
    const base = baseEnv();
    const main = dirs[0];
    const fromGit = <A>(e: Effect.Effect<A, GitRunError>) =>
      e.pipe(Effect.catch(toWorktreeError));
    if (!versionAtLeast(yield* fromGit(gitVersionOf(main, base)), ATTR_SOURCE_MIN)) {
      return yield* fail("unsupported", "git-too-old");
    }
    const drivers = new Set<string>();
    const [revOut] = yield* Effect.all(
      [
        fromGit(
          runGit(
            main,
            ["rev-parse", "--show-object-format", "--path-format=absolute", "--git-common-dir"],
            base,
            { readOnly: true },
          ),
        ),
        ...dirs.map((dir) => configuredDrivers(dir, base, drivers)),
      ],
      { concurrency: "unbounded" },
    );
    const [format = "", commonDir = ""] = revOut.trim().split("\n");
    const emptyTree = EMPTY_TREE[format];
    if (emptyTree === undefined) return yield* fail("unsupported", "object-format");
    yield* infoAttributeDrivers(commonDir, drivers);
    // GIT_CONFIG_* rather than `-c`: a driver name may hold `=`.
    const filterEntries: [string, string][] = [];
    for (const driver of drivers) {
      for (const key of FILTER_KEYS) filterEntries.push([`filter.${driver}.${key}`, ""]);
      filterEntries.push([`filter.${driver}.required`, "false"]);
    }
    const withConfig = (start: Env, entries: readonly (readonly [string, string])[]): Env => {
      const out: Env = { ...start };
      entries.forEach(([key, value], n) => {
        out[`GIT_CONFIG_KEY_${n}`] = key;
        out[`GIT_CONFIG_VALUE_${n}`] = value;
      });
      out.GIT_CONFIG_COUNT = String(entries.length);
      return out;
    };
    /** Checkouts and removals: attributes from the empty tree, every driver emptied. */
    const env = withConfig({ ...base, GIT_ATTR_SOURCE: emptyTree }, [
      ["attr.tree", emptyTree],
      ...filterEntries,
    ]);
    /**
     * Reads that must see the owner's real attributes (eol, encoding) and run no program:
     * every driver emptied, attributes as the owner's git reads them.
     */
    const ownerEnv = withConfig(base, filterEntries);
    return { env, ownerEnv, commonDir };
  });

// ---------------------------------------------------------------------------------------------
// Worktrees and refs.
// ---------------------------------------------------------------------------------------------

/** One entry of `worktree list --porcelain -z`. */
type ListedWorktree = {
  readonly path: string;
  /** Physical spelling, resolved once per call; `null` when unresolvable. */
  readonly real: string | null;
  readonly branch: string | null;
  readonly prunable: boolean;
  /** The lock reason (`""` for none given), or `null` when not locked. */
  readonly locked: string | null;
};

/** One entry of `worktree list --porcelain -z` as git prints it (`head`: its HEAD sha, "" for none). */
export type RawWorktree = {
  path: string;
  branch: string | null;
  prunable: boolean;
  locked: string | null;
  head: string;
  detached: boolean;
  bare: boolean;
};

export const parseWorktreeList = (out: string): RawWorktree[] => {
  const raw: RawWorktree[] = [];
  let cur: RawWorktree | null = null;
  for (const field of out.split("\0")) {
    if (field === "") {
      if (cur !== null) raw.push(cur);
      cur = null;
    } else if (field.startsWith("worktree ")) {
      if (cur !== null) raw.push(cur);
      cur = { path: field.slice("worktree ".length), branch: null, prunable: false, locked: null, head: "", detached: false, bare: false };
    } else if (cur !== null) {
      if (field.startsWith("branch ")) {
        const ref = field.slice("branch ".length);
        cur.branch = ref.startsWith(BRANCH_REF_PREFIX) ? ref.slice(BRANCH_REF_PREFIX.length) : ref;
      } else if (field.startsWith("HEAD ")) {
        cur.head = field.slice("HEAD ".length);
      } else if (field === "detached") {
        cur.detached = true;
      } else if (field === "bare") {
        cur.bare = true;
      } else if (field === "prunable" || field.startsWith("prunable ")) {
        cur.prunable = true;
      } else if (field === "locked" || field.startsWith("locked ")) {
        cur.locked = field.slice("locked".length).trim();
      }
    }
  }
  if (cur !== null) raw.push(cur);
  return raw;
};

const listWorktrees = (paths: Resolver, realRoot: string, env: Env) =>
  Effect.gen(function* () {
    const out = yield* runGit(realRoot, ["worktree", "list", "--porcelain", "-z"], env, {
      readOnly: true,
      maxBuffer: LIST_MAX_BUFFER,
    }).pipe(Effect.catch(toWorktreeError));
    const listed: ListedWorktree[] = [];
    for (const w of parseWorktreeList(out)) {
      listed.push({ ...w, real: yield* paths.physicalOrNull(w.path) });
    }
    return listed;
  });

const at = (listed: readonly ListedWorktree[], path: string) =>
  listed.find((w) => w.path === path || w.real === path);

/** Case folding as a case-insensitive filesystem applies it (APFS, NTFS). */
const fold = (s: string): string => s.normalize("NFD").toLowerCase();

/** Two refs that one case-insensitive ref store cannot keep apart (same file, or file/dir). */
const clashes = (a: string, b: string): boolean => {
  const fa = fold(a);
  const fb = fold(b);
  return fa === fb || fa.startsWith(`${fb}/`) || fb.startsWith(`${fa}/`);
};

/** Every branch, loose AND packed (`show-ref --verify` misses a case-folded packed one). */
const headsOf = (realRoot: string, env: Env) =>
  runGit(realRoot, ["for-each-ref", "--format=%(refname)", BRANCH_REF_PREFIX], env, {
    readOnly: true,
    maxBuffer: LIST_MAX_BUFFER,
  }).pipe(
    Effect.map((out) => out.split("\n").filter((r) => r !== "")),
    Effect.catch(toWorktreeError),
  );

const branchClashes = (heads: readonly string[], branch: string) =>
  heads.some((r) => clashes(r, `${BRANCH_REF_PREFIX}${branch}`));

type RefState = "exact" | "absent" | "ambiguous";
/** `ambiguous`: another branch shares its case-folded name, so git could resolve either. */
const refState = (heads: readonly string[], branch: string): RefState => {
  const ref = `${BRANCH_REF_PREFIX}${branch}`;
  if (heads.some((r) => r !== ref && clashes(r, ref))) return "ambiguous";
  return heads.includes(ref) ? "exact" : "absent";
};

/** Single flight per root (create, reattach, remove) and per common dir (the exclude file). */
const locks = new Map<string, Semaphore.Semaphore>();
const singleFlight = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) => {
  let lock = locks.get(key);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    locks.set(key, lock);
  }
  return Semaphore.withPermit(lock, effect);
};

const isAftermathEntry = (path: string): boolean =>
  path === AFTERMATH_DIR || path.startsWith(`${AFTERMATH_DIR}/`);

/** Paths of `status --porcelain=v1 -z` (a rename's second, original path is skipped). */
const statusPaths = (out: string): string[] => {
  const paths: string[] = [];
  const fields = out.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i] ?? "";
    if (field.length < 4) continue;
    const x = field[0];
    paths.push(field.slice(3));
    if (x === "R" || x === "C") i++;
  }
  return paths;
};

export type RepoFacts = {
  readonly commonDir: string;
  readonly headSha: string | null;
  readonly headRef: string | null;
  readonly dirty: boolean;
};

/** The project's git facts. Read-only: no index refresh, no lock, no filter. */
export const repoFacts = (root: string): Effect.Effect<RepoFacts, WorktreeError> =>
  Effect.gen(function* () {
    const paths = makeResolver();
    const { realRoot } = yield* layoutOf(paths, root);
    yield* runGit(realRoot, ["rev-parse", "--show-toplevel"], baseEnv(), { readOnly: true }).pipe(
      Effect.catch((e) => (e.failure === "timeout" ? toWorktreeError(e) : fail("not-git"))),
    );
    const { env, ownerEnv, commonDir } = yield* safeEnv([realRoot]);
    const read = (args: readonly string[]) =>
      runGit(realRoot, args, env, { readOnly: true }).pipe(
        Effect.map((s) => s.trim()),
        Effect.catchIf(isExit, () => Effect.succeed("")),
        Effect.catch(toWorktreeError),
      );
    const headSha = (yield* read(["rev-parse", "--verify", "-q", "HEAD^{commit}"])) || null;
    const headRef = (yield* read(["symbolic-ref", "-q", "--short", "HEAD"])) || null;
    const dirty = yield* runGit(
      realRoot,
      [
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=normal",
        "--ignore-submodules=dirty",
        "--no-renames",
      ],
      // The owner's real attributes (eol, working-tree-encoding) so a racily-clean converted
      // file is compared as the owner's git compares it; every filter driver stays emptied.
      ownerEnv,
      { readOnly: true, ownerAttributes: true },
    ).pipe(
      Effect.map((out) => statusPaths(out).some((p) => !isAftermathEntry(p))),
      // More output than the cap is certainly not empty.
      Effect.catchIf(
        (e: GitRunError) => e.failure === "overflow",
        () => Effect.succeed(true),
      ),
      Effect.catch(toWorktreeError),
    );
    return { commonDir, headSha, headRef, dirty };
  });

export type ProjectReadContext = {
  readonly realRoot: string;
  readonly commonDir: string;
  /** The owner's attributes, every filter driver emptied: reads like `status` run no program. */
  readonly ownerEnv: NodeJS.ProcessEnv;
};

/**
 * C2 (`git/status.ts`, `git/remote.ts`): what a read of the project checkout needs, checked the
 * way `repoFacts` checks it (`layoutOf`: no git at all in an unsafe repo; `not-git` when git does
 * not see a work tree there). Runs no command beyond those checks.
 */
export const projectReadContext = (root: string): Effect.Effect<ProjectReadContext, WorktreeError> =>
  Effect.gen(function* () {
    const paths = makeResolver();
    const { realRoot } = yield* layoutOf(paths, root);
    yield* runGit(realRoot, ["rev-parse", "--show-toplevel"], baseEnv(), { readOnly: true, notEngine: true }).pipe(
      Effect.catch((e) => (e.failure === "timeout" ? toWorktreeError(e) : fail("not-git"))),
    );
    const { ownerEnv, commonDir } = yield* safeEnv([realRoot]);
    return { realRoot, commonDir, ownerEnv };
  });

/**
 * One `/.aftermath/` line in `<commonDir>/info/exclude`, appended once (idempotent). The only
 * write into `.git` this module makes outside `git worktree`. Never `.gitignore`.
 */
export const ensureExcluded = (commonDir: string): Effect.Effect<void, WorktreeError> =>
  Effect.gen(function* () {
    if (!isAbsolute(commonDir)) return yield* fail("unsafe-input", "relative-common-dir");
    const paths = makeResolver();
    const realCommon = yield* paths.physical(commonDir);
    const infoDir = join(realCommon, "info");
    const file = join(infoDir, "exclude");
    // A symlinked `info` or `exclude` would carry the write outside `.git`: refuse.
    if ((yield* paths.physical(file)) !== file) return yield* fail("git-error", "unsafe-path");
    yield* singleFlight(
      `exclude:${realCommon}`,
      Effect.gen(function* () {
        yield* io(() => mkdir(infoDir, { recursive: true }), "exclude-mkdir");
        const current = yield* Effect.tryPromise({
          try: () => readFile(file, "utf8"),
          catch: (error) => errnoCode(error),
        }).pipe(
          Effect.catch((code) =>
            code === ENOENT ? Effect.succeed("") : fail("git-error", "exclude-read"),
          ),
        );
        if (current.split(/\r?\n/).some((line) => line.trim() === EXCLUDE_LINE)) return;
        yield* io(() => appendFile(file, EXCLUDE_BLOCK, { flag: "a" }), "exclude-append");
      }),
    );
  });

/** Whether candidate `c` is free in git and on disk (the DB set is the caller's). */
const slugFree = (
  paths: Resolver,
  layout: Layout,
  heads: readonly string[],
  listed: readonly ListedWorktree[],
  c: string,
  env: Env,
) =>
  Effect.gen(function* () {
    const branch = `${BRANCH_PREFIX}${c}`;
    if (!isSafeSlug(c) || !isSafeBranchName(branch)) return false;
    const formatOk = yield* probe(
      layout.realRoot,
      ["check-ref-format", "--branch", branch],
      env,
    ).pipe(Effect.catch(toWorktreeError));
    if (!formatOk) return false;
    // Never adopt: any branch whose case-folded name collides (loose or packed) takes it.
    if (branchClashes(heads, branch)) return false;
    const path = yield* slugPath(paths, layout, c);
    if (yield* exists(path)) return false;
    // A worktree not yet moved out of the project (AFT-584) still holds its slug.
    const legacy = join(layout.legacyDir, c);
    if (at(listed, legacy) !== undefined || (yield* exists(legacy))) return false;
    return at(listed, path) === undefined;
  });

/**
 * The first candidate of `base` that is free everywhere: not in the DB, a valid branch name,
 * no branch that case-folds onto `refs/heads/aftermath/<c>` (an existing branch is never
 * adopted), no folder at `<root>/.aftermath/worktrees/<c>` and no registered worktree at that
 * path (a stale folder or a registered-but-missing worktree is never reused).
 */
export const pickSlug = (
  root: string,
  base: string,
  takenInDb: ReadonlySet<string>,
): Effect.Effect<string, WorktreeError> =>
  Effect.gen(function* () {
    const paths = makeResolver();
    const layout = yield* layoutOf(paths, root);
    const env = baseEnv();
    const heads = yield* headsOf(layout.realRoot, env);
    const listed = yield* listWorktrees(paths, layout.realRoot, env);
    for (const c of candidates(base)) {
      if (takenInDb.has(c)) continue;
      if (yield* slugFree(paths, layout, heads, listed, c, env)) return c;
    }
    return yield* fail("slug-exhausted");
  });

type CreatedBranch = { readonly name: string; readonly sha: string };

/**
 * Rollback of a failed `worktree add` THIS call ran: the folder it registered (only when the
 * path was free and unregistered before), and the branch it created (only while it still
 * points at the sha it was created at). Best effort: a rollback failure is logged and never
 * hides the original reason.
 */
const rollback = (
  paths: Resolver,
  realRoot: string,
  path: string | null,
  branch: CreatedBranch | null,
  env: Env,
) =>
  Effect.gen(function* () {
    if (path !== null && (yield* exists(path))) {
      const listed = yield* listWorktrees(paths, realRoot, env);
      // One --force: the folder holds nothing but this call's checkout.
      if (at(listed, path) !== undefined) {
        yield* runGit(realRoot, ["worktree", "remove", "--force", path], env);
      }
    }
    if (branch !== null && refState(yield* headsOf(realRoot, env), branch.name) === "exact") {
      const ref = `${BRANCH_REF_PREFIX}${branch.name}`;
      const sha = yield* runGit(realRoot, ["rev-parse", "--verify", "-q", ref], env, {
        readOnly: true,
      }).pipe(
        Effect.map((s) => s.trim()),
        Effect.catchIf(isExit, () => Effect.succeed("")),
      );
      // Compare-and-delete: refuses if the branch moved since (never `branch -D`).
      if (sha === branch.sha) yield* runGit(realRoot, ["update-ref", "-d", ref, branch.sha], env);
    }
    yield* Effect.logInfo("worktree rollback").pipe(Effect.annotateLogs({ reason: "rolled-back" }));
  }).pipe(
    Effect.catch(() =>
      Effect.logWarning("worktree rollback incomplete").pipe(
        Effect.annotateLogs({ reason: "rollback-incomplete" }),
      ),
    ),
  );

/**
 * Runs `add`: a failed add is always rolled back before the error surfaces. An interrupted add
 * (the app quitting mid-checkout) kills git's group, waits for it to exit, then rolls back the
 * same way, so shutdown never waits out a long checkout and leaves nothing half-made.
 */
const addWithRollback = (
  paths: Resolver,
  realRoot: string,
  args: readonly string[],
  env: Env,
  created: {
    /** The folder, when the path was free (and unregistered) before this call. */
    readonly path: string | null;
    /** The branch and the sha it was created at, when this call creates one. */
    readonly branch: CreatedBranch | null;
  },
  knownPaths: readonly string[],
) =>
  runGit(realRoot, args, env, { timeoutMs: WORKTREE_ADD_TIMEOUT_MS }).pipe(
    Effect.asVoid,
    Effect.catch((e) => {
      // git refused because the branch was already there: this call created no branch.
      const branch = BRANCH_EXISTS.test(scrub(e.stderr, knownPaths)) ? null : created.branch;
      return Effect.uninterruptible(rollback(paths, realRoot, created.path, branch, env)).pipe(
        Effect.andThen(toWorktreeError(e)),
      );
    }),
    Effect.onInterrupt(() => rollback(paths, realRoot, created.path, created.branch, env)),
  );

/**
 * Refuses a checkout whose files the empty attribute source would corrupt for the agent.
 * The card worktree is checked out with no attributes, but the agent's own git reads them:
 * a `working-tree-encoding` file would arrive as raw UTF-8 and be committed back as mojibake,
 * and a filter's `clean` would run over raw blob bytes. So any path of `rev` with
 * `working-tree-encoding`, or with a filter other than `lfs` (whose clean passes a pointer
 * through), fails closed as `unsupported` (tag `attr-unsafe-checkout`): the owner can make
 * that worktree with their own git. Read-only: `ls-tree` | `check-attr --source`, which run
 * no program, with the owner's attributes (in-tree, info/attributes, attributes file).
 */
const checkoutAttributesSafe = (realRoot: string, rev: string, ownerEnv: Env) =>
  Effect.gen(function* () {
    const ro = { readOnly: true, ownerAttributes: true, maxBuffer: TREE_SCAN_MAX_BUFFER } as const;
    const files = yield* runGit(realRoot, ["ls-tree", "-r", "-z", "--name-only", rev], ownerEnv, ro).pipe(
      Effect.catch((e) =>
        e.failure === "overflow" ? fail("unsupported", "tree-too-large") : toWorktreeError(e),
      ),
    );
    if (files === "") return;
    const out = yield* runGit(
      realRoot,
      ["check-attr", "--stdin", "-z", `--source=${rev}`, "working-tree-encoding", "filter"],
      ownerEnv,
      { ...ro, input: Buffer.from(files, "utf8") },
    ).pipe(
      Effect.catch((e) =>
        e.failure === "overflow" ? fail("unsupported", "tree-too-large") : toWorktreeError(e),
      ),
    );
    // Records: path NUL attribute NUL value NUL.
    const fields = out.split("\0");
    for (let i = 0; i + 2 < fields.length; i += 3) {
      const attr = fields[i + 1];
      const value = fields[i + 2] ?? "unspecified";
      if (ATTR_NO_VALUE.has(value)) continue;
      if (attr === "working-tree-encoding") {
        return yield* fail("unsupported", "attr-unsafe-checkout");
      }
      if (attr === "filter" && value !== ALLOWED_FILTER) {
        return yield* fail("unsupported", "attr-unsafe-checkout");
      }
    }
  });

/**
 * `git worktree add --no-track -b aftermath/<slug> <path> <baseSha>`. No repo-configured
 * program runs during the checkout. On failure or timeout only what this call created is
 * rolled back, then the original reason surfaces.
 */
export const createWorktree = <R = never>(
  root: string,
  slug: string,
  baseSha: string,
  /**
   * Runs once every check passed, right before `worktree add`, with the exact path and branch
   * the add will make (the caller records them first, so a quit mid-checkout leaves a record).
   */
  beforeAdd: (slot: {
    readonly path: string;
    readonly branch: string;
  }) => Effect.Effect<void, WorktreeError, R> = () => Effect.void as Effect.Effect<void, WorktreeError, R>,
): Effect.Effect<{ readonly path: string; readonly branch: string }, WorktreeError, R> =>
  Effect.gen(function* () {
    const sha = yield* checkedSha(baseSha);
    if (!isSafeSlug(slug)) return yield* fail("unsafe-input", "unsafe-slug");
    const branch = yield* checkedBranch(`${BRANCH_PREFIX}${slug}`);
    const layout = yield* layoutOf(makeResolver(), root);
    return yield* singleFlight(
      `root:${layout.realRoot}`,
      Effect.gen(function* () {
        const { env, ownerEnv, commonDir } = yield* safeEnv([layout.realRoot]);
        yield* checkoutAttributesSafe(layout.realRoot, sha, ownerEnv);
        yield* io(() => mkdir(layout.dir, { recursive: true }), "mkdir");
        // A fresh resolver after the mkdir: `.aftermath` must not have become a symlink.
        const paths = makeResolver();
        const path = yield* slugPath(paths, yield* layoutOf(paths, root), slug);
        if (yield* exists(path)) return yield* fail("git-error", "path-taken");
        if (branchClashes(yield* headsOf(layout.realRoot, env), branch)) {
          return yield* fail("git-error", "branch-taken");
        }
        if (at(yield* listWorktrees(paths, layout.realRoot, env), path) !== undefined) {
          return yield* fail("git-error", "path-registered");
        }
        yield* beforeAdd({ path, branch });
        yield* addWithRollback(
          paths,
          layout.realRoot,
          ["worktree", "add", "--no-track", "-b", branch, path, sha],
          env,
          { path, branch: { name: branch, sha } },
          [path, layout.realRoot, root, commonDir],
        );
        return { path, branch };
      }),
    );
  });

/** An owner branch name `addBranchWorktree` takes: plain ref characters, no card branch. */
const OWNER_BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/-]{1,200}(?<![./])$/;

/**
 * UI v3 P8b "New worktree": a worktree of the owner's existing local `branch` in the project's
 * worktrees folder, as `branch-<slug of the branch>` (the first free candidate). Refused for a
 * card branch, a branch that does not exist, or one already checked out in a worktree. Nothing
 * is created but the folder and git's admin entry; a failed add is rolled back.
 */
export const addBranchWorktree = (root: string, branch: string): Effect.Effect<{ readonly path: string }, WorktreeError> =>
  Effect.gen(function* () {
    if (!OWNER_BRANCH.test(branch) || branch.startsWith(BRANCH_PREFIX)) return yield* fail("unsafe-input", "unsafe-branch");
    const layout = yield* layoutOf(makeResolver(), root);
    return yield* singleFlight(
      `root:${layout.realRoot}`,
      Effect.gen(function* () {
        const { env, ownerEnv, commonDir } = yield* safeEnv([layout.realRoot]);
        const formatOk = yield* probe(layout.realRoot, ["check-ref-format", "--branch", branch], env).pipe(Effect.catch(toWorktreeError));
        if (!formatOk) return yield* fail("unsafe-input", "unsafe-branch");
        const heads = yield* headsOf(layout.realRoot, env);
        if (refState(heads, branch) !== "exact") return yield* fail("branch-missing");
        const sha = (yield* runGit(layout.realRoot, ["rev-parse", "--verify", "-q", `${BRANCH_REF_PREFIX}${branch}^{commit}`], env, {
          readOnly: true,
        }).pipe(Effect.catch(toWorktreeError))).trim();
        if (!FULL_SHA.test(sha)) return yield* fail("branch-missing");
        const before = yield* listWorktrees(makeResolver(), layout.realRoot, env);
        if (before.some((w) => w.branch === branch)) return yield* fail("branch-checked-out");
        yield* checkoutAttributesSafe(layout.realRoot, sha, ownerEnv);
        yield* io(() => mkdir(layout.dir, { recursive: true }), "mkdir");
        const paths = makeResolver();
        const fresh = yield* layoutOf(paths, root);
        const listed = yield* listWorktrees(paths, fresh.realRoot, env);
        let path: string | null = null;
        for (const c of candidates(`branch-${slugify(branch)}`)) {
          if (!isSafeSlug(c)) continue;
          const candidate = yield* slugPath(paths, fresh, c);
          if (yield* exists(candidate)) continue;
          if (at(listed, candidate) !== undefined) continue;
          path = candidate;
          break;
        }
        if (path === null) return yield* fail("slug-exhausted");
        yield* addWithRollback(
          paths,
          fresh.realRoot,
          ["worktree", "add", path, branch],
          env,
          { path, branch: null },
          [path, fresh.realRoot, root, commonDir],
        );
        return { path };
      }),
    );
  });

/**
 * `locked-initializing`: a `worktree add` was killed mid-checkout and git's own lock stays.
 * Removal refuses it (`locked`), and the app may not unlock or prune it: the owner must.
 */
export type WorktreeStatus = "active" | "missing" | "branch-missing" | "locked-initializing";

/** `active`: the folder is there and git lists it. Else whether the branch survives. */
export const worktreeStatus = (
  root: string,
  path: string,
  branch: string,
): Effect.Effect<WorktreeStatus, WorktreeError> =>
  Effect.gen(function* () {
    const name = yield* checkedBranch(branch);
    const paths = makeResolver();
    const layout = yield* layoutOf(paths, root);
    const checked = yield* checkedPath(paths, layout, path);
    const env = baseEnv();
    const here = at(yield* listWorktrees(paths, layout.realRoot, env), checked);
    if (here?.locked === LOCK_INITIALIZING) return "locked-initializing";
    if (here !== undefined && !here.prunable && (yield* isDirectory(checked))) return "active";
    const state = refState(yield* headsOf(layout.realRoot, env), name);
    if (state === "ambiguous") return yield* fail("unsupported", "branch-case-conflict");
    return state === "exact" ? "missing" : "branch-missing";
  });

/** Where the card worktree of `slug` lives (physical spelling) and the branch it would carry. */
export const worktreeSlot = (
  root: string,
  slug: string,
): Effect.Effect<{ readonly path: string; readonly branch: string }, WorktreeError> =>
  Effect.gen(function* () {
    if (!isSafeSlug(slug)) return yield* fail("unsafe-input", "unsafe-slug");
    const branch = yield* checkedBranch(`${BRANCH_PREFIX}${slug}`);
    const paths = makeResolver();
    const path = yield* slugPath(paths, yield* layoutOf(paths, root), slug);
    return { path, branch };
  });

/**
 * Re-attaches a card's worktree to its existing branch (Recreate, re-entry after a removal).
 * Never a second branch: a missing branch is `branch-missing`, a branch live in another
 * worktree is `branch-checked-out`. A registered path whose folder is gone takes `add -f`.
 */
export const reattach = (
  root: string,
  path: string,
  branch: string,
): Effect.Effect<{ readonly path: string; readonly branch: string }, WorktreeError> =>
  Effect.gen(function* () {
    const name = yield* checkedBranch(branch);
    const layout = yield* layoutOf(makeResolver(), root);
    return yield* singleFlight(
      `root:${layout.realRoot}`,
      Effect.gen(function* () {
        const paths = makeResolver();
        const checked = yield* checkedPath(paths, layout, path);
        const { env, ownerEnv, commonDir } = yield* safeEnv([layout.realRoot]);
        const state = refState(yield* headsOf(layout.realRoot, env), name);
        if (state === "absent") return yield* fail("branch-missing");
        if (state === "ambiguous") return yield* fail("unsupported", "branch-case-conflict");
        const listed = yield* listWorktrees(paths, layout.realRoot, env);
        const here = at(listed, checked);
        if (here?.locked === LOCK_INITIALIZING) {
          return yield* fail("git-error", "locked-initializing");
        }
        const folder = yield* exists(checked);
        if (here !== undefined && !here.prunable && folder) {
          if (here.branch === name) return { path: checked, branch: name };
          return yield* fail("git-error", "path-taken");
        }
        if (listed.some((w) => w !== here && w.branch === name && !w.prunable)) {
          return yield* fail("branch-checked-out");
        }
        // A folder that git does not list is a stale one: never reused.
        if (folder) return yield* fail("git-error", "stale-folder");
        const tip = (yield* runGit(
          layout.realRoot,
          ["rev-parse", "--verify", "-q", `${BRANCH_REF_PREFIX}${name}^{commit}`],
          env,
          { readOnly: true },
        ).pipe(Effect.catch(toWorktreeError))).trim();
        if (!FULL_SHA.test(tip)) return yield* fail("branch-missing");
        yield* checkoutAttributesSafe(layout.realRoot, tip, ownerEnv);
        yield* io(() => mkdir(layout.dir, { recursive: true }), "mkdir");
        const fresh = makeResolver();
        const again = yield* slugPath(fresh, yield* layoutOf(fresh, root), basename(checked));
        const args =
          here !== undefined
            ? ["worktree", "add", "-f", again, name]
            : ["worktree", "add", again, name];
        // The folder is rolled back only when this call made the registration too.
        yield* addWithRollback(
          fresh,
          layout.realRoot,
          args,
          env,
          { path: here === undefined ? again : null, branch: null },
          [again, layout.realRoot, root, commonDir],
        );
        return { path: again, branch: name };
      }),
    );
  });

/**
 * The admin dir (`<commonDir>/worktrees/<id>`) whose `gitdir` file names `<path>/.git`, or
 * `null`. Read-only: it is how git itself links a worktree back to its repository.
 */
const adminDirOf = (commonDir: string, path: string) =>
  Effect.promise(async () => {
    const base = join(commonDir, "worktrees");
    let ids: string[];
    try {
      ids = await readdir(base);
    } catch {
      return null;
    }
    const want = join(path, ".git");
    for (const id of ids) {
      try {
        const gitdir = (await readFile(join(base, id, "gitdir"), "utf8")).trim();
        if (gitdir === want || (await canonical(gitdir).catch(() => gitdir)) === want) return join(base, id);
      } catch {
        // Not a worktree admin dir.
      }
    }
    return null;
  });

/**
 * A removal killed mid-way may have deleted the worktree's own `.git` file, after which git
 * lists the tree as prunable and `git -C <path>` would find the ROOT repository instead. The
 * link is written back exactly as git writes it (`gitdir: <admin dir>`), never over a file.
 */
const relinkGitFile = (path: string, admin: string) =>
  Effect.gen(function* () {
    if (yield* exists(join(path, ".git"))) return;
    yield* io(() => writeFile(join(path, ".git"), `gitdir: ${admin}\n`, { flag: "wx" }), "relink");
    yield* Effect.logInfo("worktree relinked").pipe(Effect.annotateLogs({ reason: "git-file-restored" }));
  });

export type RestoreResult = "restored" | "unregistered" | "folder-gone";

/**
 * Recreate of a tree a removal stopped part-way through: the tracked files git already
 * deleted are checked out again from the worktree's own index (`ls-files -d` |
 * `checkout-index -u --stdin`), which never overwrites a file that is still there, so nothing
 * the owner kept is lost. Ignored and untracked files a removal deleted stay gone. Every call
 * names the worktree's admin dir and folder explicitly, so it can never touch the root.
 * `unregistered`: git no longer lists it (re-attach instead); `folder-gone`: listed, no folder
 * (re-attach with `add -f`).
 */
export const restoreWorktree = (
  root: string,
  path: string,
  branch: string,
): Effect.Effect<RestoreResult, WorktreeError> =>
  Effect.gen(function* () {
    const name = yield* checkedBranch(branch);
    const layout = yield* layoutOf(makeResolver(), root);
    return yield* singleFlight(
      `root:${layout.realRoot}`,
      Effect.gen(function* () {
        const paths = makeResolver();
        const checked = yield* checkedPath(paths, layout, path);
        const here = at(yield* listWorktrees(paths, layout.realRoot, baseEnv()), checked);
        if (here === undefined) return "unregistered" as const;
        if (here.branch !== null && here.branch !== name) {
          return yield* fail("unsafe-input", "path-branch-mismatch");
        }
        if (here.locked === LOCK_INITIALIZING) return yield* fail("git-error", "locked-initializing");
        if (!(yield* isDirectory(checked))) return "folder-gone" as const;
        const { env, ownerEnv, commonDir } = yield* safeEnv([layout.realRoot]);
        const admin = yield* adminDirOf(commonDir, checked);
        if (admin === null) return yield* fail("git-error", "admin-dir-missing");
        yield* relinkGitFile(checked, admin);
        const explicit = [`--git-dir=${admin}`, `--work-tree=${checked}`];
        const head = (yield* runGit(layout.realRoot, [...explicit, "rev-parse", "--verify", "-q", "HEAD^{commit}"], env, {
          readOnly: true,
        }).pipe(Effect.catch(toWorktreeError))).trim();
        if (!FULL_SHA.test(head)) return yield* fail("git-error", "no-head");
        yield* checkoutAttributesSafe(layout.realRoot, head, ownerEnv);
        const deleted = yield* runGit(layout.realRoot, [...explicit, "ls-files", "-d", "-z"], env, {
          readOnly: true,
          maxBuffer: TREE_SCAN_MAX_BUFFER,
        }).pipe(Effect.catch(toWorktreeError));
        if (deleted !== "") {
          yield* runGit(layout.realRoot, [...explicit, "checkout-index", "-u", "-z", "--stdin"], env, {
            timeoutMs: WORKTREE_ADD_TIMEOUT_MS,
            input: Buffer.from(deleted, "utf8"),
          }).pipe(Effect.catch(toWorktreeError));
        }
        return "restored" as const;
      }),
    );
  });

/** `git branch -d` after a removal: classified, never a failure (the folder is already gone). */
const deleteMergedBranch = (realRoot: string, name: string, env: Env, known: readonly string[]) =>
  Effect.gen(function* () {
    if (refState(yield* headsOf(realRoot, env), name) !== "exact") return "error" as const;
    return yield* runGit(realRoot, ["branch", "-d", name], env).pipe(
      Effect.as(null),
      Effect.catch((e) => {
        const msg = scrub(e.stderr, known);
        if (isExit(e) && UNMERGED_REFUSAL.test(msg)) return Effect.succeed("unmerged" as const);
        if (isExit(e) && CHECKED_OUT_REFUSAL.test(msg)) {
          return Effect.succeed("checked-out" as const);
        }
        return Effect.succeed("error" as const);
      }),
    );
  }).pipe(Effect.catch(() => Effect.succeed("error" as const)));

/**
 * Entries under `dir` (never following a symlink), up to `REMOVE_COUNT_MAX`; `null` when the
 * cap or the time budget is reached first.
 */
const countEntries = async (dir: string): Promise<number | null> => {
  const started = Date.now();
  let n = 0;
  const stack = [dir];
  while (stack.length > 0) {
    if (n >= REMOVE_COUNT_MAX || Date.now() - started > REMOVE_COUNT_BUDGET_MS) return null;
    const next = stack.pop() as string;
    let entries: Dirent[];
    try {
      entries = await readdir(next, { withFileTypes: true });
    } catch {
      continue;
    }
    n += entries.length;
    for (const e of entries) if (e.isDirectory()) stack.push(join(next, e.name));
  }
  return n;
};

/** The removal timeout of a tree with `entries` entries (`null`: too many to count). */
export const removalTimeoutMs = (entries: number | null): number =>
  entries === null
    ? WORKTREE_REMOVE_MAX_MS
    : Math.min(WORKTREE_REMOVE_MAX_MS, WORKTREE_REMOVE_BASE_MS + entries * WORKTREE_REMOVE_PER_ENTRY_MS);

/**
 * `git worktree remove [--force] <path>` (one `--force` at most, so a locked worktree is still
 * refused), then `git branch -d` when the owner asked. The path must be registered ON that
 * branch (or detached). A refusal is a result, not a failure; once the folder is gone the
 * call never fails (`branchKept: "error"` instead).
 */
export const removeWorktree = (
  root: string,
  path: string,
  branch: string,
  opts: {
    readonly force: boolean;
    readonly deleteBranch: boolean;
    /** Replaces the size-aware timeout (E2E only, to force a half-deleted tree). */
    readonly timeoutMs?: number;
    /** E2E only: waits this long before the delete, so a test can act while a removal runs. */
    readonly holdMs?: number;
    /**
     * Runs right before `git worktree remove` itself: an error before it deleted nothing (the
     * caller puts the row back), an error after it may have deleted part of the tree.
     */
    readonly onDeleting?: () => void;
  },
): Effect.Effect<RemoveWorktreeResult, WorktreeError> =>
  Effect.gen(function* () {
    const name = yield* checkedBranch(branch);
    const layout = yield* layoutOf(makeResolver(), root);
    const rootKey = `root:${layout.realRoot}`;
    // The checks, the relink and the env under the root's single flight; the long delete runs
    // outside it (the DB row is `removing`, so nothing else touches this path), so another
    // card's create in the same project waits only for these short steps.
    const prep = yield* singleFlight(
      rootKey,
      Effect.gen(function* () {
        const paths = makeResolver();
        const checked = yield* checkedPath(paths, layout, path);
        const here = at(yield* listWorktrees(paths, layout.realRoot, baseEnv()), checked);
        if (here === undefined) return yield* fail("worktree-missing");
        if (here.branch !== null && here.branch !== name) {
          return yield* fail("unsafe-input", "path-branch-mismatch");
        }
        // The dirty check git runs in the worktree reads that worktree's config too.
        const folder = yield* isDirectory(checked);
        if (folder) {
          // A retry after a removal killed mid-way: git refuses a tree whose `.git` is gone.
          const common = (yield* runGit(
            layout.realRoot,
            ["rev-parse", "--path-format=absolute", "--git-common-dir"],
            baseEnv(),
            { readOnly: true },
          ).pipe(Effect.catch(toWorktreeError))).trim();
          const admin = yield* adminDirOf(common, checked);
          if (admin !== null) yield* relinkGitFile(checked, admin);
        }
        const { env, commonDir } = yield* safeEnv(
          folder ? [layout.realRoot, checked] : [layout.realRoot],
        );
        return { checked, folder, env, known: [checked, layout.realRoot, root, commonDir, here.path] };
      }),
    );
    const { checked, folder, env, known } = prep;
    const args = opts.force
      ? ["worktree", "remove", "--force", checked]
      : ["worktree", "remove", checked];
    const timeoutMs =
      opts.timeoutMs ??
      removalTimeoutMs(folder ? yield* Effect.promise(() => countEntries(checked)) : 0);
    if (opts.holdMs !== undefined) yield* Effect.sleep(opts.holdMs);
    opts.onDeleting?.();
    const refused = yield* runGit(layout.realRoot, args, env, { timeoutMs }).pipe(
      Effect.as(null),
      Effect.catch((e) => {
        if (!isExit(e)) return toWorktreeError(e);
        const msg = scrub(e.stderr, known);
        if (LOCKED_REFUSAL.test(msg)) return Effect.succeed("locked" as const);
        if (DIRTY_REFUSAL.test(msg)) return Effect.succeed("dirty" as const);
        if (NOT_A_WORKTREE.test(msg)) return fail("worktree-missing");
        return toWorktreeError(e);
      }),
    );
    if (refused !== null) {
      return { removed: false, refused, branchDeleted: false, branchKept: null };
    }
    yield* dropEmptyLegacyDir(layout);
    if (!opts.deleteBranch) {
      return {
        removed: true,
        refused: null,
        branchDeleted: false,
        branchKept: "not-requested" as const,
      };
    }
    const kept = yield* singleFlight(rootKey, deleteMergedBranch(layout.realRoot, name, env, known));
    if (kept === "error") {
      yield* Effect.logWarning("branch kept").pipe(Effect.annotateLogs({ reason: "branch-delete-error" }));
    }
    return { removed: true, refused: null, branchDeleted: kept === null, branchKept: kept };
  });

/**
 * AFT-584: `<root>/.aftermath/worktrees` once it holds nothing (`rmdir`: a folder with anything
 * left in it stays). Nothing new is ever made there.
 */
const dropEmptyLegacyDir = (layout: Layout) =>
  Effect.promise(() => rmdir(layout.legacyDir).then(
    () => undefined,
    () => undefined,
  ));

/** Removes the project's legacy worktrees folder when it is empty (see `dropEmptyLegacyDir`). */
export const removeEmptyLegacyWorktreesDir = (root: string): Effect.Effect<void, WorktreeError> =>
  Effect.flatMap(layoutOf(makeResolver(), root), dropEmptyLegacyDir);

/**
 * AFT-584: a worktree made before it, at `<root>/.aftermath/worktrees/<slug>`, moved to its place
 * outside the project (`cardWorktreesDir`) with `git worktree move` (git rewrites both links).
 * The caller makes sure nothing runs in it. Refused: a path not in the legacy folder, a target
 * already taken, or git's own refusal (a locked tree, submodules): the tree stays where it was
 * and keeps working there. Returns the new path.
 */
export const moveWorktreeOutOfProject = (root: string, path: string): Effect.Effect<string, WorktreeError> =>
  Effect.gen(function* () {
    const layout = yield* layoutOf(makeResolver(), root);
    return yield* singleFlight(
      `root:${layout.realRoot}`,
      Effect.gen(function* () {
        const paths = makeResolver();
        const checked = yield* checkedPath(paths, layout, path);
        if (dirname(checked) !== layout.legacyDir) return yield* fail("unsafe-input", "not-legacy");
        const listed = yield* listWorktrees(paths, layout.realRoot, baseEnv());
        if (at(listed, checked) === undefined) return yield* fail("worktree-missing");
        yield* io(() => mkdir(layout.dir, { recursive: true }), "mkdir");
        const fresh = makeResolver();
        const target = yield* slugPath(fresh, yield* layoutOf(fresh, root), basename(checked));
        if (yield* exists(target)) return yield* fail("git-error", "path-taken");
        const { env } = yield* safeEnv([layout.realRoot, checked]);
        yield* runGit(layout.realRoot, ["worktree", "move", checked, target], env, {
          timeoutMs: WORKTREE_ADD_TIMEOUT_MS,
        }).pipe(Effect.catch(toWorktreeError));
        const gitCheck = worktreeGitDir(layout.realRoot, target);
        if (!gitCheck.ok) return yield* failUnsafe(gitCheck);
        yield* dropEmptyLegacyDir(layout);
        return target;
      }),
    );
  });

/**
 * `git branch -d aftermath/<slug>` for a worktree that is already gone (an orphan whose folder
 * vanished): the same merged-only rule as after a removal, never `-D`. `null`: deleted.
 */
export const deleteCardBranch = (
  root: string,
  branch: string,
): Effect.Effect<"unmerged" | "checked-out" | "error" | null, WorktreeError> =>
  Effect.gen(function* () {
    const name = yield* checkedBranch(branch);
    const layout = yield* layoutOf(makeResolver(), root);
    return yield* singleFlight(
      `root:${layout.realRoot}`,
      Effect.gen(function* () {
        const { env, commonDir } = yield* safeEnv([layout.realRoot]);
        // Already gone: nothing to delete.
        if (refState(yield* headsOf(layout.realRoot, env), name) === "absent") return null;
        return yield* deleteMergedBranch(layout.realRoot, name, env, [layout.realRoot, root, commonDir]);
      }),
    );
  });

const GITLINK_MODE = Buffer.from("160000 ");
const NUL = 0;
const TAB = 0x09;

/** What the gitlink scan found: the paths, nothing to scan (no git binary), or a failure. */
export type GitlinkScan =
  | { readonly kind: "ok"; readonly paths: ReadonlyArray<string> }
  | { readonly kind: "failed" };

/**
 * R9-8d: the gitlink paths (mode 160000) in `workdir`'s index, read with the hardened flags
 * (`ls-files` reads the index only: no submodule recursion, no fsmonitor, no hooks). The output
 * is streamed and only mode-160000 records are kept, so an index of any size is read with flat
 * memory; only `GIT_TIMEOUT_MS` bounds it, and a timeout or any git failure is `failed` (the
 * caller fails closed). A git binary that is not on disk is an empty scan: no git of the owner's
 * can run in the folder either. The caller has checked `workdir`'s links into the project `.git` first.
 */
export const indexGitlinks = (workdir: string): Effect.Effect<GitlinkScan> =>
  Effect.suspend(() => {
    const paths: Array<string> = [];
    let pending: Buffer = Buffer.alloc(0);
    const record = (bytes: Buffer) => {
      if (bytes.length <= GITLINK_MODE.length || !bytes.subarray(0, GITLINK_MODE.length).equals(GITLINK_MODE)) return;
      const tab = bytes.indexOf(TAB);
      if (tab !== -1) paths.push(bytes.subarray(tab + 1).toString("utf8"));
    };
    const onStdout = (chunk: Buffer) => {
      let data = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      let nul = data.indexOf(NUL);
      while (nul !== -1) {
        record(data.subarray(0, nul));
        data = data.subarray(nul + 1);
        nul = data.indexOf(NUL);
      }
      // Only an unfinished record is carried over (one path at most).
      pending = Buffer.from(data);
    };
    return runGit(workdir, ["ls-files", "-s", "-z"], baseEnv(), { readOnly: true, onStdout, notEngine: true }).pipe(
      Effect.map((): GitlinkScan => ({ kind: "ok", paths })),
      // Only a git binary that is not on disk means "nothing to scan" (review R1): any other
      // spawn error (EAGAIN, EMFILE, EACCES, a missing cwd) is a failed scan, so the caller fails
      // closed.
      Effect.catch((error) =>
        error.failure === "missing"
          ? Effect.map(gitBinary, (git): GitlinkScan => (existsSync(git) ? { kind: "failed" } : { kind: "ok", paths: [] }))
          : Effect.succeed<GitlinkScan>({ kind: "failed" }),
      ),
    );
  });

/**
 * The card's diff base: `baseSha` while it is an ancestor of the worktree's HEAD, else (the
 * branch was rebased) `merge-base <baseSha> HEAD`, else `baseSha`.
 */
export const branchPoint = (path: string, baseSha: string): Effect.Effect<string, WorktreeError> =>
  Effect.gen(function* () {
    const sha = yield* checkedSha(baseSha);
    if (!isAbsolute(path)) return yield* fail("unsafe-input", "relative-path");
    const paths = makeResolver();
    const layout = yield* layoutOf(paths, yield* rootOfPath(path));
    const dir = yield* checkedPath(paths, layout, path);
    // R9-8: git runs IN the worktree here, so its own links into the project `.git` are checked.
    const gitCheck = worktreeGitDir(layout.realRoot, dir);
    if (!gitCheck.ok) return yield* failUnsafe(gitCheck);
    const env = baseEnv();
    const ancestor = yield* runGit(dir, ["merge-base", "--is-ancestor", sha, "HEAD"], env, {
      readOnly: true,
      notEngine: true,
    }).pipe(
      Effect.as(true),
      Effect.catchIf(isExit, (e) =>
        Effect.succeed(e.exitCode === EXIT_NOT_ANCESTOR ? false : null),
      ),
      Effect.catch(toWorktreeError),
    );
    if (ancestor !== false) return sha;
    const base = yield* runGit(dir, ["merge-base", sha, "HEAD"], env, { readOnly: true, notEngine: true }).pipe(
      Effect.map((out) => out.trim()),
      Effect.catchIf(isExit, () => Effect.succeed("")),
      Effect.catch(toWorktreeError),
    );
    return FULL_SHA.test(base) ? base : sha;
  });

/**
 * Harness 2026-12-15: the base the diff gates judge the card's change against, so that only what
 * the card itself changed counts. It is the later of two ancestors of the worktree's HEAD:
 *
 * - the card's branch point (`branchPoint` of `baseSha`), and
 * - the merge base of HEAD with `trustedMain`: a main commit the harness itself recorded (the
 *   newest `git_ref_moves` entry of the card's main branch), never the live `refs/heads/<main>`,
 *   which a sandboxed card turn can move (the common git dir is writable to it).
 *
 * Once the card has merged main, the merge base is the later one: what reached the branch with
 * main's commits is main's, not the card's. When main moved on without the harness recording it
 * (an owner's own commit) and the card merged that, the merge base stops at the recorded commit:
 * the rest still counts as the card's change, so the gates hold the card (fail closed). When
 * `baseSha` is no longer a commit (a history rewrite dropped it), the merge base alone. When the
 * two are not in line (the card branched from another branch and merged main), the branch point,
 * as before. No recorded main (null, not a commit): the branch point. Neither: fails.
 */
export const gatesBase = (
  worktreePath: string,
  baseSha: string,
  trustedMain: string | null,
): Effect.Effect<string, WorktreeError> =>
  Effect.gen(function* () {
    const { dir, env } = yield* checkedWorktree(worktreePath);
    const opts = { readOnly: true, notEngine: true } as const;
    const shaOf = (args: ReadonlyArray<string>) =>
      runGit(dir, [...args], env, opts).pipe(
        Effect.map((out): string | null => {
          const sha = out.trim();
          return FULL_SHA.test(sha) ? sha : null;
        }),
        Effect.catchIf(isExit, () => Effect.succeed(null)),
        Effect.catch(toWorktreeError),
      );
    const commit = (sha: string | null) =>
      sha !== null && FULL_SHA.test(sha) ? shaOf(["rev-parse", "--verify", "-q", `${sha}^{commit}`]) : Effect.succeed(null);
    const mainSha = yield* commit(trustedMain);
    const mergeBase = mainSha === null ? null : yield* shaOf(["merge-base", mainSha, "HEAD"]);
    const recorded = yield* commit(baseSha);
    if (recorded === null) return mergeBase ?? (yield* fail("git-error", "base-missing"));
    const point = yield* branchPoint(worktreePath, recorded);
    if (mergeBase === null || mergeBase === point) return point;
    const mainIsLater = yield* runGit(dir, ["merge-base", "--is-ancestor", point, mergeBase], env, opts).pipe(
      Effect.as(true),
      Effect.catchIf(
        (e: GitRunError) => isExit(e) && e.exitCode === EXIT_NOT_ANCESTOR,
        () => Effect.succeed(false),
      ),
      Effect.catch(toWorktreeError),
    );
    return mainIsLater ? mergeBase : point;
  });

/**
 * Harness 2026-12-16: the files main changed in commits the harness has not recorded yet: between
 * `trustedMain` (`gatesBase`'s recorded main) and the live `mainRef` (`main` or
 * `refs/heads/main`), when the live one descends from it (an owner's own commit, which no
 * `git_ref_moves` entry records). Only words for the owner: the live ref is the one a card turn can
 * move, so it never lets a gate through. Empty when there is nothing unrecorded or git cannot say.
 */
export const unrecordedMainChanges = (
  worktreePath: string,
  trustedMain: string | null,
  mainRef: string | null,
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    if (trustedMain === null || !FULL_SHA.test(trustedMain) || mainRef === null || mainRef === "") return [];
    const ref = mainRef.startsWith("refs/heads/") ? mainRef : `refs/heads/${mainRef}`;
    const { dir, env } = yield* checkedWorktree(worktreePath);
    const opts = { readOnly: true, notEngine: true } as const;
    const live = (yield* runGit(dir, ["rev-parse", "--verify", "-q", `${ref}^{commit}`], env, opts)).trim();
    if (!FULL_SHA.test(live) || live === trustedMain) return [];
    yield* runGit(dir, ["merge-base", "--is-ancestor", trustedMain, live], env, opts);
    const out = yield* runGit(dir, ["diff", "--name-only", "-z", "--no-renames", trustedMain, live, "--"], env, opts);
    return out.split("\0").filter((p) => p !== "");
  }).pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<string>>([])));

/** `branchState`'s answer. */
export type BranchState = "reachable" | "unreachable" | "no-commits" | "gone";

/**
 * C1 dispatcher: whether card branch `branch` (made at `baseSha`) is in `into` — a start point:
 * `HEAD` (the root checkout's, where new worktrees branch from), a branch name, or a full sha.
 *
 * - `gone`: `branch` no longer exists.
 * - `no-commits`: its tip is still `baseSha` (a branch with nothing on it proves nothing).
 * - `reachable`: its tip is an ancestor of `into` (`git merge-base --is-ancestor`).
 * - `unreachable`: otherwise, and when `into` does not resolve (fails closed).
 *
 * Read-only; runs in the root checkout. A timeout or an unexpected git error fails.
 */
/**
 * Batched `branchState` across many `(branch, baseSha, into)` pairs in one project root: resolves
 * `layoutOf` once, reads all `refs/heads/*` tips in ONE `for-each-ref`, and for each unique `into`
 * target uses ONE `for-each-ref --merged=<into>` (falling back to concurrent `is-ancestor` only
 * when `into` is a branch ref that failed `--merged`).
 */
export const branchStates = (
  root: string,
  queries: ReadonlyArray<{ readonly key: string; readonly branch: string; readonly baseSha: string; readonly into: string }>,
): Effect.Effect<ReadonlyMap<string, BranchState>, WorktreeError> =>
  Effect.gen(function* () {
    const out = new Map<string, BranchState>();
    if (queries.length === 0) return out;
    const validated: Array<{
      readonly key: string;
      readonly name: string;
      readonly base: string;
      readonly target: string;
    }> = [];
    for (const q of queries) {
      const name = yield* checkedBranch(q.branch);
      const base = yield* checkedSha(q.baseSha);
      const target =
        q.into === "HEAD" || FULL_SHA.test(q.into)
          ? q.into
          : isSafeBranchName(q.into)
            ? `${BRANCH_REF_PREFIX}${q.into}`
            : yield* fail("unsafe-input", "unsafe-into");
      validated.push({ key: q.key, name, base, target });
    }
    const { realRoot } = yield* layoutOf(makeResolver(), root);
    const env = baseEnv();
    const opts = { readOnly: true, notEngine: true } as const;
    const rawRefs = yield* runGit(
      realRoot,
      ["for-each-ref", "--format=%(refname:lstrip=2)%00%(objectname)", BRANCH_REF_PREFIX],
      env,
      opts,
    ).pipe(Effect.catch(toWorktreeError));
    const tips = new Map<string, string>();
    for (const line of rawRefs.split("\n")) {
      if (line === "") continue;
      const nul = line.indexOf("\0");
      if (nul > 0) tips.set(line.slice(0, nul), line.slice(nul + 1).trim());
    }

    const pendingByTarget = new Map<string, Array<{ readonly key: string; readonly name: string; readonly tip: string }>>();
    for (const q of validated) {
      const tip = tips.get(q.name);
      if (tip === undefined || !FULL_SHA.test(tip)) {
        out.set(q.key, "gone");
        continue;
      }
      if (tip === q.base) {
        out.set(q.key, "no-commits");
        continue;
      }
      let bucket = pendingByTarget.get(q.target);
      if (bucket === undefined) {
        bucket = [];
        pendingByTarget.set(q.target, bucket);
      }
      bucket.push({ key: q.key, name: q.name, tip });
    }

    yield* Effect.forEach(
      [...pendingByTarget.entries()],
      ([target, items]) =>
        Effect.gen(function* () {
          const merged = yield* runGit(
            realRoot,
            ["for-each-ref", `--merged=${target}`, "--format=%(refname:lstrip=2)", BRANCH_REF_PREFIX],
            env,
            opts,
          ).pipe(
            Effect.map((s): ReadonlySet<string> | null => {
              const set = new Set<string>();
              for (const line of s.split("\n")) if (line !== "") set.add(line);
              return set;
            }),
            Effect.catchIf(isExit, () => Effect.succeed(null)),
            Effect.catch(toWorktreeError),
          );
          if (merged === null) {
            for (const item of items) out.set(item.key, "unreachable");
            return;
          }
          for (const item of items) out.set(item.key, merged.has(item.name) ? "reachable" : "unreachable");
        }),
      { concurrency: 4, discard: true },
    );
    return out;
  });

export const branchState = (
  root: string,
  branch: string,
  baseSha: string,
  into: string,
): Effect.Effect<BranchState, WorktreeError> =>
  Effect.gen(function* () {
    const name = yield* checkedBranch(branch);
    const base = yield* checkedSha(baseSha);
    const target =
      into === "HEAD" || FULL_SHA.test(into)
        ? into
        : isSafeBranchName(into)
          ? `${BRANCH_REF_PREFIX}${into}`
          : yield* fail("unsafe-input", "unsafe-into");
    const { realRoot } = yield* layoutOf(makeResolver(), root);
    const env = baseEnv();
    const opts = { readOnly: true, notEngine: true } as const;
    const resolve = (ref: string) =>
      runGit(realRoot, ["rev-parse", "--verify", "-q", `${ref}^{commit}`], env, opts).pipe(
        Effect.map((out): string | null => {
          const sha = out.trim();
          return FULL_SHA.test(sha) ? sha : null;
        }),
        Effect.catchIf(isExit, () => Effect.succeed(null)),
        Effect.catch(toWorktreeError),
      );
    const tip = yield* resolve(`${BRANCH_REF_PREFIX}${name}`);
    if (tip === null) return "gone";
    if (tip === base) return "no-commits";
    const start = yield* resolve(target);
    if (start === null) return "unreachable";
    return yield* runGit(realRoot, ["merge-base", "--is-ancestor", tip, start], env, opts).pipe(
      Effect.as<BranchState>("reachable"),
      Effect.catchIf(
        (e: GitRunError) => isExit(e) && e.exitCode === EXIT_NOT_ANCESTOR,
        () => Effect.succeed<BranchState>("unreachable"),
      ),
      Effect.catch(toWorktreeError),
    );
  });

/**
 * Whether the card's change touches a path `matches` accepts: every path changed against its
 * branch point (`branchPoint` of `baseSha`), committed or not, and every untracked file. The
 * lists are streamed (NUL-separated), so their size is no limit.
 */
export const worktreeChangeTouches = (
  path: string,
  baseSha: string,
  matches: (relPath: string) => boolean,
): Effect.Effect<boolean, WorktreeError> =>
  Effect.gen(function* () {
    const base = yield* branchPoint(path, baseSha);
    const paths = makeResolver();
    const layout = yield* layoutOf(paths, yield* rootOfPath(path));
    const dir = yield* checkedPath(paths, layout, path);
    const gitCheck = worktreeGitDir(layout.realRoot, dir);
    if (!gitCheck.ok) return yield* failUnsafe(gitCheck);
    const env = baseEnv();
    let found = false;
    const scan = (args: ReadonlyArray<string>) => {
      const split = nulSplitter();
      const matchesRecord = (r: Buffer) => matches(r.toString("utf8"));
      return runGit(dir, args, env, {
        readOnly: true,
        notEngine: true,
        onStdout: (chunk) => {
          if (found) return;
          if (split.push(chunk).some(matchesRecord)) found = true;
        },
      }).pipe(
        Effect.andThen(
          Effect.sync(() => {
            const last = split.end();
            if (!found && last !== null && matchesRecord(last)) found = true;
          }),
        ),
        Effect.catch(toWorktreeError),
      );
    };
    // Names only (no content, no textconv): no more than `worktreeFingerprint`'s `status` runs.
    yield* scan(["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", base]);
    if (!found) yield* scan(["ls-files", "--others", "--exclude-standard", "-z"]);
    return found;
  });

/** The worktree as a review run found it: its `HEAD` commit and a hash of its contents. */
export interface WorktreeFingerprint {
  readonly head: string;
  /** sha256 over the porcelain status, `git diff HEAD --binary` and the untracked files. */
  readonly treeSha256: string;
}

/** One path the card changed since its base. */
export interface ChangedFile {
  /** Relative to the worktree, as git spells it. */
  readonly path: string;
  /** sha256 of the file as it is now; `null` = deleted. */
  readonly sha256: string | null;
  readonly untracked: boolean;
}

/** `git diff HEAD --binary` streams the whole change, so it gets more than one git call's time. */
const TREE_DIFF_TIMEOUT_MS = 60_000;

const sha256Hex = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** The worktree at `path`, checked as every call here checks it, and the env to run git in it. */
const checkedWorktree = (path: string): Effect.Effect<{ readonly dir: string; readonly env: Env }, WorktreeError> =>
  Effect.gen(function* () {
    if (!isAbsolute(path)) return yield* fail("unsafe-input", "relative-path");
    const paths = makeResolver();
    const layout = yield* layoutOf(paths, yield* rootOfPath(path));
    const dir = yield* checkedPath(paths, layout, path);
    // R9-8: git runs IN the worktree here, so its own links into the project `.git` are checked.
    const gitCheck = worktreeGitDir(layout.realRoot, dir);
    if (!gitCheck.ok) return yield* failUnsafe(gitCheck);
    return { dir, env: baseEnv() };
  });

/**
 * Splits NUL-separated stdout into whole records. Records stay bytes until they are complete: a
 * chunk can end inside a multi-byte UTF-8 character, which decoding per chunk would garble.
 */
const nulSplitter = () => {
  let rest: Buffer = Buffer.alloc(0);
  return {
    push: (chunk: Buffer): Buffer[] => {
      const buf = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
      const out: Buffer[] = [];
      let start = 0;
      for (let i = buf.indexOf(0, start); i !== -1; i = buf.indexOf(0, start)) {
        out.push(buf.subarray(start, i));
        start = i + 1;
      }
      rest = Buffer.from(buf.subarray(start));
      return out;
    },
    /** The record after the last NUL, if any. */
    end: (): Buffer | null => (rest.length === 0 ? null : rest),
  };
};

/**
 * Runs a read-only git call whose stdout is NUL-separated records, and collects them. A record
 * that is not valid UTF-8 (a path no JS string can name) fails closed.
 */
const gitRecords = (
  dir: string,
  args: ReadonlyArray<string>,
  env: Env,
): Effect.Effect<ReadonlyArray<string>, WorktreeError> =>
  Effect.suspend(() => {
    const records: Buffer[] = [];
    const split = nulSplitter();
    return runGit(dir, args, env, {
      readOnly: true,
      notEngine: true,
      onStdout: (chunk) => {
        records.push(...split.push(chunk));
      },
    }).pipe(
      Effect.catch(toWorktreeError),
      Effect.flatMap(() => {
        const last = split.end();
        const all = last === null ? records : [...records, last];
        const decoded = all.map((r) => r.toString("utf8"));
        return decoded.every((s, i) => Buffer.from(s, "utf8").equals(all[i]!))
          ? Effect.succeed(decoded)
          : fail("unsafe-input", "non-utf8-path");
      }),
    );
  });

/**
 * The content hash of `rel` in the worktree `dir`: `null` when nothing is there, a symlink its
 * link text (never followed), a regular file all of its bytes (streamed, any size). Anything it
 * cannot hash fails closed (`unsafe-input`), so a change there is never invisible: an unreadable
 * file, a directory (an untracked nested repo, which `ls-files` lists as `dir/`, or a gitlink),
 * a special file, or a path leading out of the worktree.
 */
/** Files hashed at once by `changedFiles` and `worktreeFingerprint` (results keep git's order). */
const HASH_CONCURRENCY = 16;

const hashWorktreeFile = (dir: string, rel: string, resolvedRoot?: string): Effect.Effect<string | null, WorktreeError> =>
  Effect.promise(async (): Promise<{ readonly sha256: string | null } | { readonly unhashable: string }> => {
    if (rel === "" || isAbsolute(rel) || rel.split("/").includes("..")) return { unhashable: "unsafe-path" };
    if (rel.endsWith("/")) return { unhashable: "nested-repo" };
    const abs = join(dir, rel);
    try {
      const parent = await realpath(dirname(abs));
      const root = resolvedRoot ?? (await realpath(dir));
      if (parent !== root && !parent.startsWith(root + sep)) return { unhashable: "outside" };
      const stat = await lstat(abs);
      if (stat.isSymbolicLink()) return { sha256: sha256Hex(`\0symlink\0${await readlink(abs)}`) };
      if (!stat.isFile()) return { unhashable: "not-a-file" };
      // O_NOFOLLOW: a file swapped for a link after the lstat is refused, not followed.
      const handle = await open(abs, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      try {
        if (!(await handle.stat()).isFile()) return { unhashable: "not-a-file" };
        const hash = createHash("sha256");
        for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
        return { sha256: hash.digest("hex") };
      } finally {
        await handle.close();
      }
    } catch (error) {
      const code = errnoCode(error);
      return code === "ENOENT" || code === "ENOTDIR" ? { sha256: null } : { unhashable: "unreadable" };
    }
  }).pipe(
    Effect.flatMap((r) =>
      "sha256" in r ? Effect.succeed(r.sha256) : fail("unsafe-input", `unhashable-file:${r.unhashable}`),
    ),
  );

/** Which base a diff of the card's change starts from. */
export interface DiffBaseOptions {
  /** A base already worked out (`gatesBase`), used as is; default: `branchPoint` of `baseSha`. */
  readonly base?: string;
  /** Optional predicate for which paths actually need SHA-256 content hashing (non-matching paths return `sha256: null`). */
  readonly hashFilter?: (path: string) => boolean;
}

const diffBaseOf = (worktreePath: string, baseSha: string, opts?: DiffBaseOptions) =>
  opts?.base === undefined ? branchPoint(worktreePath, baseSha) : checkedSha(opts.base);

/**
 * C0 §4: every path the card changed against its branch point (`branchPoint` of `baseSha`) —
 * committed, staged or not, deleted (`sha256: null`), and every untracked file. Renames are
 * listed as a deletion of the old path and an addition of the new one.
 */
export const changedFiles = (
  worktreePath: string,
  baseSha: string,
  opts?: DiffBaseOptions,
): Effect.Effect<ReadonlyArray<ChangedFile>, WorktreeError> =>
  Effect.gen(function* () {
    const base = yield* diffBaseOf(worktreePath, baseSha, opts);
    const { dir, env } = yield* checkedWorktree(worktreePath);
    const [status, untracked, resolvedRoot] = yield* Effect.all(
      [
        gitRecords(
          dir,
          ["diff", "--name-status", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", base, "--"],
          env,
        ),
        gitRecords(dir, ["ls-files", "--others", "--exclude-standard", "-z"], env),
        Effect.promise(() => realpath(dir).catch(() => undefined)),
      ],
      { concurrency: "unbounded" },
    );
    const listed: Array<{ readonly path: string; readonly deleted: boolean; readonly untracked: boolean }> = [];
    for (let i = 0; i + 1 < status.length; i += 2) {
      listed.push({ path: status[i + 1] ?? "", deleted: (status[i] ?? "").startsWith("D"), untracked: false });
    }
    for (const path of untracked) listed.push({ path, deleted: false, untracked: true });
    const hashFilter = opts?.hashFilter;
    // Hashed a few at a time (order kept): one by one, thousands of files take tens of seconds.
    return yield* Effect.forEach(
      listed,
      (f): Effect.Effect<ChangedFile, WorktreeError> =>
        f.deleted || (hashFilter !== undefined && !hashFilter(f.path))
          ? Effect.succeed({ path: f.path, sha256: null, untracked: f.untracked })
          : Effect.map(hashWorktreeFile(dir, f.path, resolvedRoot), (sha256) => ({
              path: f.path,
              sha256,
              untracked: f.untracked,
            })),
      { concurrency: HASH_CONCURRENCY },
    );
  });

/**
 * AFT-565: whether the card has done nothing at all: no path changed against its branch point
 * (committed, staged or not, untracked: what `changedFiles` lists) and no commit of its own since
 * it. Read only; fails when git cannot be read (the caller counts that as "not known").
 */
export const cardHasNoChange = (worktreePath: string, baseSha: string): Effect.Effect<boolean, WorktreeError> =>
  Effect.gen(function* () {
    const base = yield* diffBaseOf(worktreePath, baseSha);
    const { dir, env } = yield* checkedWorktree(worktreePath);
    const changed = yield* gitRecords(dir, ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", base, "--"], env);
    if (changed.some((p) => p !== "")) return false;
    const untracked = yield* gitRecords(dir, ["ls-files", "--others", "--exclude-standard", "-z"], env);
    if (untracked.some((p) => p !== "")) return false;
    const own = yield* gitRecords(dir, ["rev-list", "--count", "HEAD", `^${base}`], env);
    return Number.parseInt((own[0] ?? "").trim(), 10) === 0;
  });

/** One line the card added since its base: its file (as git spells it), 1-based line, text. */
export interface AddedLine {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

/** C0 §3: an untracked (or git-binary) file larger than this is not scanned. */
export const SCAN_FILE_MAX_BYTES = 1024 * 1024;
/** Bytes looked at for a NUL, git's own binary test. */
const BINARY_SNIFF_BYTES = 8_000;

/**
 * The text of `rel` in the worktree `dir` for a scan, or null when there is nothing to scan: gone,
 * a symlink (never followed), larger than `SCAN_FILE_MAX_BYTES`, or binary (a NUL in its first
 * bytes). A path leading out of the worktree, a directory or an unreadable file fails closed.
 */
const scanText = (dir: string, rel: string): Effect.Effect<string | null, WorktreeError> =>
  Effect.promise(async (): Promise<{ readonly text: string | null } | { readonly unreadable: string }> => {
    if (rel === "" || isAbsolute(rel) || rel.split("/").includes("..")) return { unreadable: "unsafe-path" };
    if (rel.endsWith("/")) return { unreadable: "nested-repo" };
    const abs = join(dir, rel);
    try {
      const parent = await realpath(dirname(abs));
      const root = await realpath(dir);
      if (parent !== root && !parent.startsWith(root + sep)) return { unreadable: "outside" };
      const stat = await lstat(abs);
      if (stat.isSymbolicLink()) return { text: null };
      if (!stat.isFile()) return { unreadable: "not-a-file" };
      if (stat.size > SCAN_FILE_MAX_BYTES) return { text: null };
      const handle = await open(abs, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      try {
        const opened = await handle.stat();
        if (!opened.isFile()) return { unreadable: "not-a-file" };
        if (opened.size > SCAN_FILE_MAX_BYTES) return { text: null };
        const bytes = await handle.readFile();
        if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return { text: null };
        return { text: bytes.toString("utf8") };
      } finally {
        await handle.close();
      }
    } catch (error) {
      const code = errnoCode(error);
      return code === "ENOENT" || code === "ENOTDIR" ? { text: null } : { unreadable: "unreadable" };
    }
  }).pipe(
    Effect.flatMap((r) => ("text" in r ? Effect.succeed(r.text) : fail("unsafe-input", `unscannable-file:${r.unreadable}`))),
  );

/** Risk policy: the policy files at the card's base, and the size of its change. */
export interface RiskInputs {
  /** Each policy file at the branch point: its path and text (null: could not be read). */
  readonly policies: ReadonlyArray<{ readonly path: string; readonly text: string | null }>;
  /** Lines added + removed since the branch point, untracked files' lines included; null: unknown (binary, too large). */
  readonly changedLines: number | null;
}

/** At most this many policy files are read (more: the rest count as unreadable). */
export const RISK_POLICY_FILES_MAX = 50;

/**
 * Risk policy: the files `isPolicyFile` names in the card's BASE tree (the branch point of
 * `baseSha`, never the card's own change) with their text (each at most `maxBytes`), and the
 * change's size in lines. Read-only git.
 */
export const riskInputs = (
  worktreePath: string,
  baseSha: string,
  isPolicyFile: (path: string) => boolean,
  maxBytes: number,
): Effect.Effect<RiskInputs, WorktreeError> =>
  Effect.gen(function* () {
    const base = yield* branchPoint(worktreePath, baseSha);
    const { dir, env } = yield* checkedWorktree(worktreePath);
    const tree = yield* gitRecords(dir, ["ls-tree", "-r", "-z", "--name-only", base], env);
    const found = tree.filter(isPolicyFile);
    const policies = yield* Effect.forEach(found, (path, i) =>
      i >= RISK_POLICY_FILES_MAX
        ? Effect.succeed({ path, text: null })
        : runGit(dir, ["show", `${base}:${path}`], env, { readOnly: true, notEngine: true, maxBuffer: maxBytes }).pipe(
            Effect.map((text): { readonly path: string; readonly text: string | null } => ({ path, text })),
            Effect.catch(() => Effect.succeed({ path, text: null })),
          ),
    );
    const numstat = yield* gitRecords(
      dir,
      ["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", base, "--"],
      env,
    );
    let lines: number | null = 0;
    for (const record of numstat) {
      const m = /^(\d+|-)\t(\d+|-)\t/.exec(record);
      if (m === null) continue;
      if (m[1] === "-" || m[2] === "-") {
        lines = null;
        break;
      }
      lines += Number(m[1]) + Number(m[2]);
    }
    if (lines !== null) {
      const untracked = yield* gitRecords(dir, ["ls-files", "--others", "--exclude-standard", "-z"], env);
      for (const rel of untracked) {
        const text = yield* scanText(dir, rel).pipe(Effect.catch(() => Effect.succeed(null)));
        if (text === null) {
          lines = null;
          break;
        }
        lines += text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
      }
    }
    return { policies, changedLines: lines };
  });

/**
 * C0 §3: the untracked nested git repositories in the worktree (`git ls-files --others` lists one
 * as `dir/`), as `dir/`. Their content is another repository's, which no diff of the card covers:
 * the gates name them rather than failing with no reason.
 */
export const untrackedNestedRepos = (worktreePath: string): Effect.Effect<ReadonlyArray<string>, WorktreeError> =>
  Effect.gen(function* () {
    const { dir, env } = yield* checkedWorktree(worktreePath);
    const untracked = yield* gitRecords(dir, ["ls-files", "--others", "--exclude-standard", "-z"], env);
    return untracked.filter((p) => p.endsWith("/"));
  });

/** git's C-quoted path (`"a\tb"`, octal bytes) as the path; an unquoted one as is. */
const unquoteGitPath = (raw: string): string => {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) return raw;
  const body = raw.slice(1, -1);
  const bytes: number[] = [];
  const named: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = body[i + 1] ?? "";
    if (/[0-7]/.test(next)) {
      bytes.push(Number.parseInt(body.slice(i + 1, i + 4), 8) & 0xff);
      i += 3;
    } else {
      bytes.push(named[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
};

/** A `--unified=0` hunk header: the new side's first line and line count. */
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * C0 §3: hands `onLine` every line the card added against its branch point (`branchPoint` of
 * `baseSha`): the `+` lines of `git diff --unified=0` (committed, staged or not), with their
 * new-file line numbers, then every line of each untracked file and of each changed file git
 * calls binary (a `-diff` attribute must not hide text), when it is at most `SCAN_FILE_MAX_BYTES`
 * and has no NUL. The diff is parsed as it streams, so its size is no limit. Lines already at
 * the base are never handed over.
 */
export const scanAddedLines = (
  worktreePath: string,
  baseSha: string,
  onLine: (line: AddedLine) => void,
  opts?: DiffBaseOptions,
): Effect.Effect<void, WorktreeError> =>
  Effect.gen(function* () {
    const base = yield* diffBaseOf(worktreePath, baseSha, opts);
    const { dir, env } = yield* checkedWorktree(worktreePath);
    const diffFlags = ["--no-renames", "--no-ext-diff", "--no-textconv", "--no-color"];
    // `-` `-` in `--numstat`: a file git will not show as text. Each record: `added\tdeleted\tpath`.
    const numstat = yield* gitRecords(dir, ["diff", "--numstat", "-z", ...diffFlags, base, "--"], env);
    const binary = numstat
      .map((r) => /^-\t-\t([\s\S]*)$/.exec(r)?.[1])
      .filter((p): p is string => p !== undefined && p !== "");
    let file: string | null = null;
    let line = 0;
    let oldLeft = 0;
    let newLeft = 0;
    const onDiffLine = (raw: string) => {
      if (newLeft > 0 || oldLeft > 0) {
        if (raw.startsWith("+") && newLeft > 0) {
          if (file !== null) onLine({ file, line, text: raw.slice(1) });
          line += 1;
          newLeft -= 1;
          return;
        }
        if (raw.startsWith("-") && oldLeft > 0) {
          oldLeft -= 1;
          return;
        }
        // `\ No newline at end of file`: no line of either side.
        if (raw.startsWith("\\")) return;
      }
      oldLeft = 0;
      newLeft = 0;
      if (raw.startsWith("diff --git ")) {
        file = null;
      } else if (raw.startsWith("+++ ")) {
        // git ends an unquoted name that holds a space with a TAB (diff.c `name_b_tab`).
        const name = unquoteGitPath(raw.slice(4).replace(/\t$/, ""));
        file = name.startsWith("b/") ? name.slice(2) : null;
      } else {
        const hunk = HUNK_HEADER.exec(raw);
        if (hunk !== null) {
          oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
          newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
          line = Number(hunk[3]);
        }
      }
    };
    let rest: Buffer = Buffer.alloc(0);
    yield* runGit(
      dir,
      ["diff", "--unified=0", "--src-prefix=a/", "--dst-prefix=b/", ...diffFlags, base, "--"],
      env,
      {
        readOnly: true,
        notEngine: true,
        timeoutMs: TREE_DIFF_TIMEOUT_MS,
        onStdout: (chunk) => {
          const buf = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
          let start = 0;
          for (let i = buf.indexOf(10, start); i !== -1; i = buf.indexOf(10, start)) {
            onDiffLine(buf.subarray(start, i).toString("utf8"));
            start = i + 1;
          }
          rest = Buffer.from(buf.subarray(start));
        },
      },
    ).pipe(Effect.catch(toWorktreeError));
    if (rest.length > 0) onDiffLine(rest.toString("utf8"));
    const untracked = yield* gitRecords(dir, ["ls-files", "--others", "--exclude-standard", "-z"], env);
    for (const rel of [...binary, ...untracked]) {
      const text = yield* scanText(dir, rel);
      if (text === null) continue;
      text.split("\n").forEach((t, i) => onLine({ file: rel, line: i + 1, text: t }));
    }
  });

/**
 * Spec decision 2, C0 §4: a fingerprint of the worktree, compared before and after a review
 * run and saved with an approval. It covers `HEAD`, `git status --porcelain=v1 -z` (untracked
 * files one by one), the bytes of every tracked change (`git diff HEAD --binary`, so editing
 * an already-modified file shows) and every untracked file's content hash, in path order.
 * The status, the diff and each file are hashed as they stream, so their size is no limit. An
 * untracked path it cannot hash (unreadable, a nested repo) fails it: the caller fails closed.
 * Uncommitted generated e2e output (`generated-paths.ts`, `e2e/artifacts/**`) is left out: a test
 * run rewrites it, which is no change to what was reviewed. A commit still moves `HEAD`.
 */
export const worktreeFingerprint = (path: string): Effect.Effect<WorktreeFingerprint, WorktreeError> =>
  Effect.gen(function* () {
    const { dir, env } = yield* checkedWorktree(path);
    const head = yield* runGit(dir, ["rev-parse", "--verify", "HEAD^{commit}"], env, {
      readOnly: true,
      notEngine: true,
    }).pipe(
      Effect.map((out) => out.trim()),
      Effect.catch(toWorktreeError),
    );
    if (!FULL_SHA.test(head)) return yield* fail("git-error", "bad-head");
    const streamed = (args: ReadonlyArray<string>, timeoutMs?: number) =>
      Effect.suspend(() => {
        const hash = createHash("sha256");
        return runGit(dir, args, env, {
          readOnly: true,
          notEngine: true,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          onStdout: (chunk) => {
            hash.update(chunk);
          },
        }).pipe(
          Effect.map(() => hash.digest("hex")),
          Effect.catch(toWorktreeError),
        );
      });
    const status = yield* streamed([
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--",
      ...WITHOUT_GENERATED_PATHSPECS,
    ]);
    const diff = yield* streamed(
      [
        "diff",
        "HEAD",
        "--binary",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--",
        ...WITHOUT_GENERATED_PATHSPECS,
      ],
      TREE_DIFF_TIMEOUT_MS,
    );
    const untracked = [
      ...(yield* gitRecords(
        dir,
        ["ls-files", "--others", "--exclude-standard", "-z", "--", ...WITHOUT_GENERATED_PATHSPECS],
        env,
      )),
    ].sort();
    const files = createHash("sha256");
    const hashes = yield* Effect.forEach(untracked, (rel) => hashWorktreeFile(dir, rel), { concurrency: HASH_CONCURRENCY });
    untracked.forEach((rel, i) => files.update(`${rel}\0${hashes[i] ?? "-"}\0`));
    // Each part is hashed on its own and the digests joined, so no part can spell another.
    const treeSha256 = sha256Hex(`${status}\n${diff}\n${files.digest("hex")}\n`);
    return { head, treeSha256 };
  });

/**
 * C0 §4 (Done means committed): the paths `git status` shows against `HEAD` — staged or not,
 * deleted, and every untracked file one by one (`.gitignore` and `info/exclude` respected, so the
 * card's own `.aftermath/` output is not one). Empty: nothing a commit would take.
 */
export const uncommittedPaths = (path: string): Effect.Effect<ReadonlyArray<string>, WorktreeError> =>
  Effect.gen(function* () {
    const { dir, env } = yield* checkedWorktree(path);
    const records = yield* gitRecords(
      dir,
      ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"],
      env,
    );
    // Each record is `XY <path>` (no second path: renames are off).
    return records.filter((r) => r.length > 3).map((r) => r.slice(3));
  });

/** The commit identity when the owner's git config has none (`commitWorktreeChanges`). */
export const HARNESS_COMMITTER = { name: "Aftermath", email: "noreply@aftermath.local" } as const;

/**
 * C0 §4 (Done means committed): commits everything `uncommittedPaths` shows on the card's own
 * branch (`aftermath/<slug>`, checked: never another branch or a detached HEAD) with `message`,
 * and returns the new `HEAD`. Generated e2e output (`generated-paths.ts`, `e2e/artifacts/**`) is
 * never staged: it stays in the tree, uncommitted. `git add -A` takes exactly what the diff gates see: tracked changes
 * and untracked files git does not ignore. An untracked nested repository (which no gate can read)
 * refuses. No hook runs (`core.hooksPath=/dev/null` and `--no-verify`), no signing program
 * (`commit.gpgsign=false`), and every filter driver is emptied (`safeEnv`): no repo-configured
 * program runs. Identity comes from the owner's git config, else `HARNESS_COMMITTER`.
 */
export const commitWorktreeChanges = (path: string, message: string): Effect.Effect<string, WorktreeError> =>
  Effect.gen(function* () {
    if (message.trim() === "" || message.includes("\0")) return yield* fail("unsafe-input", "commit-message");
    if (!isAbsolute(path)) return yield* fail("unsafe-input", "relative-path");
    const paths = makeResolver();
    const layout = yield* layoutOf(paths, yield* rootOfPath(path));
    const dir = yield* checkedPath(paths, layout, path);
    const gitCheck = worktreeGitDir(layout.realRoot, dir);
    if (!gitCheck.ok) return yield* failUnsafe(gitCheck);
    const { ownerEnv } = yield* safeEnv([layout.realRoot]);
    const opts = { notEngine: true } as const;
    const branch = (yield* runGit(dir, ["symbolic-ref", "-q", "HEAD"], ownerEnv, { ...opts, readOnly: true }).pipe(
      Effect.catch(toWorktreeError),
    )).trim();
    if (!branch.startsWith(BRANCH_REF_PREFIX) || !isSafeBranchName(branch.slice(BRANCH_REF_PREFIX.length))) {
      return yield* fail("unsafe-input", "not-card-branch");
    }
    const untracked = yield* gitRecords(dir, ["ls-files", "--others", "--exclude-standard", "-z"], ownerEnv);
    if (untracked.some((p) => p.endsWith("/"))) return yield* fail("unsafe-input", "nested-repo");
    // Generated e2e output (`e2e/artifacts/**`) a test run left is not the card's work: unstaged
    // if an agent staged it, never added, so the commit never carries it (it stays in the tree).
    yield* runGit(dir, ["reset", "-q", "--", ...GENERATED_ONLY_PATHSPECS], ownerEnv, opts).pipe(
      Effect.catch(toWorktreeError),
    );
    yield* runGit(dir, ["add", "-A", "--", ...WITHOUT_GENERATED_PATHSPECS], ownerEnv, {
      ...opts,
      timeoutMs: TREE_DIFF_TIMEOUT_MS,
    }).pipe(Effect.catch(toWorktreeError));
    // The owner's identity when git has one; else the harness's own, so a home with no git
    // identity (a fresh machine, a scratch test home) still gets the commit.
    const configured = (key: string) =>
      runGit(dir, ["config", "--get", key], ownerEnv, { ...opts, readOnly: true }).pipe(
        Effect.map((out) => out.trim() !== ""),
        Effect.catchIf((e: GitRunError) => isExit(e) && e.exitCode === EXIT_CONFIG_NONE, () => Effect.succeed(false)),
        Effect.catch(toWorktreeError),
      );
    const identity = [
      ...((yield* configured("user.name")) ? [] : ["-c", `user.name=${HARNESS_COMMITTER.name}`]),
      ...((yield* configured("user.email")) ? [] : ["-c", `user.email=${HARNESS_COMMITTER.email}`]),
    ];
    yield* runGit(dir, [...identity, "-c", "commit.gpgsign=false", "commit", "--no-verify", "-q", "-F", "-"], ownerEnv, {
      ...opts,
      input: Buffer.from(message, "utf8"),
      timeoutMs: TREE_DIFF_TIMEOUT_MS,
    }).pipe(Effect.catch(toWorktreeError));
    const head = (yield* runGit(dir, ["rev-parse", "--verify", "HEAD^{commit}"], ownerEnv, { ...opts, readOnly: true }).pipe(
      Effect.catch(toWorktreeError),
    )).trim();
    if (!FULL_SHA.test(head)) return yield* fail("git-error", "bad-head");
    return head;
  });

// ---------------------------------------------------------------------------------------------
// C3 merge queue (`git/merge.ts`): git as the harness.
// ---------------------------------------------------------------------------------------------

/** The merge queue's own folder under the project's `.aftermath/` (never a card's cwd). */
export const MERGE_DIR = ".aftermath/merge";

export interface HarnessGit {
  readonly realRoot: string;
  /** Whether `path`'s links into the project `.git` are the ones `worktree add` wrote (`worktreeGitDir`). */
  readonly trustedWorktree: (path: string) => boolean;
  /** A stored card worktree path, checked like every other (`<root>/.aftermath/worktrees/<slug>`). */
  readonly cardDir: (path: string) => Effect.Effect<string, WorktreeError>;
  /**
   * One git call in `dir`: stdout. No hook, no filter driver, attributes from the empty tree (the
   * same env as a checkout of card content); `owner`: the owner's attributes (reads like `status`).
   * A non-zero exit fails `git-error`.
   */
  readonly run: (
    dir: string,
    args: readonly string[],
    opts?: {
      readonly timeoutMs?: number;
      readonly readOnly?: boolean;
      readonly owner?: boolean;
      readonly input?: string;
      /** The most stdout kept, in bytes (`GIT_MAX_BUFFER`); more fails. */
      readonly maxBuffer?: number;
      /** Thread move: `GIT_INDEX_FILE` (a temporary index), added to the hardened env. */
      readonly indexFile?: string;
      /** Turn checkpoints: new objects go into `dir`; `alternate` (the repository's own) is only read. */
      readonly objects?: { readonly dir: string; readonly alternate: string };
    },
  ) => Effect.Effect<string, WorktreeError>;
  /** Like `run`, NUL-separated stdout as records (owner attributes, read-only). */
  readonly records: (dir: string, args: readonly string[]) => Effect.Effect<ReadonlyArray<string>, WorktreeError>;
  /**
   * Exit 0 → `ok`, exit 1 → not `ok` (`merge-base --is-ancestor`, `merge-tree`), with stdout
   * either way (its first `GIT_MAX_BUFFER` bytes); any other end fails.
   */
  readonly test: (
    dir: string,
    args: readonly string[],
    opts?: { readonly timeoutMs?: number },
  ) => Effect.Effect<{ readonly ok: boolean; readonly stdout: string }, WorktreeError>;
  /**
   * One git call whose exit is the answer (`merge-tree`, `merge`): its exit code, stdout (first
   * `GIT_MAX_BUFFER` bytes) and stderr, whatever the code, with every known path in stderr
   * replaced. Only a timeout, an overflow or a missing git fails.
   */
  readonly exec: (
    dir: string,
    args: readonly string[],
    opts?: { readonly timeoutMs?: number },
  ) => Effect.Effect<{ readonly code: number; readonly stdout: string; readonly stderr: string }, WorktreeError>;
  /** `-c user.name=…`, `-c user.email=…` for what the owner's git config lacks (`HARNESS_COMMITTER`). */
  readonly identity: ReadonlyArray<string>;
}

/**
 * C3: the merge queue's git, checked like every entry point (`layoutOf`: no git at all in an
 * unsafe repo). Hooks off (`GLOBAL_FLAGS`), every filter driver emptied, no signing.
 */
const withIndexFile = (env: Env, indexFile: string | undefined): Env =>
  indexFile === undefined ? env : { ...env, GIT_INDEX_FILE: indexFile };
const withObjects = (env: Env, objects: { readonly dir: string; readonly alternate: string } | undefined): Env =>
  objects === undefined ? env : { ...env, GIT_OBJECT_DIRECTORY: objects.dir, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects.alternate };

export const harnessGit = (root: string): Effect.Effect<HarnessGit, WorktreeError> =>
  Effect.gen(function* () {
    const paths = makeResolver();
    const layout = yield* layoutOf(paths, root);
    const { env, ownerEnv } = yield* safeEnv([layout.realRoot]);
    const opts = { notEngine: true } as const;
    const configured = (key: string) =>
      runGit(layout.realRoot, ["config", "--get", key], ownerEnv, { ...opts, readOnly: true }).pipe(
        Effect.map((out) => out.trim() !== ""),
        Effect.catchIf((e: GitRunError) => isExit(e) && e.exitCode === EXIT_CONFIG_NONE, () => Effect.succeed(false)),
        Effect.catch(toWorktreeError),
      );
    const identity = [
      ...((yield* configured("user.name")) ? [] : ["-c", `user.name=${HARNESS_COMMITTER.name}`]),
      ...((yield* configured("user.email")) ? [] : ["-c", `user.email=${HARNESS_COMMITTER.email}`]),
      "-c",
      "commit.gpgsign=false",
    ];
    const harness: HarnessGit = {
      realRoot: layout.realRoot,
      trustedWorktree: (path) => worktreeGitDir(layout.realRoot, path).ok,
      cardDir: (path) =>
        Effect.gen(function* () {
          if (!isAbsolute(path)) return yield* fail("unsafe-input", "relative-path");
          const dir = yield* checkedPath(makeResolver(), layout, path);
          const gitCheck = worktreeGitDir(layout.realRoot, dir);
          if (!gitCheck.ok) return yield* failUnsafe(gitCheck);
          return dir;
        }),
      run: (dir, args, o = {}) =>
        runGit(dir, args, withObjects(withIndexFile(o.owner === true ? ownerEnv : env, o.indexFile), o.objects), {
          ...(o.maxBuffer === undefined ? {} : { maxBuffer: o.maxBuffer }),
          ...opts,
          ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
          ...(o.readOnly === true ? { readOnly: true } : {}),
          ...(o.input === undefined ? {} : { input: Buffer.from(o.input, "utf8") }),
        }).pipe(Effect.catch(toWorktreeError)),
      records: (dir, args) => gitRecords(dir, args, ownerEnv),
      test: (dir, args, o = {}) =>
        Effect.suspend(() => {
          let out = "";
          return runGit(dir, args, env, {
            ...opts,
            ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
            onStdout: (chunk) => {
              if (out.length < GIT_MAX_BUFFER) out += chunk.toString("utf8");
            },
          }).pipe(
            Effect.as(true),
            Effect.catchIf((e: GitRunError) => isExit(e) && e.exitCode === 1, () => Effect.succeed(false)),
            Effect.map((ok) => ({ ok, stdout: out })),
            Effect.catch(toWorktreeError),
          );
        }),
      exec: (dir, args, o = {}) =>
        Effect.suspend(() => {
          let out = "";
          return runGit(dir, args, env, {
            ...opts,
            ...(o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
            onStdout: (chunk) => {
              if (out.length < GIT_MAX_BUFFER) out += chunk.toString("utf8");
            },
          }).pipe(
            Effect.map(() => ({ code: 0, stdout: out, stderr: "" })),
            Effect.catchIf(
              (e: GitRunError) => isExit(e) && e.exitCode !== null,
              (e) => Effect.succeed({ code: e.exitCode ?? 1, stdout: out, stderr: scrub(e.stderr, [layout.realRoot, dir]) }),
            ),
            Effect.catch(toWorktreeError),
          );
        }),
      identity,
    };
    return harness;
  });
