import { execFile } from "node:child_process";
import { appendFile, lstat, mkdir, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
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
import { candidates } from "../kanban/slug.js";
import { physicalPath } from "../fs/physical-path.js";

/*
 * Card worktrees in the owner's repository. What this module may do there is exactly:
 * - `git worktree add --no-track -b aftermath/<slug> <path> <base-sha>`, and the rollback of
 *   that same worktree and branch when the command itself fails;
 * - append one `/.aftermath/` line to `<git-common-dir>/info/exclude`;
 * - `git worktree add [-f] <path> aftermath/<slug>` (Recreate, re-entry after a removal);
 * - `git worktree remove [--force] <path>` and `git branch -d aftermath/<slug>`.
 * Never `.gitignore`, the root's index or HEAD, another branch or worktree, `worktree prune`,
 * `branch -D`, `reset`, `clean` or a `checkout` in the root, and never an adopted branch.
 *
 * Every git call (phase 5's hardening): `execFile` with no shell, `windowsHide`, a timeout and
 * a byte cap; every inherited GIT_* variable dropped; hooks off, fsmonitor off, every
 * configured filter driver emptied (so a checkout runs no smudge/LFS program), submodules
 * never recursed, and no transport at all (`protocol.allow=never` plus `GIT_NO_LAZY_FETCH`),
 * so a partial clone's missing object fails the command instead of fetching it. Every slug,
 * branch and path is re-checked right before the call that names it. Logs carry a reason tag
 * and counts only, never a path, a branch or git output.
 */

export const GIT_TIMEOUT_MS = 10_000;
export const WORKTREE_ADD_TIMEOUT_MS = 120_000;
export const GIT_MAX_BUFFER = 65_536;
/** `worktree list` names every card's worktree: room for every card of a full board. */
const LIST_MAX_BUFFER = BOARD_CARDS_MAX * 4096;

const APP_ENV_PREFIX = "AFTERMATH_";
const GIT_ENV_PREFIX = "GIT_";
/** Kept: a git installed outside its build prefix may need it; it points at no repo data. */
const GIT_ENV_ALLOW = new Set(["GIT_EXEC_PATH"]);
const FILTER_KEYS = ["clean", "smudge", "process"] as const;
const BRANCH_REF_PREFIX = "refs/heads/";
const EXCLUDE_BLOCK = `\n# Aftermath card worktrees (never edit .gitignore)\n${EXCLUDE_LINE}\n`;
const AFTERMATH_DIR = WORKTREES_DIR.split("/")[0] ?? ".aftermath";
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ENOENT = "ENOENT";
const EXIT_NOT_ANCESTOR = 1;

/**
 * On every call. A child git (the dirty check `worktree remove` runs, a checkout's helpers)
 * inherits these through GIT_CONFIG_PARAMETERS.
 */
const GLOBAL_FLAGS = [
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
  // Nothing under `.git/logs` for the card branch: the only ref writes are refs/heads/aftermath/*.
  "-c",
  "core.logAllRefUpdates=false",
  "-c",
  "core.quotepath=off",
] as const;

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
};

type Env = NodeJS.ProcessEnv;

const fail = (reason: WorktreeError["reason"], tag: string = reason) =>
  Effect.logWarning("worktree failed").pipe(
    Effect.annotateLogs({ reason: tag }),
    Effect.andThen(Effect.fail(new WorktreeError({ reason }))),
  );

/** Timeout → `git-timeout`; anything else → `git-error`. */
const toWorktreeError = (e: GitRunError) =>
  fail(e.failure === "timeout" ? "git-timeout" : "git-error", `git-${e.failure}`);

const errnoCode = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "code" in error
    ? (error as { code: unknown }).code
    : undefined;

/** The inherited env, cleaned (phase 5's `baseEnv`). */
const baseEnv = (): Env => {
  const env: Env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith(APP_ENV_PREFIX)) continue;
    if (key.startsWith(GIT_ENV_PREFIX) && !GIT_ENV_ALLOW.has(key)) continue;
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_NO_LAZY_FETCH = "1";
  env.LC_ALL = "C";
  return env;
};

