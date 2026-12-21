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

/** Streaming parser for `git status --porcelain=v2 --branch -z --no-renames` (branch headers + dirty count). */
const porcelainV2Parser = () => {
  let carry: Buffer = Buffer.alloc(0);
  let dirty = 0;
  let skipNext = false;
  let oid = "";
  let head = "";
  let upstream: string | null = null;
  let hasAb = false;
  let ahead = 0;
  let behind = 0;

  const isAftermath = (path: string) => path === AFTERMATH_ENTRY || path.startsWith(`${AFTERMATH_ENTRY}/`);

  const nthFieldStart = (line: string, count: number): number => {
    let pos = 0;
    for (let k = 0; k < count; k += 1) {
      const sp = line.indexOf(" ", pos);
      if (sp === -1) return -1;
      pos = sp + 1;
    }
    return pos;
  };

  const record = (rec: Buffer) => {
    if (skipNext) {
      skipNext = false;
      return;
    }
    if (rec.length === 0) return;
    const tag = rec[0];
    if (tag === 0x23 /* '#' */) {
      const line = rec.toString("utf8");
      if (line.startsWith("# branch.oid ")) oid = line.slice("# branch.oid ".length);
      else if (line.startsWith("# branch.head ")) head = line.slice("# branch.head ".length);
      else if (line.startsWith("# branch.upstream ")) upstream = line.slice("# branch.upstream ".length);
      else if (line.startsWith("# branch.ab ")) {
        const m = /^\+(\d+)\s+-(\d+)$/.exec(line.slice("# branch.ab ".length).trim());
        if (m !== null) {
          hasAb = true;
          ahead = Number(m[1]);
          behind = Number(m[2]);
        }
      }
      return;
    }
    if (tag === 0x3f /* '?' */) {
      const path = rec.subarray(2).toString("utf8");
      if (!isAftermath(path)) dirty += 1;
      return;
    }
    if (tag === 0x31 /* '1' */) {
      const line = rec.toString("utf8");
      const at = nthFieldStart(line, 8);
      const path = at === -1 ? "" : line.slice(at);
      if (path !== "" && !isAftermath(path)) dirty += 1;
      return;
    }
    if (tag === 0x32 /* '2' */) {
      skipNext = true;
      const line = rec.toString("utf8");
      const at = nthFieldStart(line, 9);
      const path = at === -1 ? "" : line.slice(at);
      if (path !== "" && !isAftermath(path)) dirty += 1;
      return;
    }
    if (tag === 0x75 /* 'u' */) {
      const line = rec.toString("utf8");
      const at = nthFieldStart(line, 10);
      const path = at === -1 ? "" : line.slice(at);
      if (path !== "" && !isAftermath(path)) dirty += 1;
    }
  };

  return {
    push: (chunk: Buffer) => {
      const data = carry.length === 0 ? chunk : Buffer.concat([carry, chunk]);
      let start = 0;
      let at = data.indexOf(NUL, start);
      while (at !== -1) {
        record(data.subarray(start, at));
        start = at + 1;
        at = data.indexOf(NUL, start);
      }
      carry = start === 0 ? Buffer.from(data) : Buffer.from(data.subarray(start));
    },
    finish: () => {
      if (carry.length > 0) {
        record(carry);
        carry = Buffer.alloc(0);
      }
      return { oid, head, upstream, hasAb, ahead, behind, dirty };
    },
  };
};

export interface ProjectGitStatusWithContext {
  readonly status: ProjectGitStatus;
  readonly realRoot: string | null;
  readonly headSha: string;
  readonly branchRef: string;
}

/**
 * Internal rich status reader used by `readBoardGit` so the checkout context (`realRoot`) and
 * `HEAD` ref/sha are shared without spawning duplicate `projectReadContext` / `readHeads` calls.
 */
