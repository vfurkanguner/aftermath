import { chmod, cp, lstat, mkdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  DIFF_FILE_MAX_BYTES,
  DIFF_MAX_FILES,
  DIFF_TOTAL_MAX_BYTES,
  type DiffFile,
  type LineSelection,
  SCM_CONFLICT_SIDE_MAX,
  SCM_MAX_ENTRIES,
  SCM_MESSAGE_MAX,
  type ScmBranch,
  type ScmEntry,
  ScmRefused,
  type ScmResolution,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { gitBaseEnv } from "../env.js";
import { fetchUpstream, isAllowedRemoteUrl, type RemoteError, type RemoteRunError, runRemoteGit } from "../remote.js";
import { mergeFastForward, moveRef, type RefMoveLog, readHeads } from "../sync.js";
import { patchHash, type SelectError, selectPatch } from "./patch-select.js";
import { isAppPath, isPlainBranchName, isSafeRepoPath } from "./paths.js";
import { type ParsedStatus, parsePorcelainV2 } from "./porcelain-v2.js";

/*
 * Git panel (spec `2026-12-06-git-panel-design.md` §3–§6): the owner's git operations on one
 * repository (the project checkout or a card worktree), already resolved and shape-checked by the
 * caller. Reads use the C2 runner's local read-only mode. Writes run the owner's git: hooks on the
 * project checkout (`ownerHooks`), off in a card worktree (its files are an agent's). The caller
 * holds the engine's `withGit` lock around every write. Failures are `ScmRefused` with an owner
 * message (paths scrubbed, capped); logs carry reason tags only.
 */

export type ScmRepo = {
  readonly projectId: string;
  /** The repository's physical root. */
  readonly dir: string;
  /** The project checkout (owner hooks, ref-move log) rather than a card worktree. */
  readonly isProject: boolean;
  /** TEST ONLY: push/fetch may use a `file://` remote. */
  readonly testAllowFileProtocol?: boolean;
};

/** The Undo stack (`db/scm-undo.ts`), bound to the repo's project and target. */
export interface UndoLog {
  readonly add: (kind: "commit" | "discard", label: string, data: string) => Effect.Effect<number>;
  readonly newestOpen: Effect.Effect<{ readonly id: number; readonly kind: "commit" | "discard"; readonly data: string } | null>;
  readonly markUndone: (id: number) => Effect.Effect<boolean>;
}

const MESSAGE_MAX = 4_000;
const STATUS_MAX_BUFFER = 64 * 1024 * 1024;
/** A commit runs the owner's hooks (lint-staged, tests): give them time. */
const COMMIT_TIMEOUT_MS = 5 * 60_000;
const PUSH_TIMEOUT_MS = 2 * 60_000;
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LOCK_CONTENTION = /Unable to create '[^']*\.lock': File exists/i;
const AUTH_FAILURE =
  /Authentication failed|could not read (?:Username|Password)|terminal prompts disabled|Permission denied \(|Host key verification failed|returned error: 40[13]|Repository not found/i;
const PUSH_REJECTED = /\[rejected\]|non-fast-forward|fetch first|\(stale info\)/i;
const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/\s']*@/gi;
const BINARY = /^Binary files .* differ$|^GIT binary patch$/m;
const EXIT_NONE = 1;

const refused = (reason: ScmRefused["reason"], message: string) => new ScmRefused({ reason, message });

/** git's stderr for the owner: the repo path and URL credentials scrubbed, `hint:` lines dropped, capped. */
export const ownerText = (text: string, dir: string): string => {
  const out = text
    .split(dir)
    .join("<repo>")
    .replace(URL_USERINFO, "$1***@")
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== "" && !l.startsWith("hint:"))
    .join("\n");
  return out.length > MESSAGE_MAX ? `${out.slice(0, MESSAGE_MAX - 1)}…` : out;
};

const env = (): NodeJS.ProcessEnv => ({ ...gitBaseEnv(), GIT_LITERAL_PATHSPECS: "1" });

const toRefused = (repo: ScmRepo, fallback: string) => (e: RemoteRunError): ScmRefused => {
  if (e.failure === "timeout") return refused("timeout", "git did not finish in time");
  if (e.failure === "missing") return refused("git-error", "git is not available");
  if (e.failure === "overflow") return refused("git-error", "git's output was too large");
  if (LOCK_CONTENTION.test(e.stderr)) return refused("busy", "Another git command is running here; try again");
  return refused("git-error", ownerText(e.stderr, repo.dir) || fallback);
};

/** A local read (no locks taken, hooks off). */
const read = (repo: ScmRepo, args: readonly string[], opts: { maxBuffer?: number; acceptExit?: readonly number[] } = {}) =>
  runRemoteGit(repo.dir, args, env(), { mode: "local", readOnly: true, ...opts });

/** `""` when git exits 1 ("no such value"). */
const readValue = (repo: ScmRepo, args: readonly string[]) =>
  read(repo, args).pipe(
    Effect.map((s) => s.trim()),
    Effect.catchIf(
      (e: RemoteRunError) => e.failure === "exit" && e.exitCode === EXIT_NONE,
      () => Effect.succeed(""),
    ),
    Effect.mapError(toRefused(repo, "git could not read the repository")),
  );

/** A local write as the owner: hooks on the project checkout only. */
const write = (repo: ScmRepo, args: readonly string[], opts: { stdin?: string; timeoutMs?: number | null } = {}) =>
  runRemoteGit(repo.dir, args, env(), { mode: "local", ownerHooks: repo.isProject, ...opts });

/**
 * A write that runs the owner's hooks (commit, switch): no literal pathspecs (a hook's own
 * `git diff -- '*.ts'` keeps its glob), and on the project checkout https/ssh allowed (a hook that
 * fetches works; the runner's `-c` flags reach hooks through GIT_CONFIG_PARAMETERS). Its own
 * arguments take no pathspec. In a card worktree no hook runs: local mode as for any write.
 */
const hookedWrite = (repo: ScmRepo, args: readonly string[], opts: { stdin?: string; timeoutMs?: number | null } = {}) =>
  runRemoteGit(repo.dir, args, gitBaseEnv(), { mode: repo.isProject ? "network" : "local", ownerHooks: repo.isProject, ...opts });

const checkPaths = (paths: readonly string[]): Effect.Effect<void, ScmRefused> =>
  paths.length === 0
    ? Effect.fail(refused("bad-path", "No files given"))
    : paths.every((p) => isSafeRepoPath(p) && !isAppPath(p))
      ? Effect.void
      : Effect.fail(refused("bad-path", "A path is not a file in this repository"));

// ---------------------------------------------------------------------------------------------
// S1: status and one file's diff.
// ---------------------------------------------------------------------------------------------

export const readStatus = (repo: ScmRepo): Effect.Effect<ParsedStatus, ScmRefused> =>
  read(repo, ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--ignore-submodules=dirty"], {
    maxBuffer: STATUS_MAX_BUFFER,
  }).pipe(
    Effect.map((out) => parsePorcelainV2(out, SCM_MAX_ENTRIES)),
    Effect.mapError(toRefused(repo, "git status failed")),
  );

/** Fast single-path status lookup (`-- <path>`) to avoid scanning the entire working tree on every file click. */
export const readEntryForPath = (repo: ScmRepo, path: string): Effect.Effect<ScmEntry | undefined, ScmRefused> =>
  checkPaths([path]).pipe(
    Effect.andThen(
      read(repo, ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=dirty", "--", path], {
        maxBuffer: STATUS_MAX_BUFFER,
      }).pipe(
        Effect.map((out) => parsePorcelainV2(out, SCM_MAX_ENTRIES).entries.find((e) => e.path === path)),
        Effect.mapError(toRefused(repo, "git status failed")),
      ),
    ),
  );

/** Counts `+`/`-` lines of a unified patch (headers excluded). */
export const countLines = (patch: string): { additions: number; deletions: number } => {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && line.startsWith("+")) additions += 1;
    else if (inHunk && line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
};