/** `env` plus every named filter driver emptied (`GIT_CONFIG_*`: a driver name may hold `=`). */
const withFiltersEmptied = (env: Env, drivers: ReadonlySet<string>): Env => {
  const out: Env = { ...env };
  let n = 0;
  for (const driver of drivers) {
    for (const key of FILTER_KEYS) {
      out[`GIT_CONFIG_KEY_${n}`] = `filter.${driver}.${key}`;
      out[`GIT_CONFIG_VALUE_${n}`] = "";
      n++;
    }
    out[`GIT_CONFIG_KEY_${n}`] = `filter.${driver}.required`;
    out[`GIT_CONFIG_VALUE_${n}`] = "false";
    n++;
  }
  out.GIT_CONFIG_COUNT = String(n);
  return out;
};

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

/** One git call in `dir`: stdout as UTF-8. Interrupting the fiber kills the child. */
const runGit = (
  dir: string,
  args: readonly string[],
  env: Env,
  opts: GitOpts = {},
): Effect.Effect<string, GitRunError> =>
  nextSpawnTurn.pipe(
    Effect.andThen(
      Effect.callback<string, GitRunError>((resume, signal) => {
        const child = execFile(
          "git",
          ["-C", dir, ...GLOBAL_FLAGS, ...args],
          {
            cwd: dir,
            env: opts.readOnly === true ? { ...env, GIT_OPTIONAL_LOCKS: "0" } : env,
            timeout: opts.timeoutMs ?? GIT_TIMEOUT_MS,
            maxBuffer: opts.maxBuffer ?? GIT_MAX_BUFFER,
            windowsHide: true,
            encoding: "buffer",
            signal,
          },
          (error, stdout, stderr) => {
            if (error === null) return resume(Effect.succeed(stdout.toString("utf8")));
            const e = error as { code?: unknown; killed?: boolean; signal?: unknown };
            const failure: GitFailure =
              e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
                ? "overflow"
                : e.code === ENOENT
                  ? "missing"
                  : e.killed === true && e.signal !== null
                    ? "timeout"
                    : "exit";
            const exitCode = typeof e.code === "number" ? e.code : null;
            resume(Effect.fail(new GitRunError(failure, exitCode, stderr.toString("utf8"))));
          },
        );
        child.stdin?.on("error", () => {});
        child.stdin?.end();
      }),
    ),
  );

/** Like `runGit`, but a non-zero exit is `false` (a probe), and a timeout/overflow still fails. */
const probe = (dir: string, args: readonly string[], env: Env) =>
  runGit(dir, args, env, { readOnly: true }).pipe(
    Effect.as(true),
    Effect.catchIf(
      (e: GitRunError) => e.failure === "exit",
      () => Effect.succeed(false),
    ),
  );

