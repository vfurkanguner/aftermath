import { chmod, cp, lstat, mkdir, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  DIFF_FILE_MAX_BYTES,
  type DiffFile,
  SCM_MAX_ENTRIES,
  SCM_MESSAGE_MAX,
  type ScmBranch,
  type ScmEntry,
  ScmRefused,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { gitBaseEnv } from "../env.js";
import { fetchUpstream, isAllowedRemoteUrl, type RemoteError, type RemoteRunError, runRemoteGit } from "../remote.js";
import { mergeFastForward, moveRef, type RefMoveLog, readHeads } from "../sync.js";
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
};

const fsOk = <A>(f: () => Promise<A>) =>
  Effect.promise(() =>
    f().then(
      (value) => Option.some(value),
      () => Option.none<A>(),
    ),
  );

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

const trashDir = (): string => process.env.AFTERMATH_TEST_SCM_TRASH_DIR ?? join(homedir(), ".Trash");

/**
 * Moves a file to the macOS Trash (best effort: the object-store snapshot is what Undo restores).
 * A name already in the Trash gets the time appended. Across volumes: copied, then removed.
 */
const toTrash = (path: string, full: string): Effect.Effect<void, ScmRefused> =>
  Effect.tryPromise({
    catch: () => refused("git-error", `${path} could not be moved to the Trash`),
    try: async () => {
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
    try {
      await cp(full, dest, { recursive: true, verbatimSymlinks: true });
    } catch {
      // The snapshot still has it.
    }
    await rm(full, { force: true, recursive: false });
    },
  });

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
    for (const e of [...tracked, ...untracked]) {
      if (!(yield* parentInside(repo, e.path))) return yield* Effect.fail(refused("bad-path", `${e.path} is not inside the repository`));
    }
    const before = new Map<string, DiscardedFile["before"]>();
    for (const e of [...tracked, ...untracked]) before.set(e.path, yield* snapshotOf(repo, e.path, true));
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
    const files: DiscardedFile[] = [];
    for (const e of [...tracked, ...untracked]) {
      const was = before.get(e.path) ?? null;
      const now = yield* snapshotOf(repo, e.path, false).pipe(Effect.catch(() => Effect.succeed(was)));
      if (sameSnapshot(now, was)) continue;
      files.push({ path: e.path, untracked: e.kind === "untracked", before: was, after: now });
    }
    if (files.length > 0) yield* record(files);
    if (outcome._tag === "Failure") return yield* Effect.failCause(outcome.cause);
    return files;
  });

/**
 * Whether `path`'s parent folder (its nearest existing ancestor) is inside the repo, symlinks
 * resolved: a folder swapped for a symlink since the discard (in a card worktree, by an agent)
 * would otherwise carry the restore outside the repository.
 */
const parentInside = (repo: ScmRepo, path: string) =>
  Effect.promise(async () => {
    const root = await realpath(repo.dir).catch(() => repo.dir);
    let dir = dirname(join(repo.dir, path));
    for (;;) {
      const real = await realpath(dir).catch(() => null);
      if (real !== null) return real === root || real.startsWith(`${root}/`);
      const up = dirname(dir);
      if (up === dir) return false;
      dir = up;
    }
  });

const sameSnapshot = (a: DiscardedFile["after"], b: DiscardedFile["after"]) =>
  a === null || b === null ? a === b : a.sha === b.sha && a.mode === b.mode;

/** Puts discarded files back, if each is still exactly as the discard left it. */
export const undoDiscard = (repo: ScmRepo, files: ReadonlyArray<DiscardedFile>) =>
  Effect.gen(function* () {
    for (const f of files) {
      if (!isSafeRepoPath(f.path) || isAppPath(f.path)) return yield* Effect.fail(refused("bad-path", "The undo record is not valid"));
      const now = yield* snapshotOf(repo, f.path, false).pipe(Effect.catch(() => Effect.succeed({ sha: "?", mode: "?" })));
      if (!sameSnapshot(now, f.after)) {
        return yield* Effect.fail(refused("changed", `${f.path} changed since the discard; nothing was restored`));
      }
      if (!(yield* parentInside(repo, f.path))) {
        return yield* Effect.fail(refused("changed", `${f.path}'s folder is now a link out of the repository; nothing was restored`));
      }
    }
    for (const f of files) {
      const full = join(repo.dir, f.path);
      if (f.before === null) {
        yield* Effect.promise(() => rm(full, { force: true }));
        continue;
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

const firstLine = (message: string): string => {
  const line = message.trim().split("\n")[0] ?? "";
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
};
export const commitLabel = (message: string, ref: string): string =>
  `Commit “${firstLine(message)}”${ref.startsWith("refs/heads/") ? ` on ${ref.slice("refs/heads/".length)}` : ""}`;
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
    const pushed = yield* readValue(repo, ["for-each-ref", "--contains", rec.sha, "--format=%(refname)", "refs/remotes/"]);
    if (pushed !== "") return yield* Effect.fail(refused("not-allowed", "That commit is already pushed; it can't be undone here"));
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