/** One file's patch as the review pane's `DiffFile` (pure). */
export const toDiffFile = (path: string, origPath: string | undefined, patch: string | null, overflow: boolean): DiffFile => {
  const base = origPath !== undefined && origPath !== path ? { path, oldPath: origPath } : { path };
  if (overflow) {
    return { ...base, status: "modified", kind: "too-large", additions: null, deletions: null, patch: null, omitted: "file-too-large" };
  }
  const text = patch ?? "";
  const status: DiffFile["status"] = /^new file mode /m.test(text)
    ? "added"
    : /^deleted file mode /m.test(text)
      ? "deleted"
      : /^rename from /m.test(text)
        ? "renamed"
        : "modified";
  if (BINARY.test(text)) return { ...base, status, kind: "binary", additions: null, deletions: null, patch: null };
  if (/^old mode 120000$|^new mode 120000$|^new file mode 120000$|^deleted file mode 120000$/m.test(text)) {
    return { ...base, status, kind: "symlink", ...countLines(text), patch: text };
  }
  return { ...base, status, kind: "text", ...countLines(text), patch: text === "" ? null : text };
};

const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"];

export const fileDiff = (
  repo: ScmRepo,
  entry: ScmEntry | undefined,
  path: string,
  side: "staged" | "unstaged",
): Effect.Effect<DiffFile, ScmRefused> =>
  Effect.gen(function* () {
    yield* checkPaths([path]);
    const origPath = entry?.origPath;
    const both = origPath === undefined ? [path] : [path, origPath];
    const untracked = entry?.kind === "untracked";
    const args =
      side === "staged"
        ? ["diff", "--cached", ...DIFF_FLAGS, "-M", "--", ...both]
        : untracked
          ? ["diff", "--no-index", ...DIFF_FLAGS, "--", "/dev/null", path]
          : ["diff", ...DIFF_FLAGS, "--", path];
    const out = yield* read(repo, args, { maxBuffer: DIFF_FILE_MAX_BYTES, acceptExit: untracked ? [1] : [] }).pipe(
      Effect.map((patch) => ({ patch, overflow: false })),
      Effect.catchIf(
        (e: RemoteRunError) => e.failure === "overflow",
        () => Effect.succeed({ patch: null, overflow: true }),
      ),
      Effect.mapError(toRefused(repo, "git diff failed")),
    );
    // `--no-index` names the file `b/<path>` against `/dev/null`: the same shape as a new file.
    return toDiffFile(path, side === "staged" ? origPath : undefined, out.patch, out.overflow);
  });

// ---------------------------------------------------------------------------------------------
// S2: stage, unstage, discard, commit, undo.
// ---------------------------------------------------------------------------------------------

export const stage = (repo: ScmRepo, paths: readonly string[]) =>
  checkPaths(paths).pipe(
    Effect.andThen(write(repo, ["add", "-A", "--", ...paths])),
    Effect.mapError((e) => (e instanceof ScmRefused ? e : toRefused(repo, "git add failed")(e))),
    Effect.asVoid,
  );

