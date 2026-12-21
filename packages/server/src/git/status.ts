import { lstat, stat } from "node:fs/promises";
import { join } from "node:path";
import { type ProjectGitStatus, WorktreeError } from "@aftermath/contracts";
import { Effect } from "effect";
import { projectGitDir } from "./project-git-dir.js";
import { fetchRecord, type RemoteRunError, runRemoteGit } from "./remote.js";
import { projectReadContext } from "./worktree.js";

/*
 * C2 §2: a project checkout's git status, from local reads only (the runner's `local` mode: every
 * transport off, no lock taken, every filter driver emptied, hooks off). Never fetches.
 */

const AFTERMATH_ENTRY = ".aftermath";
const NUL = 0;
/** `symbolic-ref -q` detached, `rev-parse --verify -q` no commit, `config --get` unset. */
const EXIT_NONE = 1;
/** `rev-parse @{upstream}` with no upstream (or a gone one). */
const EXIT_FATAL = 128;
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const AHEAD_BEHIND = /^(\d+)\s+(\d+)$/;

/** `rev-list --left-right --count HEAD...@{u}` → `A\tB`. Anything else reads as 0/0. */
export const parseAheadBehind = (out: string): { ahead: number; behind: number } => {
  const m = AHEAD_BEHIND.exec(out.trim());
  return m === null ? { ahead: 0, behind: 0 } : { ahead: Number(m[1]), behind: Number(m[2]) };
};

/**
 * Counts `status --porcelain=v1 -z` entries as they stream (bounded memory: only a partial record
 * is carried). A rename/copy's second (source) path is not an entry; the app's own `.aftermath/`
 * (card worktrees) never counts.
 */
export const statusCounter = () => {
  let carry: Buffer = Buffer.alloc(0);
  let count = 0;
  let skipNext = false;
  const record = (rec: Buffer) => {
    if (skipNext) {
      skipNext = false;
      return;
    }
    if (rec.length < 4) return;
    const x = String.fromCharCode(rec[0] ?? 0);
    if (x === "R" || x === "C") skipNext = true;
    const path = rec.subarray(3).toString("utf8");
    if (path === AFTERMATH_ENTRY || path.startsWith(`${AFTERMATH_ENTRY}/`)) return;
    count += 1;
  };
  return {
    push: (chunk: Buffer) => {
      let data = carry.length === 0 ? chunk : Buffer.concat([carry, chunk]);
      let at = data.indexOf(NUL);
      while (at !== -1) {
        record(data.subarray(0, at));
        data = data.subarray(at + 1);
        at = data.indexOf(NUL);
      }
      carry = Buffer.from(data);
    },
    /** Entries so far (a trailing record without its NUL counts too). */
    total: () => {
      if (carry.length > 0) {
        record(carry);
        carry = Buffer.alloc(0);
      }
      return count;
    },
  };
};

/** The entry count of a whole `status --porcelain=v1 -z` output. */
export const parseStatusCount = (out: Buffer): number => {
  const counter = statusCounter();
  counter.push(out);
  return counter.total();
};

const isDirectory = (path: string) =>
  Effect.promise(() =>
    stat(path).then(
      (s) => s.isDirectory(),
      () => false,
    ),
  );

const present = (path: string) =>
  Effect.promise(() =>
    lstat(path).then(
      () => true,
      () => false,
    ),
  );

const mtimeMs = (path: string) =>
  Effect.promise(() =>
    stat(path).then(
      (s): number | null => Math.floor(s.mtimeMs),
      () => null,
    ),
  );

const gitError = (e: RemoteRunError) =>
  new WorktreeError({ reason: e.failure === "timeout" ? "git-timeout" : "git-error" });

/**
 * C2 §2, §6 "States": `no-git` when `root` is not a folder or has no `.git`; `unsafe-repo` when
 * its `.git` is not in its checked shape (a root that is itself a linked worktree included), with
 * no git run; `unborn` / `detached` / `branch` otherwise. A git that fails or times out fails with
 * `WorktreeError` (the RPC shows it as `no-git`).
 */
export const projectGitStatus = (root: string): Effect.Effect<ProjectGitStatus, WorktreeError> =>
  Effect.gen(function* () {
    if (!(yield* isDirectory(root)) || !(yield* present(join(root, ".git")))) return { state: "no-git" } as const;
    const gitDir = projectGitDir(root);
    if (!gitDir.ok) return { state: "unsafe-repo", detail: gitDir.detail } as const;
    const context = yield* projectReadContext(root).pipe(
      Effect.map((c) => ({ ok: true as const, c })),
      Effect.catchIf(
        (e: WorktreeError) => e.reason === "not-git" || e.reason === "unsafe-repo",
        (e) => Effect.succeed({ ok: false as const, error: e }),
      ),
    );
    if (!context.ok) {
      const e = context.error;
      if (e.reason !== "unsafe-repo") return { state: "no-git" } as const;
      return e.detail === undefined ? ({ state: "unsafe-repo" } as const) : ({ state: "unsafe-repo", detail: e.detail } as const);
    }
    const { realRoot, commonDir, ownerEnv } = context.c;
    /** `""` for the exit codes that mean "no such value" for this command; any other failure fails. */
    const read = (args: readonly string[], none: readonly number[] = [EXIT_NONE]) =>
      runRemoteGit(realRoot, args, ownerEnv, { mode: "local", readOnly: true }).pipe(
        Effect.map((s) => s.trim()),
        Effect.catchIf(
          (e: RemoteRunError) => e.failure === "exit" && e.exitCode !== null && none.includes(e.exitCode),
          () => Effect.succeed(""),
        ),
        Effect.mapError(gitError),
      );
    const counter = statusCounter();
    yield* runRemoteGit(
      realRoot,
      ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=dirty", "--no-renames"],
      ownerEnv,
      { mode: "local", readOnly: true, onStdout: (chunk) => counter.push(chunk) },
    ).pipe(Effect.mapError(gitError));
    const dirty = counter.total();
    const branch = yield* read(["symbolic-ref", "-q", "--short", "HEAD"]);
    const sha = yield* read(["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
    if (branch === "") {
      return FULL_SHA.test(sha) ? ({ state: "detached", sha, dirty } as const) : ({ state: "no-git" } as const);
    }
    if (sha === "") return { state: "unborn", branch, dirty } as const;
    // Exit 128: no upstream configured, or its ref is gone (told apart by `branch.<b>.merge`).
    const upstream = (yield* read(["rev-parse", "--abbrev-ref", "@{upstream}"], [EXIT_FATAL])) || null;
    const remote = (yield* read(["config", "--get", `branch.${branch}.remote`])) || null;
    const merge = yield* read(["config", "--get", `branch.${branch}.merge`]);
    const upstreamGone = upstream === null && remote !== null && merge !== "";
    const { ahead, behind } =
      upstream === null
        ? { ahead: 0, behind: 0 }
        : parseAheadBehind(yield* read(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]));
    const record = fetchRecord(realRoot);
    // The owner's own fetches count too: git rewrites FETCH_HEAD on every fetch.
    const fetchHeadAt = yield* mtimeMs(join(commonDir, "FETCH_HEAD"));
    const known = [record.okAt, fetchHeadAt].filter((t): t is number => t !== null);
    return {
      state: "branch",
      branch,
      upstream,
      upstreamGone,
      remote,
      ahead,
      behind,
      diverged: ahead > 0 && behind > 0,
      dirty,
      lastFetchAt: known.length === 0 ? null : Math.max(...known),
      fetchError: record.error,
    } as const;
  });