/** Names of every filter driver configured at any scope git reads in `dir`. */
const filterDriversOf = (dir: string, env: Env) =>
  runGit(
    dir,
    ["config", "--name-only", "-z", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"],
    env,
    { readOnly: true, maxBuffer: LIST_MAX_BUFFER },
  ).pipe(
    // Exit 1: nothing configured.
    Effect.catchIf(
      (e: GitRunError) => e.failure === "exit" && e.exitCode === 1,
      () => Effect.succeed(""),
    ),
    Effect.map((out) => {
      const drivers = new Set<string>();
      for (const name of out.split("\0")) {
        const key = name.trim();
        const last = key.lastIndexOf(".");
        if (key.startsWith("filter.") && last > "filter.".length) {
          drivers.add(key.slice("filter.".length, last));
        }
      }
      return drivers;
    }),
  );

/** The env for one operation in `dirs`: cleaned, with every filter driver they configure emptied. */
const envFor = (...dirs: readonly string[]) =>
  Effect.gen(function* () {
    const base = baseEnv();
    const drivers = new Set<string>();
    for (const dir of dirs) for (const d of yield* filterDriversOf(dir, base)) drivers.add(d);
    return withFiltersEmptied(base, drivers);
  });

const io = <A>(f: () => Promise<A>, tag: string) =>
  Effect.tryPromise({ try: f, catch: () => tag }).pipe(
    Effect.catch((t: string) => fail("git-error", t)),
  );

/** `lstat` → whether anything (even a dangling symlink) is there. */
const exists = (path: string) =>
  Effect.tryPromise({
    try: () => lstat(path).then(() => true),
    catch: (error) => errnoCode(error),
  }).pipe(
    Effect.catch((code) => (code === ENOENT ? Effect.succeed(false) : fail("git-error", "lstat"))),
  );

const isDirectory = (path: string) =>
  Effect.promise(() =>
    lstat(path).then(
      (s) => s.isDirectory(),
      () => false,
    ),
  );

/** Where the kernel lands `path` (phase 2's resolver); any failure fails closed. */
const physical = (path: string) =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(physicalPath(path));
    } catch {
      return fail("git-error", "unresolvable-path");
    }
  });

/** The root's physical path and its worktrees folder (no symlink or `..` on the way). */
const layoutOf = (root: string) =>
  Effect.gen(function* () {
    if (!isAbsolute(root)) return yield* fail("git-error", "relative-root");
    const realRoot = yield* physical(root);
    const dir = join(realRoot, WORKTREES_DIR);
    if ((yield* physical(dir)) !== dir) return yield* fail("git-error", "unsafe-path");
    return { realRoot, dir };
  });

/** `<root>/.aftermath/worktrees/<slug>`, verified to be exactly that on disk. */
const slugPath = (layout: { readonly dir: string }, slug: string) =>
  Effect.gen(function* () {
    if (!isSafeSlug(slug)) return yield* fail("git-error", "unsafe-slug");
    const path = join(layout.dir, slug);
    if ((yield* physical(path)) !== path) return yield* fail("git-error", "unsafe-path");
    return path;
  });

/** A stored worktree path: must be `<root>/.aftermath/worktrees/<safe slug>`, physically. */
const checkedPath = (layout: { readonly dir: string }, path: string) =>
  Effect.gen(function* () {
    const checked = yield* slugPath(layout, basename(path));
    if (checked !== path) return yield* fail("git-error", "unsafe-path");
    return checked;
  });

const checkedBranch = (branch: string) =>
  isSafeBranchName(branch) ? Effect.succeed(branch) : fail("git-error", "unsafe-branch");

const checkedSha = (sha: string) =>
  FULL_SHA.test(sha) ? Effect.succeed(sha) : fail("git-error", "unsafe-sha");

/** One entry of `worktree list --porcelain -z`. */
type ListedWorktree = {
  readonly path: string;
  readonly branch: string | null;
  readonly prunable: boolean;
};

const listWorktrees = (realRoot: string, env: Env) =>
  runGit(realRoot, ["worktree", "list", "--porcelain", "-z"], env, {
    readOnly: true,
    maxBuffer: LIST_MAX_BUFFER,
  }).pipe(
    Effect.map((out) => {
      const entries: ListedWorktree[] = [];
      let path: string | null = null;
      let branch: string | null = null;
      let prunable = false;
      const flush = () => {
        if (path !== null) entries.push({ path, branch, prunable });
        path = null;
        branch = null;
        prunable = false;
      };
      for (const field of out.split("\0")) {
        if (field === "") {
          flush();
          continue;
        }
        if (field.startsWith("worktree ")) {
          flush();
          path = field.slice("worktree ".length);
        } else if (field.startsWith("branch ")) {
          const ref = field.slice("branch ".length);
          branch = ref.startsWith(BRANCH_REF_PREFIX) ? ref.slice(BRANCH_REF_PREFIX.length) : ref;
        } else if (field === "prunable" || field.startsWith("prunable ")) {
          prunable = true;
        }
      }
      flush();
      return entries;
    }),
  );