export const unstage = (repo: ScmRepo, paths: readonly string[], unborn: boolean) =>
  checkPaths(paths).pipe(
    Effect.andThen(
      write(repo, unborn ? ["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ...paths] : ["restore", "--staged", "--", ...paths]),
    ),
    Effect.mapError((e) => (e instanceof ScmRefused ? e : toRefused(repo, "git restore failed")(e))),
    Effect.asVoid,
  );

/** One discarded file: its content before (a blob written to the object store) and after the discard. */
export type DiscardedFile = {
  readonly path: string;
  readonly untracked: boolean;
  /** The working file before the discard; null when there was none (a deleted file). */
  readonly before: { readonly sha: string; readonly mode: string } | null;
  /** What the discard left (raw hash, not written); null when nothing (an untracked file). */
  readonly after: { readonly sha: string; readonly mode: string } | null;
  /**
   * A resolved conflict only: the unmerged index stages before the resolve. Undo puts them back,
   * so the file is a conflict again (not just its markers on disk over a resolved index).
   */
  readonly stages?: ReadonlyArray<{ readonly mode: string; readonly sha: string; readonly stage: 1 | 2 | 3 }>;
};

const OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const INDEX_MODE = /^1[0-7]{5}$/;

/** `git ls-files -u -z -- path`: one stage per record (`mode sha stage\tpath`). */
const unmergedStages = (repo: ScmRepo, path: string) =>
  read(repo, ["ls-files", "-u", "-z", "--", path]).pipe(
    Effect.mapError(toRefused(repo, "git could not read the conflict")),
    Effect.map((out) =>
      out
        .split("\0")
        .map((rec) => /^(\d+) ([0-9a-f]+) ([123])\t(.*)$/s.exec(rec))
        .filter((m): m is RegExpExecArray => m !== null && m[4] === path)
        .map((m) => ({ mode: m[1] ?? "", sha: m[2] ?? "", stage: Number(m[3]) as 1 | 2 | 3 })),
    ),
  );

const fsOk = <A>(f: () => Promise<A>) =>
  Effect.promise(() =>
    f().then(
      (value) => Option.some(value),
      () => Option.none<A>(),
    ),
  );

/** Whether a repo-relative path can safely travel unquoted over `git hash-object --stdin-paths`. */
const PLAIN_STDIN_PATH = /^[^\n"\\]+$/;

/** The working file's raw content as a blob (`write`: stored in the object store), or null when absent. */
const snapshotOf = (repo: ScmRepo, path: string, store: boolean) =>
  Effect.gen(function* () {
    const full = join(repo.dir, path);
    const st = yield* fsOk(() => lstat(full));
    if (Option.isNone(st)) return null;
    const w = store ? ["-w"] : [];
    if (st.value.isSymbolicLink()) {
      const target = yield* fsOk(() => readlink(full));
      if (Option.isNone(target)) return null;
      const sha = yield* runRemoteGit(repo.dir, ["hash-object", ...w, "--no-filters", "--stdin"], env(), {
        mode: "local",
        stdin: target.value,
      }).pipe(Effect.mapError(toRefused(repo, "git could not snapshot a file")));
      return { sha: sha.trim(), mode: "120000" };
    }
    if (!st.value.isFile()) return yield* Effect.fail(refused("not-allowed", `${path} is not a regular file`));
    const sha = yield* (store ? write : read)(repo, ["hash-object", ...w, "--no-filters", "--", path]).pipe(
      Effect.mapError(toRefused(repo, "git could not snapshot a file")),
    );
    return { sha: sha.trim(), mode: (st.value.mode & 0o111) !== 0 ? "100755" : "100644" };
  });

/**
 * Snapshots many working files in one `git hash-object --stdin-paths` spawn for normal regular
 * files, falling back to `snapshotOf` only for symlinks or paths needing quoting.
 */
const snapshotsOf = (
  repo: ScmRepo,
  paths: readonly string[],
  store: boolean,
  opts: { readonly fallbackOnError?: boolean } = {},
): Effect.Effect<Map<string, DiscardedFile["before"]>, ScmRefused> =>
  Effect.gen(function* () {
    const out = new Map<string, DiscardedFile["before"]>();
    if (paths.length === 0) return out;
    const stats = yield* Effect.promise(() =>
      Promise.all(
        paths.map(async (path) => {
          const st = await lstat(join(repo.dir, path)).catch(() => null);
          return { path, st };
        }),
      ),
    );
    const batch: Array<{ readonly path: string; readonly mode: string }> = [];
    const single: string[] = [];
    for (const { path, st } of stats) {
      if (st === null) {
        out.set(path, null);
      } else if (st.isSymbolicLink()) {
        single.push(path);
      } else if (!st.isFile()) {
        if (opts.fallbackOnError) out.set(path, { sha: "?", mode: "?" });
        else return yield* Effect.fail(refused("not-allowed", `${path} is not a regular file`));
      } else if (PLAIN_STDIN_PATH.test(path)) {
        batch.push({ path, mode: (st.mode & 0o111) !== 0 ? "100755" : "100644" });
      } else {
        single.push(path);
      }
    }
    if (batch.length > 0) {
      const w = store ? ["-w"] : [];
      const stdin = `${batch.map((b) => b.path).join("\n")}\n`;
      const hashed = yield* runRemoteGit(repo.dir, ["hash-object", ...w, "--no-filters", "--stdin-paths"], env(), {
        mode: "local",
        readOnly: !store,
        stdin,
      }).pipe(
        Effect.mapError(toRefused(repo, "git could not snapshot a file")),
        Effect.match({
          onFailure: (error) => ({ ok: false as const, error }),
          onSuccess: (stdout) => ({ ok: true as const, stdout }),
        }),
      );
      if (hashed.ok) {
        const lines = hashed.stdout.trim().split("\n").filter((l) => l !== "");
        if (lines.length === batch.length) {
          for (let i = 0; i < batch.length; i += 1) {
            out.set(batch[i]!.path, { sha: lines[i]!.trim(), mode: batch[i]!.mode });
          }
        } else {
          for (const item of batch) single.push(item.path);
        }
      } else if (opts.fallbackOnError) {
        // A file in the batch vanished or became unreadable: check individually so unaffected files succeed.
        for (const item of batch) single.push(item.path);
      } else {
        return yield* Effect.fail(hashed.error);
      }
    }
    for (const path of single) {
      if (opts.fallbackOnError) {
        const snap = yield* snapshotOf(repo, path, store).pipe(Effect.catch(() => Effect.succeed({ sha: "?", mode: "?" })));
        out.set(path, snap);
      } else {
        out.set(path, yield* snapshotOf(repo, path, store));
      }
    }
    return out;
  });

const trashDir = (): string => process.env.AFTERMATH_TEST_SCM_TRASH_DIR ?? join(homedir(), ".Trash");

/**
 * Moves a file to the macOS Trash (best effort: the object-store snapshot is what Undo restores).
 * A name already in the Trash gets the time appended. Across volumes: copied, then removed.
 */
const toTrash = (path: string, full: string): Effect.Effect<void, ScmRefused> =>
  Effect.tryPromise({
    catch: () => refused("git-error", `${path} could not be moved to the Trash`),
    try: () => moveToTrash(full),
  });

/**
 * `toTrash` without the panel's error. `strict` (the Editor's Delete, files and folders): across
 * volumes the copy must succeed before the original (a folder too) is removed; there is no snapshot.
 */
export const moveToTrash = async (full: string, opts: { readonly strict?: boolean } = {}): Promise<void> => {
  const dir = trashDir();
  let dest = join(dir, basename(full));
  try {
    await lstat(dest);
    dest = join(dir, `${basename(full)} ${Date.now()}`);
  } catch {
    // Free.
  }
  try {
    await mkdir(dir, { recursive: true });
    await rename(full, dest);
    return;
  } catch {
    // EXDEV (another volume) or no Trash: copy, then remove.
  }
  if (opts.strict === true) {
    await cp(full, dest, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    await rm(full, { force: true, recursive: true });
    return;
  }
  try {
    await cp(full, dest, { recursive: true, verbatimSymlinks: true });
  } catch {
    // The snapshot still has it.
  }
  await rm(full, { force: true, recursive: false });
};

/**
 * Discard (git panel §5): snapshot every file first, then tracked files go back to the index and
 * untracked files to the Trash. A nested repository (`dir/`) is refused. `record` gets what Undo
 * needs for every file that changed, also when a step fails part-way (then the failure follows),
 * so nothing is ever lost without an Undo entry.
 */
export const discard = (
  repo: ScmRepo,
  paths: readonly string[],
  entries: ReadonlyArray<ScmEntry>,
  record: (files: ReadonlyArray<DiscardedFile>) => Effect.Effect<void> = () => Effect.void,
) =>
  Effect.gen(function* () {
    yield* checkPaths(paths);
    const byPath = new Map(entries.map((e) => [e.path, e]));
    const picked = paths.map((p) => byPath.get(p)).filter((e): e is ScmEntry => e !== undefined);
    if (picked.length === 0) return yield* Effect.fail(refused("changed", "Nothing to discard; refresh"));
    if (picked.some((e) => e.path.endsWith("/") || e.submodule)) {
      return yield* Effect.fail(refused("not-allowed", "A nested repository or submodule can't be discarded here"));
    }
    if (picked.some((e) => e.kind === "unmerged")) {
      return yield* Effect.fail(refused("not-allowed", "Resolve the conflict first"));
    }
    const untracked = picked.filter((e) => e.kind === "untracked");
    const tracked = picked.filter((e) => e.kind !== "untracked" && e.y !== ".");
    if (untracked.length === 0 && tracked.length === 0) {
      return yield* Effect.fail(refused("changed", "Only staged changes here: unstage them first"));
    }
    const targets = [...tracked, ...untracked];
    const targetPaths = targets.map((e) => e.path);
    const repoRoot = yield* Effect.promise(() => realpath(repo.dir).catch(() => repo.dir));
    const insideChecks = yield* Effect.promise(() => Promise.all(targetPaths.map((p) => parentInsideRoot(repoRoot, repo.dir, p))));
    for (let i = 0; i < targets.length; i += 1) {
      if (!insideChecks[i]) return yield* Effect.fail(refused("bad-path", `${targets[i]!.path} is not inside the repository`));
    }
    const before = yield* snapshotsOf(repo, targetPaths, true);
    const destructive = Effect.gen(function* () {
      if (tracked.length > 0) {
        yield* write(repo, ["restore", "--worktree", "--", ...tracked.map((e) => e.path)]).pipe(
          Effect.mapError(toRefused(repo, "git restore failed")),
        );
      }
      for (const e of untracked) yield* toTrash(e.path, join(repo.dir, e.path));
    });
    const outcome = yield* Effect.exit(destructive);
    // What each file is now: the record holds only the ones the discard really changed.
    const afterMap = yield* snapshotsOf(repo, targetPaths, false, { fallbackOnError: true });
    const files: DiscardedFile[] = [];
    for (const e of targets) {
      const was = before.get(e.path) ?? null;
      const rawNow = afterMap.get(e.path);
      const now = rawNow === undefined || (rawNow !== null && rawNow.sha === "?") ? was : rawNow;
      if (sameSnapshot(now, was)) continue;
      files.push({ path: e.path, untracked: e.kind === "untracked", before: was, after: now });
    }
    if (files.length > 0) yield* record(files);
    if (outcome._tag === "Failure") return yield* Effect.failCause(outcome.cause);
    return files;
  });

/**
 * Whether `path`'s parent folder (its nearest existing ancestor) is inside `root`, symlinks
 * resolved: a folder swapped for a symlink since the discard (in a card worktree, by an agent)
 * would otherwise carry the restore outside the repository.
 */
const parentInsideRoot = async (root: string, repoDir: string, path: string): Promise<boolean> => {
  let dir = dirname(join(repoDir, path));
  for (;;) {
    const real = await realpath(dir).catch(() => null);
    if (real !== null) return real === root || real.startsWith(`${root}/`);
    const up = dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
};

const parentInside = (repo: ScmRepo, path: string) =>
  Effect.promise(async () => parentInsideRoot(await realpath(repo.dir).catch(() => repo.dir), repo.dir, path));

const sameSnapshot = (a: DiscardedFile["after"], b: DiscardedFile["after"]) =>
  a === null || b === null ? a === b : a.sha === b.sha && a.mode === b.mode;

/** Puts discarded files back, if each is still exactly as the discard left it. */
export const undoDiscard = (repo: ScmRepo, files: ReadonlyArray<DiscardedFile>) =>
  Effect.gen(function* () {
    for (const f of files) {
      if (!isSafeRepoPath(f.path) || isAppPath(f.path)) return yield* Effect.fail(refused("bad-path", "The undo record is not valid"));
      if (f.stages !== undefined && !f.stages.every((s) => OBJECT_ID.test(s.sha) && INDEX_MODE.test(s.mode) && [1, 2, 3].includes(s.stage))) {
        return yield* Effect.fail(refused("bad-path", "The undo record is not valid"));
      }
    }
    const filePaths = files.map((f) => f.path);
    const [currentSnaps, repoRoot] = yield* Effect.all(
      [
        snapshotsOf(repo, filePaths, false, { fallbackOnError: true }),
        Effect.promise(() => realpath(repo.dir).catch(() => repo.dir)),
      ],
      { concurrency: 2 },
    );
    const insideChecks = yield* Effect.promise(() => Promise.all(filePaths.map((p) => parentInsideRoot(repoRoot, repo.dir, p))));
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i]!;
      const now = currentSnaps.get(f.path) ?? null;
      if (!sameSnapshot(now, f.after)) {
        return yield* Effect.fail(refused("changed", `${f.path} changed since the discard; nothing was restored`));
      }
      if (!insideChecks[i]) {
        return yield* Effect.fail(refused("changed", `${f.path}'s folder is now a link out of the repository; nothing was restored`));
      }
    }
    // Undoing a resolve reopens the conflict: only while its merge/rebase/cherry-pick/revert is
    // still in progress. After an abort or a commit, unmerged stages would block every commit.
    const reopens = files.some((f) => f.stages !== undefined && f.stages.length > 0);
    if (reopens && (yield* operationInProgress(repo)) === null) {
      return yield* Effect.fail(refused("changed", "The merge is no longer in progress; nothing was restored"));
    }
    yield* Effect.forEach(
      files,
      (f) =>
        Effect.gen(function* () {
          const full = join(repo.dir, f.path);
          if (f.before === null) {
            yield* Effect.promise(() => rm(full, { force: true }));
            return;
          }
          // Raw bytes (streamed): a binary file must not pass through a UTF-8 string.
          const chunks: Buffer[] = [];
          yield* runRemoteGit(repo.dir, ["cat-file", "blob", f.before.sha], env(), {
            mode: "local",
            readOnly: true,
            onStdout: (chunk) => chunks.push(chunk),
          }).pipe(Effect.mapError(toRefused(repo, "the snapshot is gone")));
          const content = Buffer.concat(chunks);
          const before = f.before;
          yield* Effect.promise(async () => {
            await mkdir(dirname(full), { recursive: true });
            await rm(full, { force: true });
            if (before.mode === "120000") await symlink(content.toString("utf8"), full);
            else {
              await writeFile(full, content);
              await chmod(full, before.mode === "100755" ? 0o755 : 0o644);
            }
          });
        }),
      { concurrency: 8 },
    );
    // A resolve: the index gets its unmerged stages back (mode 0 first drops the resolved entry).
    for (const f of files) {
      if (f.stages === undefined || f.stages.length === 0) continue;
      const lines = [`0 ${"0".repeat(f.stages[0]?.sha.length ?? 40)}\t${f.path}`, ...f.stages.map((s) => `${s.mode} ${s.sha} ${s.stage}\t${f.path}`)];
      yield* write(repo, ["update-index", "--index-info"], { stdin: `${lines.join("\n")}\n` }).pipe(
        Effect.mapError(toRefused(repo, "git could not reopen the conflict")),
      );
    }
  });

export type CommitRecord = { readonly ref: string; readonly sha: string; readonly parent: string | null };

export const commit = (repo: ScmRepo, message: string, stagedCount: number) =>
  Effect.gen(function* () {
    const text = message.trim();
    if (text === "") return yield* Effect.fail(refused("empty-message", "Write a commit message first"));
    if (message.length > SCM_MESSAGE_MAX) return yield* Effect.fail(refused("not-allowed", "The commit message is too long"));
    if (stagedCount === 0) return yield* Effect.fail(refused("nothing-staged", "Stage some changes first"));
    yield* hookedWrite(repo, ["commit", "-q", "--cleanup=strip", "-F", "-"], { stdin: `${text}\n`, timeoutMs: COMMIT_TIMEOUT_MS }).pipe(
      Effect.mapError(toRefused(repo, "git commit failed")),
    );
    const ref = yield* readValue(repo, ["symbolic-ref", "-q", "HEAD"]);
    const sha = yield* readValue(repo, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
    const parent = yield* readValue(repo, ["rev-parse", "--verify", "-q", "HEAD^1^{commit}"]);
    return { ref, sha, parent: parent === "" ? null : parent } satisfies CommitRecord;
  });

/** Whether a remote-tracking branch has `sha`: pushed history is never rewritten. */
const isPushed = (repo: ScmRepo, sha: string) =>
  readValue(repo, ["for-each-ref", "--contains", sha, "--format=%(refname)", "refs/remotes/"]).pipe(Effect.map((refs) => refs !== ""));

/**
 * Amend: the staged changes (and the message, when one is given) go into the last commit, only
 * while no remote-tracking branch has it. Its record's `parent` is the commit it replaced, so
 * undoing it (`undoCommit`) brings that commit back with the added changes staged.
 */
export const amend = (repo: ScmRepo, message: string, stagedCount: number) =>
  Effect.gen(function* () {
    const text = message.trim();
    if (message.length > SCM_MESSAGE_MAX) return yield* Effect.fail(refused("not-allowed", "The commit message is too long"));
    const old = yield* readValue(repo, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
    if (!FULL_SHA.test(old)) return yield* Effect.fail(refused("not-allowed", "There is no commit to amend yet"));
    if (stagedCount === 0 && text === "") return yield* Effect.fail(refused("nothing-staged", "Pick some changes or write a new message first"));
    if (yield* isPushed(repo, old)) return yield* Effect.fail(refused("not-allowed", "The last commit is already pushed; make a new one"));
    yield* hookedWrite(repo, ["commit", "-q", "--amend", ...(text === "" ? ["--no-edit"] : ["--cleanup=strip", "-F", "-"])], {
      ...(text === "" ? {} : { stdin: `${text}\n` }),
      timeoutMs: COMMIT_TIMEOUT_MS,
    }).pipe(Effect.mapError(toRefused(repo, "git commit failed")));
    const ref = yield* readValue(repo, ["symbolic-ref", "-q", "HEAD"]);
    const sha = yield* readValue(repo, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
    const subject = yield* readValue(repo, ["log", "-1", "--format=%s"]);
    return { ref, sha, parent: old, subject } satisfies CommitRecord & { subject: string };
  });

const firstLine = (message: string): string => {
  const line = message.trim().split("\n")[0] ?? "";
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
};
export const commitLabel = (message: string, ref: string): string =>
  `Commit “${firstLine(message)}”${ref.startsWith("refs/heads/") ? ` on ${ref.slice("refs/heads/".length)}` : ""}`;
export const amendLabel = (subject: string, ref: string): string => commitLabel(subject, ref).replace(/^Commit/, "Amend");
export const discardLabel = (files: ReadonlyArray<DiscardedFile>): string =>
  files.length === 1 ? `Discard ${files[0]?.path ?? ""}` : `Discard ${files.length} files`;

/**
 * Undo of a panel commit: `git reset --soft <parent>` (the changes stay staged), only while HEAD is
 * still on that branch at that commit and no remote-tracking branch has it (never rewrite pushed
 * history). Logged first (`uncommit`) on the project checkout.
 */
export const undoCommit = <E>(repo: ScmRepo, rec: CommitRecord, moves: RefMoveLog<E>) =>
  Effect.gen(function* () {
    if (!FULL_SHA.test(rec.sha)) return yield* Effect.fail(refused("not-allowed", "The undo record is not valid"));
    if (rec.parent === null || !FULL_SHA.test(rec.parent)) {
      return yield* Effect.fail(refused("not-allowed", "The repository's first commit can't be undone here"));
    }
    const heads = yield* readHeads(repo.dir).pipe(Effect.mapError(toRefused(repo, "git could not read HEAD")));
    if (heads.ref !== rec.ref || heads.head !== rec.sha) {
      return yield* Effect.fail(refused("changed", "The branch moved since that commit; nothing was undone"));
    }
    if (yield* isPushed(repo, rec.sha)) return yield* Effect.fail(refused("not-allowed", "That commit is already pushed; it can't be undone here"));
    const moved = yield* moveRef(repo.dir, moves, {
      move: { projectId: repo.projectId, ref: rec.ref, oldSha: rec.sha, newSha: rec.parent, reason: "uncommit" },
      args: ["reset", "--soft", "-q", rec.parent],
    });
    if (moved === "busy") return yield* Effect.fail(refused("busy", "Another git command is running here; try again"));
    if (moved === "failed") return yield* Effect.fail(refused("git-error", "git refused the undo"));
  });

// ---------------------------------------------------------------------------------------------
// S3: branches, push, pull, fetch.
// ---------------------------------------------------------------------------------------------

export const branches = (repo: ScmRepo): Effect.Effect<ReadonlyArray<ScmBranch>, ScmRefused> =>
  read(repo, [
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(refname:short)%00%(upstream:short)%00%(committerdate:unix)%00%(HEAD)",
    "refs/heads/",
  ]).pipe(
    Effect.mapError(toRefused(repo, "git could not list branches")),
    Effect.map((out) =>
      out
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => {
          const [name = "", upstream = "", at = "0", head = ""] = l.split("\0");
          return { name, upstream: upstream === "" ? null : upstream, committedAt: Number(at) * 1000, current: head === "*" };
        })
        .filter((b) => !b.name.startsWith("aftermath/")),
    ),
  );

export const switchBranch = (repo: ScmRepo, branch: string, create: boolean) =>
  Effect.gen(function* () {
    if (!isPlainBranchName(branch)) return yield* Effect.fail(refused("not-allowed", "That is not a valid branch name"));
    if (branch.startsWith("aftermath/")) return yield* Effect.fail(refused("not-allowed", "Card branches belong to their cards"));
    yield* read(repo, ["check-ref-format", "--branch", branch]).pipe(
      Effect.mapError(() => refused("not-allowed", "That is not a valid branch name")),
    );
    yield* hookedWrite(repo, create ? ["switch", "-q", "-c", branch] : ["switch", "-q", branch]).pipe(
      Effect.mapError(toRefused(repo, "git switch failed")),
    );
  });

const networkEnv = (sshCommand: string): NodeJS.ProcessEnv => ({
  // Not `env()`: the owner's pre-push hook keeps its own pathspec globs.
  ...gitBaseEnv(),
  GCM_INTERACTIVE: "never",
  SSH_ASKPASS_REQUIRE: "never",
  ...(sshCommand === "" ? { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" } : {}),
});

/** The remote a push goes to, checked like C2's fetch: a named remote, https/ssh, no helper. */
const pushRemote = (repo: ScmRepo, branch: string) =>
  Effect.gen(function* () {
    let remote = yield* readValue(repo, ["config", "--get", `branch.${branch}.remote`]);
    let mergeRef = yield* readValue(repo, ["config", "--get", `branch.${branch}.merge`]);
    const publish = remote === "";
    // As plain `git push`: `branch.<b>.pushRemote`, then `remote.pushDefault`, win over the fetch
    // remote (a fork set-up fetches from `upstream` and pushes to `origin`). The push then goes to
    // the branch of the same name there, whatever the fetch upstream's branch is called.
    const pushTo =
      (yield* readValue(repo, ["config", "--get", `branch.${branch}.pushRemote`])) ||
      (yield* readValue(repo, ["config", "--get", "remote.pushDefault"]));
    if (pushTo !== "") {
      if (!REMOTE_NAME.test(pushTo)) return yield* Effect.fail(refused("refused-url", "The push remote is not a named remote"));
      remote = pushTo;
      mergeRef = `refs/heads/${branch}`;
    } else if (publish) {
      const all = (yield* readValue(repo, ["remote"])).split("\n").filter((r) => r !== "");
      remote = all.length === 1 ? (all[0] ?? "") : all.includes("origin") ? "origin" : "";
      if (remote === "") return yield* Effect.fail(refused("no-remote", "This repository has no remote to push to"));
      mergeRef = `refs/heads/${branch}`;
    }
    if (remote === ".") return yield* Effect.fail(refused("no-upstream", `${branch} tracks a local branch; nothing to push`));
    if (!REMOTE_NAME.test(remote)) return yield* Effect.fail(refused("refused-url", "The upstream is not a named remote"));
    if (!mergeRef.startsWith("refs/heads/")) return yield* Effect.fail(refused("no-upstream", `${branch} has no upstream branch`));
    // As git's own `push.default=simple`: a branch only pushes to the remote branch of its own name
    // (a `feature` made from `origin/main` tracks main; pushing it there would land it on main).
    if (mergeRef !== `refs/heads/${branch}`) {
      return yield* Effect.fail(
        refused(
          "not-allowed",
          `${branch} tracks ${remote}/${mergeRef.slice("refs/heads/".length)}, a branch of another name; push it from a terminal`,
        ),
      );
    }
    const url = yield* readValue(repo, ["ls-remote", "--get-url", remote]);
    const pushUrl = yield* readValue(repo, ["config", "--get", `remote.${remote}.pushurl`]);
    for (const u of [url, pushUrl].filter((x) => x !== "")) {
      if (!isAllowedRemoteUrl(u, repo.testAllowFileProtocol === true)) {
        return yield* Effect.fail(refused("refused-url", "The remote's URL is not https or ssh"));
      }
    }
    if ((yield* readValue(repo, ["config", "--get", `remote.${remote}.vcs`])) !== "") {
      return yield* Effect.fail(refused("refused-url", "The remote uses a transport helper"));
    }
    const sshCommand = yield* readValue(repo, ["config", "--get", "core.sshCommand"]);
    return { remote, mergeRef, publish, sshCommand };
  });

/** HEAD's branch and sha, read under the caller's `withGit`. */
export const pushTarget = (repo: ScmRepo) =>
  Effect.gen(function* () {
    const heads = yield* readHeads(repo.dir).pipe(Effect.mapError(toRefused(repo, "git could not read HEAD")));
    if (!heads.ref.startsWith("refs/heads/") || !FULL_SHA.test(heads.head)) {
      return yield* Effect.fail(refused("no-upstream", "Check out a branch with a commit to push"));
    }
    return { branch: heads.ref.slice("refs/heads/".length), sha: heads.head };
  });

/**
 * Push (§6): `git push <remote> <sha>:<upstream ref>`, the sha read under the lock by
 * `pushTarget`, never forced. A branch with no upstream is published and its upstream set.
 */
export const push = (repo: ScmRepo, target: { readonly branch: string; readonly sha: string }) =>
  Effect.gen(function* () {
    const { remote, mergeRef, publish, sshCommand } = yield* pushRemote(repo, target.branch);
    yield* runRemoteGit(repo.dir, ["push", "--no-recurse-submodules", remote, `${target.sha}:refs/heads/${target.branch}`], networkEnv(sshCommand), {
      mode: "network",
      ownerHooks: repo.isProject,
      timeoutMs: PUSH_TIMEOUT_MS,
      testAllowFileProtocol: repo.testAllowFileProtocol === true,
    }).pipe(
      Effect.mapError((e) => {
        const all = `${e.stderr}`;
        if (e.failure === "timeout") return refused("timeout", "The push timed out");
        if (PUSH_REJECTED.test(all)) return refused("rejected", "The remote has commits you don't have — Pull first");
        if (AUTH_FAILURE.test(all)) return refused("auth", ownerText(all, repo.dir) || "The remote refused your credentials");
        if (/transport '[^']*' not allowed|unsupported protocol/i.test(all)) return refused("refused-url", "The remote's URL is not https or ssh");
        return toRefused(repo, "git push failed")(e);
      }),
    );
    if (publish) {
      yield* write(repo, ["config", `branch.${target.branch}.remote`, remote]).pipe(Effect.mapError(toRefused(repo, "git config failed")));
      yield* write(repo, ["config", `branch.${target.branch}.merge`, mergeRef]).pipe(Effect.mapError(toRefused(repo, "git config failed")));
      // The remote-tracking ref for the new upstream (push updates it only for a configured upstream).
      yield* write(repo, ["update-ref", `refs/remotes/${remote}/${mergeRef.slice("refs/heads/".length)}`, target.sha]).pipe(Effect.ignore);
    }
    return { message: publish ? `Published ${target.branch} to ${remote}` : `Pushed ${target.branch} to ${remote}` };
  });

/** Another branch of the remote `branch` is pushed to, as it is there now: its commit. */
export const fetchBase = (repo: ScmRepo, branch: string, base: string) =>
  Effect.gen(function* () {
    if (!isPlainBranchName(base)) return yield* Effect.fail(refused("not-allowed", "That is not a valid branch name"));
    const { remote, sshCommand } = yield* pushRemote(repo, branch);
    const ref = `refs/remotes/${remote}/${base}`;
    yield* runRemoteGit(repo.dir, ["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "-q", remote, `+refs/heads/${base}:${ref}`], networkEnv(sshCommand), {
      mode: "network",
      timeoutMs: PUSH_TIMEOUT_MS,
      testAllowFileProtocol: repo.testAllowFileProtocol === true,
    }).pipe(Effect.mapError(toRefused(repo, "git fetch failed")));
    return yield* readValue(repo, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
  });

/** The files that would conflict if `sha` was merged into HEAD; nothing is written to the tree. */
export const conflictsWith = (repo: ScmRepo, sha: string) =>
  read(repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", "HEAD", sha], { acceptExit: [EXIT_NONE] }).pipe(
    Effect.map((out) => [...new Set(out.split("\0").slice(1).filter((p) => p !== ""))]),
    Effect.mapError(toRefused(repo, "git could not compare the branches")),
  );

const fromRemoteError = (e: RemoteError): ScmRefused =>
  e.reason === "no-upstream" || e.reason === "detached"
    ? refused("no-upstream", e.message)
    : e.reason === "refused-url" || e.reason === "refused-refspec"
      ? refused("refused-url", e.message)
      : e.reason === "auth"
        ? refused("auth", e.message)
        : e.reason === "timeout"
          ? refused("timeout", e.message)
          : e.reason === "busy"
            ? refused("busy", "Another git command is running here; try again")
            : refused("git-error", e.message);

/** Fetch the branch's upstream remote (C2's fetch). */
export const fetch = (repo: ScmRepo, root: string) =>
  fetchUpstream(root, { testAllowFileProtocol: repo.testAllowFileProtocol === true }).pipe(
    Effect.mapError(fromRemoteError),
    Effect.map((r) => ({ message: r.remote === null ? "Nothing to fetch" : `Fetched ${r.remote}` })),
  );

/** Ahead/behind of HEAD against its upstream, after a fetch. */
const aheadBehind = (repo: ScmRepo) =>
  readValue(repo, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]).pipe(
    Effect.map((out) => {
      const m = /^(\d+)\s+(\d+)$/.exec(out);
      return m === null ? null : { ahead: Number(m[1]), behind: Number(m[2]) };
    }),
    Effect.catch(() => Effect.succeed(null)),
  );

/**
 * Pull (§6): what to do after the fetch. `ff` carries the exact shas to move between, re-checked
 * by `pullMove` under the lock.
 */
export const pullPlan = (repo: ScmRepo) =>
  Effect.gen(function* () {
    const heads = yield* readHeads(repo.dir).pipe(Effect.mapError(toRefused(repo, "git could not read HEAD")));
    if (!heads.ref.startsWith("refs/heads/") || !FULL_SHA.test(heads.head)) {
      return yield* Effect.fail(refused("no-upstream", "Check out a branch to pull"));
    }
    if (!FULL_SHA.test(heads.upstream)) return yield* Effect.fail(refused("no-upstream", "This branch has no upstream"));
    const ab = yield* aheadBehind(repo);
    if (ab === null) return yield* Effect.fail(refused("no-upstream", "This branch has no upstream"));
    if (ab.behind === 0) return { kind: "up-to-date" as const };
    if (ab.ahead > 0) {
      return yield* Effect.fail(
        refused("diverged", `Diverged: ${ab.ahead} ahead, ${ab.behind} behind — merge or rebase in a terminal`),
      );
    }
    return { kind: "ff" as const, ref: heads.ref, oldSha: heads.head, newSha: heads.upstream, behind: ab.behind };
  });

/** The fast-forward, under `withGit`: HEAD must still be where the plan read it. */
export const pullMove = <E>(
  repo: ScmRepo,
  plan: { readonly ref: string; readonly oldSha: string; readonly newSha: string; readonly behind: number },
  moves: RefMoveLog<E>,
) =>
  Effect.gen(function* () {
    const heads = yield* readHeads(repo.dir).pipe(Effect.mapError(toRefused(repo, "git could not read HEAD")));
    if (heads.ref !== plan.ref || heads.head !== plan.oldSha) {
      return yield* Effect.fail(refused("changed", "The branch moved meanwhile; pull again"));
    }
    const outcome = yield* mergeFastForward(repo.dir, moves, {
      projectId: repo.projectId,
      ref: plan.ref,
      oldSha: plan.oldSha,
      newSha: plan.newSha,
      reason: "pull",
    });
    if (outcome === "busy") return yield* Effect.fail(refused("busy", "Another git command is running here; try again"));
    if (outcome === "refused") {
      return yield* Effect.fail(refused("changed", "Your local changes would be overwritten; commit or discard them first"));
    }
    return { message: `Pulled ${plan.behind} commit${plan.behind === 1 ? "" : "s"}` };
  });

// ---------------------------------------------------------------------------------------------
// Part 2 (spec `2026-12-07-git-panel-part-2-design.md`).
// ---------------------------------------------------------------------------------------------

/** S4: one file's diff with the hash a selection must come back with. */
export const fileDiffWithHash = (repo: ScmRepo, entry: ScmEntry | undefined, path: string, side: "staged" | "unstaged") =>
  fileDiff(repo, entry, path, side).pipe(Effect.map((file) => ({ file, patchHash: patchHash(file.patch) })));

const SELECT_ERROR: Record<SelectError, string> = {
  empty: "Select some changed lines first",
  unsupported: "This change can only be staged as a whole file",
  eol: "The last line's missing newline can't be split from the lines around it; select the whole hunk",
  "whole-file": "Creating or deleting a file can't be split; use the whole file",
};

export type SelectionRequest = {
  readonly path: string;
  readonly side: "staged" | "unstaged";
  readonly patchHash: string;
  readonly action: "stage" | "unstage" | "discard";
  readonly selection: LineSelection;
};

/**
 * S4: stage / unstage / discard the selected lines of one file, under the caller's `withGit`. The
 * diff is read again and must still hash to what the panel rendered ("changed on disk, refresh").
 * A discard snapshots the file first and `record`s it (the Undo stack) once it changed, also when
 * git failed part-way.
 */
export const applySelection = (
  repo: ScmRepo,
  entries: ReadonlyArray<ScmEntry>,
  req: SelectionRequest,
  record: (files: ReadonlyArray<DiscardedFile>) => Effect.Effect<void> = () => Effect.void,
) =>
  Effect.gen(function* () {
    yield* checkPaths([req.path]);
    const entry = entries.find((e) => e.path === req.path);
    if (entry === undefined) return yield* Effect.fail(refused("changed", "This file has no changes any more; refresh"));
    if (entry.kind === "unmerged") return yield* Effect.fail(refused("not-allowed", "Resolve the conflict first"));
    if (entry.submodule) return yield* Effect.fail(refused("not-allowed", "A submodule can't be staged by lines"));
    const wantSide = req.action === "unstage" ? "staged" : "unstaged";
    if (req.side !== wantSide) return yield* Effect.fail(refused("not-allowed", `Lines are ${req.action}d from the ${wantSide} diff`));
    if (req.action === "unstage" && entry.kind === "renamed") {
      return yield* Effect.fail(refused("not-allowed", "A renamed file is unstaged as a whole file"));
    }
    if (req.action === "discard" && entry.kind === "untracked") {
      return yield* Effect.fail(refused("not-allowed", "Discard a new file as a whole file"));
    }
    const current = yield* fileDiff(repo, entry, req.path, req.side);
    if (patchHash(current.patch) !== req.patchHash) {
      return yield* Effect.fail(refused("changed", "This file changed on disk; refresh and select again"));
    }
    if (current.kind !== "text" || current.patch === null) return yield* Effect.fail(refused("not-allowed", SELECT_ERROR.unsupported));
    const built = selectPatch(current.patch, req.selection, req.action === "stage" ? "forward" : "reverse");
    if ("error" in built) return yield* Effect.fail(refused("not-allowed", SELECT_ERROR[built.error]));
    const apply = (args: readonly string[]) =>
      write(repo, ["apply", ...args, "--recount", "--whitespace=nowarn", "-"], { stdin: built.patch }).pipe(
        Effect.mapError(toRefused(repo, "git could not apply the selected lines")),
        Effect.asVoid,
      );
    if (req.action === "stage") return yield* apply(["--cached"]);
    if (req.action === "unstage") return yield* apply(["--cached", "-R"]);
    if (!(yield* parentInside(repo, req.path))) return yield* Effect.fail(refused("bad-path", `${req.path} is not inside the repository`));
    const before = yield* snapshotOf(repo, req.path, true);
    const outcome = yield* Effect.exit(apply(["-R"]));
    const after = yield* snapshotOf(repo, req.path, false).pipe(Effect.catch(() => Effect.succeed(before)));
    if (!sameSnapshot(before, after)) yield* record([{ path: req.path, untracked: false, before, after }]);
    if (outcome._tag === "Failure") return yield* Effect.failCause(outcome.cause);
  });

export const selectionLabel = (req: SelectionRequest): string => {
  const n = req.selection.old.length + req.selection.new.length;
  return `Discard ${n} line${n === 1 ? "" : "s"} in ${req.path}`;
};

// S6: the staged diff a ✨ draft reads.

const DRAFT_READ_MAX = 8 * 1024 * 1024;

/** The staged change as a draft's input: `--stat`, then the patch, binaries left out, capped. */
export const stagedForDraft = (repo: ScmRepo, max: number) =>
  Effect.gen(function* () {
    const stat = yield* read(repo, ["diff", "--cached", "--no-color", "--stat=120", "-M"]).pipe(
      Effect.mapError(toRefused(repo, "git could not read the staged change")),
    );
    if (stat.trim() === "") return yield* Effect.fail(refused("nothing-staged", "Stage some changes first"));
    const patch = yield* read(repo, ["diff", "--cached", ...DIFF_FLAGS, "-M"], { maxBuffer: DRAFT_READ_MAX }).pipe(
      Effect.catchIf(
        (e: RemoteRunError) => e.failure === "overflow",
        () => Effect.succeed(""),
      ),
      Effect.mapError(toRefused(repo, "git could not read the staged change")),
    );
    return { stat: stat.trim(), patch: capPatch(patch, max) };
  });

/** Whole files only, binaries as one line, until `max` bytes; then how many were left out. */
export const capPatch = (patch: string, max: number): string => {
  const files = patch.split(/^(?=diff --git )/m).filter((f) => f !== "");
  const out: string[] = [];
  let size = 0;
  let left = 0;
  for (const f of files) {
    const text = BINARY.test(f) ? `${f.split("\n")[0] ?? ""}\n(binary file, content not shown)\n` : f;
    if (size + text.length > max) {
      left += 1;
      continue;
    }
    out.push(text);
    size += text.length;
  }
  if (left > 0) out.push(`… ${left} more file${left === 1 ? "" : "s"} not shown\n`);
  return out.join("");
};

// S7: history.

const FIELD = "\x1f";
const SHA_ARG = /^[0-9a-f]{4,64}$/;

export type LogEntry = {
  readonly sha: string;
  readonly parents: ReadonlyArray<string>;
  readonly author: string;
  readonly at: number;
  readonly refs: string;
  readonly subject: string;
};

/** A branch name the History filter may name (`main`, `origin/main`); never an option or a range. */
const LOG_REF = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/+-]{1,255}$/;

/**
 * The first `count` commits in topo order (every branch and remote on the project checkout), or
 * those of one branch (`ref`: a local branch, else a remote one; an unknown name is refused).
 */
export const logEntries = (repo: ScmRepo, count: number, ref?: string): Effect.Effect<LogEntry[], ScmRefused> =>
  Effect.gen(function* () {
    const head = yield* readValue(repo, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
    if (head === "") return [];
    let tips = ["HEAD", ...(repo.isProject ? ["--exclude=aftermath/*", "--branches", "--exclude=*/aftermath/*", "--remotes"] : [])];
    if (ref !== undefined) {
      if (!LOG_REF.test(ref)) return yield* Effect.fail(refused("not-allowed", "Not a branch"));
      const local = yield* readValue(repo, ["rev-parse", "--verify", "-q", `refs/heads/${ref}^{commit}`]);
      const full = local !== "" ? `refs/heads/${ref}` : (yield* readValue(repo, ["rev-parse", "--verify", "-q", `refs/remotes/${ref}^{commit}`])) !== "" ? `refs/remotes/${ref}` : null;
      if (full === null) return yield* Effect.fail(refused("changed", `There is no branch ${ref} here`));
      tips = [full];
    }
    const out = yield* read(
      repo,
      ["log", "--topo-order", "-z", `--max-count=${count}`, `--format=%H${FIELD}%P${FIELD}%an${FIELD}%at${FIELD}%D${FIELD}%s`, ...tips, "--"],
      { maxBuffer: STATUS_MAX_BUFFER },
    ).pipe(Effect.mapError(toRefused(repo, "git log failed")));
    return out
      .split("\0")
      .filter((r) => r.trim() !== "")
      .map((r) => {
        const [sha = "", parents = "", author = "", at = "0", refsText = "", subject = ""] = r.replace(/^\n/, "").split(FIELD);
        return { sha, parents: parents === "" ? [] : parents.split(" "), author, at: Number(at) * 1000, refs: refsText, subject };
      });
  });

/** The repository's remote names (`origin`), so a ref like `origin/main` reads as a remote one. */
export const remoteNames = (repo: ScmRepo): Effect.Effect<string[], ScmRefused> =>
  readValue(repo, ["remote"]).pipe(Effect.map((s) => s.split("\n").map((l) => l.trim()).filter((l) => l !== "")));

/**
 * History's "not pushed" arrow: commits of HEAD that no remote-tracking branch holds (at most
 * `max`). None when the repository has no remotes (nothing could be pushed anywhere to compare).
 */
export const unpushedShas = (repo: ScmRepo, max: number): Effect.Effect<ReadonlySet<string>, ScmRefused> =>
  Effect.gen(function* () {
    const remotes = yield* remoteNames(repo);
    if (remotes.length === 0) return new Set<string>();
    const head = yield* readValue(repo, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
    if (head === "") return new Set<string>();
    const out = yield* readValue(repo, ["rev-list", `--max-count=${max}`, "HEAD", "--not", "--remotes"]);
    return new Set(out.split("\n").filter((l) => l !== ""));
  });

/** S7: a commit's message, parents and files against its first parent (the empty tree for a root). */
export const commitDetail = (repo: ScmRepo, sha: string) =>
  Effect.gen(function* () {
    if (!SHA_ARG.test(sha)) return yield* Effect.fail(refused("not-allowed", "Not a commit"));
    const full = yield* readValue(repo, ["rev-parse", "--verify", "-q", `${sha}^{commit}`]);
    if (full === "") return yield* Effect.fail(refused("changed", "That commit is not in this repository"));
    const meta = yield* read(repo, ["show", "-s", `--format=%H${FIELD}%P${FIELD}%an${FIELD}%ae${FIELD}%at${FIELD}%B`, full, "--"]).pipe(
      Effect.mapError(toRefused(repo, "git show failed")),
    );
    const [, parentsText = "", author = "", email = "", at = "0", ...rest] = meta.split(FIELD);
    const parents = parentsText.trim() === "" ? [] : parentsText.trim().split(" ");
    const base = parents[0] ?? (yield* read(repo, ["hash-object", "-t", "tree", "/dev/null"]).pipe(
      Effect.map((s) => s.trim()),
      Effect.mapError(toRefused(repo, "git could not name the empty tree")),
    ));
    const names = yield* read(repo, ["diff", "--name-status", "-z", "-M", base, full, "--"], { maxBuffer: STATUS_MAX_BUFFER }).pipe(
      Effect.mapError(toRefused(repo, "git diff failed")),
    );
    const fields = names.split("\0");
    const listed: { path: string; origPath?: string }[] = [];
    for (let i = 0; i < fields.length; ) {
      const status = fields[i] ?? "";
      if (status === "") break;
      if (status.startsWith("R") || status.startsWith("C")) {
        listed.push({ origPath: fields[i + 1] ?? "", path: fields[i + 2] ?? "" });
        i += 3;
      } else {
        listed.push({ path: fields[i + 1] ?? "" });
        i += 2;
      }
    }
    const truncated = listed.length > DIFF_MAX_FILES;
    const shown = listed.slice(0, DIFF_MAX_FILES);
    const patch = yield* read(repo, ["diff", ...DIFF_FLAGS, "-M", base, full, "--"], { maxBuffer: DRAFT_READ_MAX }).pipe(
      Effect.map((p): string | null => p),
      Effect.catchIf(
        (e: RemoteRunError) => e.failure === "overflow",
        () => Effect.succeed(null),
      ),
      Effect.mapError(toRefused(repo, "git diff failed")),
    );
    const chunks = patch === null ? [] : patch.split(/^(?=diff --git )/m).filter((c) => c !== "");
    const zipped = chunks.length === listed.length;
    let total = 0;
    const files: DiffFile[] = shown.map((f, i) => {
      const chunk = zipped ? (chunks[i] ?? null) : null;
      if (chunk === null || total + chunk.length > DIFF_TOTAL_MAX_BYTES) {
        return {
          path: f.path,
          ...(f.origPath === undefined ? {} : { oldPath: f.origPath }),
          status: "modified",
          kind: "text",
          additions: null,
          deletions: null,
          patch: null,
          omitted: "total-cap",
        } satisfies DiffFile;
      }
      if (chunk.length > DIFF_FILE_MAX_BYTES) return toDiffFile(f.path, f.origPath, null, true);
      total += chunk.length;
      return toDiffFile(f.path, f.origPath, chunk, false);
    });
    return { sha: full, parents, author, email, at: Number(at) * 1000, message: rest.join(FIELD).trim(), files, truncated };
  });

// S8: conflicts.

const MARKERS = /^(?:<{7}|>{7})(?: |$)/m;
const OPERATIONS = [
  ["merge", "MERGE_HEAD"],
  ["rebase", "REBASE_HEAD"],
  ["cherry-pick", "CHERRY_PICK_HEAD"],
  ["revert", "REVERT_HEAD"],
] as const;

/** The merge, rebase, cherry-pick or revert in progress (its other commit), or null. */
const operationInProgress = (repo: ScmRepo) =>
  Effect.gen(function* () {
    for (const [op, ref] of OPERATIONS) {
      const sha = yield* readValue(repo, ["rev-parse", "--verify", "-q", ref]);
      if (sha !== "") return { operation: op, otherSha: sha };
    }
    return null;
  });

export const conflictState = (repo: ScmRepo, entries: ReadonlyArray<ScmEntry>) =>
  Effect.gen(function* () {
    const inProgress = yield* operationInProgress(repo);
    const operation: (typeof OPERATIONS)[number][0] | null = inProgress?.operation ?? null;
    const otherSha: string | null = inProgress?.otherSha ?? null;
    let otherLabel: string | null = otherSha === null ? null : otherSha.slice(0, 7);
    if (operation === "merge") {
      const msgPath = yield* readValue(repo, ["rev-parse", "--git-path", "MERGE_MSG"]);
      const text = yield* fsOk(() => readFile(isAbsolute(msgPath) ? msgPath : join(repo.dir, msgPath), "utf8"));
      const first = Option.isSome(text) ? (text.value.split("\n")[0] ?? "").trim() : "";
      if (first !== "") otherLabel = first;
    }
    const branch = yield* readValue(repo, ["symbolic-ref", "--short", "-q", "HEAD"]);
    return {
      operation,
      otherSha,
      otherLabel,
      branch: branch === "" ? null : branch,
      files: entries.filter((e) => e.kind === "unmerged").map((e) => ({ path: e.path, x: e.x, y: e.y })),
    };
  });

/** One index stage of a conflicted file; null when the side has no such file. */
const stageText = (repo: ScmRepo, n: 1 | 2 | 3, path: string) =>
  read(repo, ["cat-file", "blob", `:${n}:${path}`], { maxBuffer: SCM_CONFLICT_SIDE_MAX }).pipe(
    Effect.map((s): { text: string | null; tooLarge: boolean } => ({ text: s, tooLarge: false })),
    Effect.catch((e: RemoteRunError) =>
      e.failure === "overflow" ? Effect.succeed({ text: null, tooLarge: true }) : Effect.succeed({ text: null, tooLarge: false }),
    ),
  );

export const conflictSides = (repo: ScmRepo, entries: ReadonlyArray<ScmEntry>, path: string) =>
  Effect.gen(function* () {
    yield* checkPaths([path]);
    const entry = entries.find((e) => e.path === path);
    if (entry?.kind !== "unmerged") return yield* Effect.fail(refused("changed", `${path} has no conflict any more; refresh`));
    const [base, ours, theirs] = [yield* stageText(repo, 1, path), yield* stageText(repo, 2, path), yield* stageText(repo, 3, path)];
    let working: string | null = null;
    let tooLarge = base.tooLarge || ours.tooLarge || theirs.tooLarge;
    if (yield* parentInside(repo, path)) {
      const full = join(repo.dir, path);
      const st = yield* fsOk(() => lstat(full));
      if (Option.isSome(st) && st.value.isFile()) {
        if (st.value.size > SCM_CONFLICT_SIDE_MAX) tooLarge = true;
        else {
          const text = yield* fsOk(() => readFile(full, "utf8"));
          working = Option.isSome(text) ? text.value : null;
        }
      }
    }
    const texts = [base.text, ours.text, theirs.text, working];
    const binary = texts.some((t) => t?.includes("\0") === true);
    const hide = binary || tooLarge;
    return {
      path,
      base: hide ? null : base.text,
      ours: hide ? null : ours.text,
      theirs: hide ? null : theirs.text,
      working: hide ? null : working,
      binary,
      tooLarge,
    };
  });

export const resolutionLabel = (path: string, resolution: ScmResolution): string =>
  `Resolve ${path} (${resolution.kind === "content" ? "edited" : resolution.kind})`;

/**
 * S8: take a side or the given content, then `git add` (`git rm` when the chosen side deleted
 * the file). The working file and its unmerged index stages are snapshotted first and `record`ed
 * once the file changed (Undo puts the bytes and the conflict stages back). Content is refused
 * for a link: the write would follow it.
 */
export const resolveConflict = (
  repo: ScmRepo,
  entries: ReadonlyArray<ScmEntry>,
  path: string,
  resolution: ScmResolution,
  record: (files: ReadonlyArray<DiscardedFile>) => Effect.Effect<void> = () => Effect.void,
) =>
  Effect.gen(function* () {
    yield* checkPaths([path]);
    const entry = entries.find((e) => e.path === path);
    if (entry?.kind !== "unmerged") return yield* Effect.fail(refused("changed", `${path} has no conflict any more; refresh`));
    if (resolution.kind === "content" && MARKERS.test(resolution.content)) {
      return yield* Effect.fail(refused("not-allowed", "Conflict markers remain in the result"));
    }
    if (resolution.kind === "content" && resolution.content.length > SCM_CONFLICT_SIDE_MAX) {
      return yield* Effect.fail(refused("not-allowed", "The result is too large"));
    }
    if (!(yield* parentInside(repo, path))) return yield* Effect.fail(refused("bad-path", `${path} is not inside the repository`));
    const st = yield* fsOk(() => lstat(join(repo.dir, path)));
    if (Option.isSome(st) && !st.value.isFile() && !st.value.isSymbolicLink()) {
      return yield* Effect.fail(refused("not-allowed", `${path} is not a regular file`));
    }
    // Writing content through a link would change its target (maybe outside the repository).
    if (resolution.kind === "content" && Option.isSome(st) && st.value.isSymbolicLink()) {
      return yield* Effect.fail(refused("not-allowed", `${path} is a link; take a side instead`));
    }
    const stages = yield* unmergedStages(repo, path);
    const before = yield* snapshotOf(repo, path, true);
    const git = (args: readonly string[]) => write(repo, args).pipe(Effect.mapError(toRefused(repo, "git could not resolve the file")), Effect.asVoid);
    const step = Effect.gen(function* () {
      if (resolution.kind === "content") {
        yield* Effect.tryPromise({
          try: () => writeFile(join(repo.dir, path), resolution.content),
          catch: () => refused("git-error", `${path} could not be written`),
        });
        yield* git(["add", "--", path]);
        return;
      }
      const n = resolution.kind === "ours" ? 2 : 3;
      const side = yield* readValue(repo, ["rev-parse", "--verify", "-q", `:${n}:${path}`]);
      if (side === "") {
        // That side deleted the file.
        yield* git(["rm", "-q", "--ignore-unmatch", "--", path]);
        return;
      }
      yield* git(["checkout", resolution.kind === "ours" ? "--ours" : "--theirs", "--", path]);
      yield* git(["add", "--", path]);
    });
    const outcome = yield* Effect.exit(step);
    const after = yield* snapshotOf(repo, path, false).pipe(Effect.catch(() => Effect.succeed(before)));
    if (!sameSnapshot(before, after)) yield* record([{ path, untracked: false, before, after, stages }]);
    if (outcome._tag === "Failure") return yield* Effect.failCause(outcome.cause);
  });

/** For the other part 2 modules (`pr.ts`): a local read-only git call, and its one-value form. */
export const scmRead = read;
export const scmReadValue = readValue;
export const scmToRefused = toRefused;
/** For the P8b module (`scm-p8b.ts`): a local write, one with the owner's hooks, and the commit timeout. */
export const scmWrite = write;
export const scmHookedWrite = hookedWrite;
export const SCM_COMMIT_TIMEOUT_MS = COMMIT_TIMEOUT_MS;