export const projectGitStatusWithContext = (root: string): Effect.Effect<ProjectGitStatusWithContext, WorktreeError> =>
  Effect.gen(function* () {
    if (!(yield* isDirectory(root)) || !(yield* present(join(root, ".git")))) {
      return { status: { state: "no-git" }, realRoot: null, headSha: "", branchRef: "" };
    }
    const gitDir = projectGitDir(root);
    if (!gitDir.ok) {
      return { status: { state: "unsafe-repo", detail: gitDir.detail }, realRoot: null, headSha: "", branchRef: "" };
    }
    const context = yield* projectReadContext(root).pipe(
      Effect.map((c) => ({ ok: true as const, c })),
      Effect.catchIf(
        (e: WorktreeError) => e.reason === "not-git" || e.reason === "unsafe-repo",
        (e) => Effect.succeed({ ok: false as const, error: e }),
      ),
    );
    if (!context.ok) {
      const e = context.error;
      if (e.reason !== "unsafe-repo") return { status: { state: "no-git" }, realRoot: null, headSha: "", branchRef: "" };
      return {
        status: e.detail === undefined ? { state: "unsafe-repo" } : { state: "unsafe-repo", detail: e.detail },
        realRoot: null,
        headSha: "",
        branchRef: "",
      };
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
    const parser = porcelainV2Parser();
    const [, fetchHeadAt] = yield* Effect.all(
      [
        runRemoteGit(
          realRoot,
          ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--ignore-submodules=dirty", "--no-renames"],
          ownerEnv,
          { mode: "local", readOnly: true, onStdout: (chunk) => parser.push(chunk) },
        ).pipe(Effect.mapError(gitError)),
        mtimeMs(join(commonDir, "FETCH_HEAD")),
      ],
      { concurrency: 2 },
    );
    const parsed = parser.finish();
    const { dirty } = parsed;
    const sha = FULL_SHA.test(parsed.oid) ? parsed.oid : "";
    if (parsed.head === "" || parsed.head === "(detached)") {
      return {
        status: sha !== "" ? ({ state: "detached", sha, dirty } as const) : ({ state: "no-git" } as const),
        realRoot,
        headSha: sha,
        branchRef: "",
      };
    }
    const branch = parsed.head;
    const branchRef = `refs/heads/${branch}`;
    if (sha === "") {
      return { status: { state: "unborn", branch, dirty } as const, realRoot, headSha: "", branchRef };
    }
    // In `status --porcelain=v2 --branch`: `# branch.upstream` is emitted whenever a tracking
    // branch is configured, but `# branch.ab` is ONLY emitted when the upstream ref actually exists.
    const upstream = parsed.upstream !== null && parsed.hasAb ? parsed.upstream : null;
    const [remoteRaw, merge] =
      upstream !== null || parsed.upstream !== null
        ? [yield* read(["config", "--get", `branch.${branch}.remote`]), ""]
        : yield* Effect.all(
            [read(["config", "--get", `branch.${branch}.remote`]), read(["config", "--get", `branch.${branch}.merge`])],
            { concurrency: 2 },
          );
    const remote = remoteRaw || null;
    const upstreamGone =
      upstream === null && ((parsed.upstream !== null && !parsed.hasAb) || (remote !== null && merge !== ""));
    const ahead = upstream === null ? 0 : parsed.ahead;
    const behind = upstream === null ? 0 : parsed.behind;
    const record = fetchRecord(realRoot);
    const known = [record.okAt, fetchHeadAt].filter((t): t is number => t !== null);
    return {
      status: {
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
      } as const,
      realRoot,
      headSha: sha,
      branchRef,
    };
  });

/**
 * C2 §2, §6 "States": `no-git` when `root` is not a folder or has no `.git`; `unsafe-repo` when
 * its `.git` is not in its checked shape (a root that is itself a linked worktree included), with
 * no git run; `unborn` / `detached` / `branch` otherwise. A git that fails or times out fails with
 * `WorktreeError` (the RPC shows it as `no-git`).
 */
export const projectGitStatus = (root: string): Effect.Effect<ProjectGitStatus, WorktreeError> =>
  projectGitStatusWithContext(root).pipe(Effect.map((r) => r.status));