/** Whether `listed` (git's spelling) and `path` (physical) are the same folder. */
const samePath = (listed: string, path: string): boolean => {
  if (listed === path) return true;
  try {
    return physicalPath(listed) === path;
  } catch {
    return false;
  }
};

const branchExists = (realRoot: string, branch: string, env: Env) =>
  probe(realRoot, ["show-ref", "--verify", "--quiet", `${BRANCH_REF_PREFIX}${branch}`], env);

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
  path === `${AFTERMATH_DIR}/` || path === AFTERMATH_DIR || path.startsWith(`${AFTERMATH_DIR}/`);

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

/** The project's git facts. Read-only: no index refresh, no lock. */
export const repoFacts = (root: string): Effect.Effect<RepoFacts, WorktreeError> =>
  Effect.gen(function* () {
    const { realRoot } = yield* layoutOf(root);
    const env = yield* envFor(realRoot).pipe(Effect.catch(() => fail("not-git")));
    yield* runGit(realRoot, ["rev-parse", "--show-toplevel"], env, { readOnly: true }).pipe(
      Effect.catch((e) => (e.failure === "timeout" ? toWorktreeError(e) : fail("not-git"))),
    );
    const commonDir = (yield* runGit(
      realRoot,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      env,
      { readOnly: true },
    ).pipe(Effect.catch(toWorktreeError))).trim();
    const headSha =
      (yield* runGit(realRoot, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], env, {
        readOnly: true,
      }).pipe(
        Effect.catchIf(
          (e: GitRunError) => e.failure === "exit",
          () => Effect.succeed(""),
        ),
        Effect.catch(toWorktreeError),
      )).trim() || null;
    const headRef =
      (yield* runGit(realRoot, ["symbolic-ref", "-q", "--short", "HEAD"], env, {
        readOnly: true,
      }).pipe(
        Effect.catchIf(
          (e: GitRunError) => e.failure === "exit",
          () => Effect.succeed(""),
        ),
        Effect.catch(toWorktreeError),
      )).trim() || null;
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
      env,
      { readOnly: true },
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

/**
 * One `/.aftermath/` line in `<commonDir>/info/exclude`, appended once (idempotent). The only
 * write into `.git` this module makes outside `git worktree`. Never `.gitignore`.
 */
export const ensureExcluded = (commonDir: string): Effect.Effect<void, WorktreeError> =>
  Effect.gen(function* () {
    if (!isAbsolute(commonDir)) return yield* fail("git-error", "relative-common-dir");
    const realCommon = yield* physical(commonDir);
    const infoDir = join(realCommon, "info");
    const file = join(infoDir, "exclude");
    // A symlinked `info` or `exclude` would carry the write outside `.git`: refuse.
    if ((yield* physical(file)) !== file) return yield* fail("git-error", "unsafe-path");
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

/**
 * The first candidate of `base` that is free everywhere: not in the DB, a valid branch name,
 * no `refs/heads/aftermath/<c>` (an existing branch is never adopted), no folder at
 * `<root>/.aftermath/worktrees/<c>` and no registered worktree at that path (a stale folder
 * or a registered-but-missing worktree is never reused).
 */
export const pickSlug = (
  root: string,
  base: string,
  takenInDb: ReadonlySet<string>,
): Effect.Effect<string, WorktreeError> =>
  Effect.gen(function* () {
    const layout = yield* layoutOf(root);
    const env = baseEnv();
    const listed = yield* listWorktrees(layout.realRoot, env).pipe(Effect.catch(toWorktreeError));
    for (const c of candidates(base)) {
      if (takenInDb.has(c) || !isSafeSlug(c)) continue;
      const branch = `${BRANCH_PREFIX}${c}`;
      if (!isSafeBranchName(branch)) continue;
      const formatOk = yield* probe(
        layout.realRoot,
        ["check-ref-format", "--branch", branch],
        env,
      ).pipe(Effect.catch(toWorktreeError));
      if (!formatOk) continue;
      if (yield* branchExists(layout.realRoot, branch, env).pipe(Effect.catch(toWorktreeError))) {
        continue;
      }
      const path = yield* slugPath(layout, c);
      if (yield* exists(path)) continue;
      if (listed.some((w) => samePath(w.path, path))) continue;
      return c;
    }
    return yield* fail("slug-exhausted");
  });

/** Whether `path` is registered in `worktree list` at all (live, locked or prunable). */
const registered = (realRoot: string, path: string, env: Env) =>
  listWorktrees(realRoot, env).pipe(Effect.map((ws) => ws.some((w) => samePath(w.path, path))));

/**
 * Rollback of a failed `worktree add` THIS call ran: the folder it left (only when the path
 * was free before the call), and the branch it created (only while it still points at
 * `baseSha`, i.e. carries no commit). Best effort: a rollback failure is logged, never hides
 * the original reason.
 */
const rollback = (
  realRoot: string,
  path: string | null,
  branch: { readonly name: string; readonly sha: string } | null,
  env: Env,
) =>
  Effect.gen(function* () {
    if (path !== null && (yield* exists(path)) && (yield* registered(realRoot, path, env))) {
      // One --force: the folder holds nothing but this call's checkout.
      yield* runGit(realRoot, ["worktree", "remove", "--force", path], env);
    }
    if (branch !== null) {
      const ref = `${BRANCH_REF_PREFIX}${branch.name}`;
      const at = yield* runGit(realRoot, ["rev-parse", "--verify", "-q", ref], env, {
        readOnly: true,
      }).pipe(
        Effect.map((s) => s.trim()),
        Effect.catchIf(
          (e: GitRunError) => e.failure === "exit",
          () => Effect.succeed(""),
        ),
      );
      // Compare-and-delete: refuses if the branch moved since (never `branch -D`).
      if (at === branch.sha) yield* runGit(realRoot, ["update-ref", "-d", ref, branch.sha], env);
    }
    yield* Effect.logInfo("worktree rollback").pipe(Effect.annotateLogs({ reason: "rolled-back" }));
  }).pipe(
    Effect.catch(() =>
      Effect.logWarning("worktree rollback incomplete").pipe(
        Effect.annotateLogs({ reason: "rollback-incomplete" }),
      ),
    ),
  );

/** Runs `add` uninterruptibly: a failed add is always rolled back before the error surfaces. */
const addWithRollback = (
  realRoot: string,
  args: readonly string[],
  env: Env,
  created: {
    /** The folder, when the path was free (and unregistered) before this call. */
    readonly path: string | null;
    /** The branch and the sha it was created at, when this call creates one. */
    readonly branch: { readonly name: string; readonly sha: string } | null;
  },
) =>
  Effect.uninterruptible(
    runGit(realRoot, args, env, { timeoutMs: WORKTREE_ADD_TIMEOUT_MS }).pipe(
      Effect.asVoid,
      Effect.catch((e) =>
        rollback(realRoot, created.path, created.branch, env).pipe(
          Effect.andThen(toWorktreeError(e)),
        ),
      ),
    ),
  );

/**
 * `git worktree add --no-track -b aftermath/<slug> <path> <baseSha>`. Hooks and filters stay
 * off (no repo-configured program runs during the checkout). On failure or timeout, only what
 * this call created is rolled back, then the original reason surfaces.
 */
export const createWorktree = (
  root: string,
  slug: string,
  baseSha: string,
): Effect.Effect<{ readonly path: string; readonly branch: string }, WorktreeError> =>
  Effect.gen(function* () {
    const layout = yield* layoutOf(root);
    return yield* singleFlight(
      `root:${layout.realRoot}`,
      Effect.gen(function* () {
        const sha = yield* checkedSha(baseSha);
        const branch = yield* checkedBranch(`${BRANCH_PREFIX}${slug}`);
        const env = yield* envFor(layout.realRoot).pipe(Effect.catch(toWorktreeError));
        yield* io(() => mkdir(layout.dir, { recursive: true }), "mkdir");
        // Re-checked after the mkdir: `.aftermath` must not have become a symlink.
        const path = yield* slugPath(yield* layoutOf(root), slug);
        if (yield* exists(path)) return yield* fail("git-error", "path-taken");
        if (yield* branchExists(layout.realRoot, branch, env).pipe(Effect.catch(toWorktreeError))) {
          return yield* fail("git-error", "branch-taken");
        }
        yield* addWithRollback(
          layout.realRoot,
          ["worktree", "add", "--no-track", "-b", branch, path, sha],
          env,
          { path, branch: { name: branch, sha } },
        );
        return { path, branch };
      }),
    );
  });

export type WorktreeStatus = "active" | "missing" | "branch-missing";

/** `active`: the folder is there and git lists it. Else whether the branch survives. */
export const worktreeStatus = (
  root: string,
  path: string,
  branch: string,
): Effect.Effect<WorktreeStatus, WorktreeError> =>
  Effect.gen(function* () {
    const layout = yield* layoutOf(root);
    const checked = yield* checkedPath(layout, path);
    const name = yield* checkedBranch(branch);
    const env = baseEnv();
    if (yield* isDirectory(checked)) {
      const listed = yield* listWorktrees(layout.realRoot, env).pipe(Effect.catch(toWorktreeError));
      if (listed.some((w) => !w.prunable && samePath(w.path, checked))) return "active";
    }
    const has = yield* branchExists(layout.realRoot, name, env).pipe(
      Effect.catch(toWorktreeError),
    );
    return has ? "missing" : "branch-missing";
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
    const layout = yield* layoutOf(root);
    return yield* singleFlight(
      `root:${layout.realRoot}`,
      Effect.gen(function* () {
        const checked = yield* checkedPath(layout, path);
        const name = yield* checkedBranch(branch);
        const env = yield* envFor(layout.realRoot).pipe(Effect.catch(toWorktreeError));
        if (!(yield* branchExists(layout.realRoot, name, env).pipe(Effect.catch(toWorktreeError)))) {
          return yield* fail("branch-missing");
        }
        const listed = yield* listWorktrees(layout.realRoot, env).pipe(
          Effect.catch(toWorktreeError),
        );
        const here = listed.find((w) => samePath(w.path, checked));
        const folder = yield* exists(checked);
        if (here !== undefined && !here.prunable && folder) {
          if (here.branch === name) return { path: checked, branch: name };
          return yield* fail("git-error", "path-taken");
        }
        if (listed.some((w) => w.branch === name && !w.prunable && !samePath(w.path, checked))) {
          return yield* fail("branch-checked-out");
        }
        // A folder that git does not list is a stale one: never reused.
        if (folder) return yield* fail("git-error", "stale-folder");
        yield* io(() => mkdir(layout.dir, { recursive: true }), "mkdir");
        const again = yield* slugPath(yield* layoutOf(root), basename(checked));
        const args =
          here !== undefined
            ? ["worktree", "add", "-f", again, name]
            : ["worktree", "add", again, name];
        // The folder is rolled back only when this call made the registration too.
        yield* addWithRollback(layout.realRoot, args, env, {
          path: here === undefined ? again : null,
          branch: null,
        });
        return { path: again, branch: name };
      }),
    );
  });

const DIRTY_REFUSAL = /contains modified or untracked files/;
const LOCKED_REFUSAL = /locked working tree/;
const NOT_A_WORKTREE = /is not a working tree/;
const UNMERGED_REFUSAL = /not fully merged/;
const CHECKED_OUT_REFUSAL = /checked out at|used by worktree/;

/**
 * `git worktree remove [--force] <path>` (one `--force` at most, so a locked worktree is still
 * refused), then `git branch -d` when the owner asked. A refusal is a result, not a failure.
 */
export const removeWorktree = (
  root: string,
  path: string,
  branch: string,
  opts: { readonly force: boolean; readonly deleteBranch: boolean },
): Effect.Effect<RemoveWorktreeResult, WorktreeError> =>
  Effect.gen(function* () {
    const layout = yield* layoutOf(root);
    return yield* singleFlight(
      `root:${layout.realRoot}`,
      Effect.gen(function* () {
        const checked = yield* checkedPath(layout, path);
        const name = yield* checkedBranch(branch);
        const folder = yield* isDirectory(checked);
        // The dirty check git runs in the worktree reads its config too.
        const env = yield* (folder
          ? envFor(layout.realRoot, checked)
          : envFor(layout.realRoot)
        ).pipe(Effect.catch(toWorktreeError));
        const args = opts.force
          ? ["worktree", "remove", "--force", checked]
          : ["worktree", "remove", checked];
        const removed = yield* runGit(layout.realRoot, args, env).pipe(
          Effect.as(null),
          Effect.catch((e) => {
            if (e.failure !== "exit") return toWorktreeError(e);
            if (LOCKED_REFUSAL.test(e.stderr)) return Effect.succeed("locked" as const);
            if (DIRTY_REFUSAL.test(e.stderr)) return Effect.succeed("dirty" as const);
            if (NOT_A_WORKTREE.test(e.stderr)) return fail("worktree-missing");
            return toWorktreeError(e);
          }),
        );
        if (removed !== null) {
          return { removed: false, refused: removed, branchDeleted: false, branchKept: null };
        }
        if (!opts.deleteBranch) {
          return {
            removed: true,
            refused: null,
            branchDeleted: false,
            branchKept: "not-requested" as const,
          };
        }
        const kept = yield* runGit(layout.realRoot, ["branch", "-d", name], env).pipe(
          Effect.as(null),
          Effect.catch((e) => {
            if (e.failure !== "exit") return toWorktreeError(e);
            if (UNMERGED_REFUSAL.test(e.stderr)) return Effect.succeed("unmerged" as const);
            if (CHECKED_OUT_REFUSAL.test(e.stderr)) return Effect.succeed("checked-out" as const);
            return toWorktreeError(e);
          }),
        );
        return { removed: true, refused: null, branchDeleted: kept === null, branchKept: kept };
      }),
    );
  });

/** A stored worktree path, checked without its root: `<abs>/.aftermath/worktrees/<slug>`. */
const checkedWorktreeOnly = (path: string) =>
  Effect.gen(function* () {
    if (!isAbsolute(path)) return yield* fail("git-error", "relative-path");
    const root = dirname(dirname(dirname(path)));
    const layout = yield* layoutOf(root);
    return yield* checkedPath(layout, path);
  });

/**
 * The card's diff base: `baseSha` while it is an ancestor of the worktree's HEAD, else (the
 * branch was rebased) `merge-base <baseSha> HEAD`, else `baseSha`.
 */
export const branchPoint = (path: string, baseSha: string): Effect.Effect<string, WorktreeError> =>
  Effect.gen(function* () {
    const dir = yield* checkedWorktreeOnly(path);
    const sha = yield* checkedSha(baseSha);
    const env = baseEnv();
    const ancestor = yield* runGit(dir, ["merge-base", "--is-ancestor", sha, "HEAD"], env, {
      readOnly: true,
    }).pipe(
      Effect.as(true),
      Effect.catchIf(
        (e: GitRunError) => e.failure === "exit",
        (e) => Effect.succeed(e.exitCode === EXIT_NOT_ANCESTOR ? false : null),
      ),
      Effect.catch(toWorktreeError),
    );
    if (ancestor !== false) return sha;
    const base = yield* runGit(dir, ["merge-base", sha, "HEAD"], env, { readOnly: true }).pipe(
      Effect.map((out) => out.trim()),
      Effect.catchIf(
        (e: GitRunError) => e.failure === "exit",
        () => Effect.succeed(""),
      ),
      Effect.catch(toWorktreeError),
    );
    return FULL_SHA.test(base) ? base : sha;
  });
