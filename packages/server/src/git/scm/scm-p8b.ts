import { execFile } from "node:child_process";
import {
  SCM_BRANCH_DETAIL_MAX,
  SCM_WORKTREE_SIZE_TTL_MS,
  type ScmBranchDetail,
  type ScmBranchDetails,
  type ScmEntry,
  ScmRefused,
  type ScmWorktree,
  type ScmWorktreeSize,
} from "@aftermath/contracts";
import { Effect } from "effect";
import type { RemoteRunError } from "../remote.js";
import { readHeads } from "../sync.js";
import {
  type CommitRecord,
  ownerText,
  type ScmRepo,
  SCM_COMMIT_TIMEOUT_MS,
  scmHookedWrite,
  scmRead,
  scmReadValue,
  scmToRefused,
  scmWrite,
} from "./scm-service.js";
import { keptReason } from "./worktree-list.js";

/*
 * UI v3 P8b, the Git page's parts that had no server: branch details (ahead/behind against the
 * upstream and the base, the tip commit), worktree disk sizes (lazy, cached), "Prune idle", and a
 * commit's revert. The caller resolved the repository (the project checkout or a card worktree)
 * and holds the engine's `withGit` lock around every write. Logs carry reason tags only.
 */

const refused = (reason: ScmRefused["reason"], message: string) =>
  new ScmRefused({ reason, message });
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const CARD_BRANCH = "aftermath/";
const AB_CONCURRENCY = 8;
const LIST_MAX_BUFFER = 16 * 1024 * 1024;

// ---------------------------------------------------------------------------------------------
// Branches.
// ---------------------------------------------------------------------------------------------

/** `%(upstream:track,nobracket)`: "ahead 3, behind 2", "ahead 1", "gone" or "" (pure). */
export const parseTrack = (
  track: string,
): { readonly ahead: number; readonly behind: number; readonly gone: boolean } => {
  if (track.trim() === "gone") return { ahead: 0, behind: 0, gone: true };
  const ahead = /ahead (\d+)/.exec(track);
  const behind = /behind (\d+)/.exec(track);
  return {
    ahead: ahead === null ? 0 : Number(ahead[1]),
    behind: behind === null ? 0 : Number(behind[1]),
    gone: false,
  };
};

const F = "%00";
export const BRANCH_DETAIL_FORMAT = [
  "%(refname)",
  "%(upstream:short)",
  "%(upstream:track,nobracket)",
  "%(committerdate:unix)",
  "%(HEAD)",
  "%(authorname)",
  "%(symref)",
  "%(worktreepath)",
  "%(subject)",
].join(F);

type ParsedRef = Omit<ScmBranchDetail, "aheadBase" | "behindBase" | "mainCheckout"> & { readonly ref: string };

/** `for-each-ref --format=BRANCH_DETAIL_FORMAT refs/heads refs/remotes` (pure), symrefs (`origin/HEAD`) left out. */
export const parseBranchRefs = (out: string): ParsedRef[] =>
  out
    .split("\n")
    .filter((l) => l !== "")
    .flatMap((l): ParsedRef[] => {
      const [
        ref = "",
        upstream = "",
        track = "",
        at = "0",
        head = "",
        author = "",
        symref = "",
        worktree = "",
        ...subject
      ] = l.split("\0");
      if (symref !== "") return [];
      const remote = ref.startsWith("refs/remotes/");
      if (!remote && !ref.startsWith("refs/heads/")) return [];
      const name = ref.slice(remote ? "refs/remotes/".length : "refs/heads/".length);
      const t = parseTrack(track);
      const hasUpstream = !remote && upstream !== "";
      const leaf = remote ? name.slice(name.indexOf("/") + 1) : name;
      return [
        {
          ref,
          name,
          remote,
          current: head === "*",
          upstream: hasUpstream ? upstream : null,
          upstreamGone: hasUpstream && t.gone,
          ahead: hasUpstream && !t.gone ? t.ahead : null,
          behind: hasUpstream && !t.gone ? t.behind : null,
          author,
          subject: subject.join("\0"),
          committedAt: Number(at) * 1000 || 0,
          card: leaf.startsWith(CARD_BRANCH),
          ...(!remote && worktree !== "" ? { worktreePath: worktree } : {}),
        },
      ];
    });

/** The base the branches are compared to: the remote's HEAD branch, else origin/main…, else main / master (checked in memory against `all`). */
const baseRef = (repo: ScmRepo, all: ReadonlyArray<ParsedRef>) =>
  Effect.gen(function* () {
    const remoteHead = yield* scmReadValue(repo, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]).pipe(
      Effect.catch(() => Effect.succeed("")),
    );
    if (remoteHead.startsWith("refs/remotes/")) return remoteHead;
    const known = new Set(all.map((b) => b.ref));
    for (const ref of [
      "refs/remotes/origin/main",
      "refs/remotes/origin/master",
      "refs/heads/main",
      "refs/heads/master",
    ]) {
      if (known.has(ref)) return ref;
    }
    return null;
  });

/** Single-process ahead/behind for all refs via Git 2.41+ `%(ahead-behind:<base>)`; null when unsupported. */
const batchAheadBehind = (repo: ScmRepo, base: string) =>
  scmRead(
    repo,
    ["for-each-ref", `--format=%(refname)%00%(ahead-behind:${base})`, "refs/heads/", "refs/remotes/"],
    { maxBuffer: LIST_MAX_BUFFER },
  ).pipe(
    Effect.map((out) => {
      const map = new Map<string, readonly [number, number]>();
      for (const line of out.split("\n")) {
        if (line === "") continue;
        const nul = line.indexOf("\u0000");
        if (nul === -1) continue;
        const ref = line.slice(0, nul);
        const m = /^(\d+)\s+(\d+)$/.exec(line.slice(nul + 1).trim());
        if (m !== null) map.set(ref, [Number(m[1]), Number(m[2])]);
      }
      return map;
    }),
    Effect.catch(() => Effect.succeed<Map<string, readonly [number, number]> | null>(null)),
  );

const shortRef = (ref: string) => ref.replace(/^refs\/(?:heads|remotes)\//, "");

/** P8b Branches: every local and remote branch with where it stands, newest first. */
export const branchDetails = (repo: ScmRepo): Effect.Effect<ScmBranchDetails, ScmRefused> =>
  Effect.gen(function* () {
    const out = yield* scmRead(
      repo,
      [
        "for-each-ref",
        "--sort=-committerdate",
        `--format=${BRANCH_DETAIL_FORMAT}`,
        "refs/heads/",
        "refs/remotes/",
      ],
      {
        maxBuffer: LIST_MAX_BUFFER,
      },
    ).pipe(Effect.mapError(scmToRefused(repo, "git could not list branches")));
    const all = parseBranchRefs(out);
    const [base, mainPath] = yield* Effect.all([
      baseRef(repo, all),
      // The repository's main worktree: the first `git worktree list` names.
      scmReadValue(repo, ["worktree", "list", "--porcelain"]).pipe(
        Effect.map((s) => /^worktree (.+)$/m.exec(s)?.[1] ?? null),
        Effect.catch(() => Effect.succeed(null)),
      ),
    ]);
    const mainOf = (b: ParsedRef) =>
      b.worktreePath !== undefined && mainPath !== null ? { mainCheckout: b.worktreePath === mainPath } : {};
    // The current branch and the base are always listed, whatever the cap leaves out.
    const pinned = all.filter((b) => b.current || b.ref === base);
    const refs = [...pinned, ...all.filter((b) => !pinned.includes(b)).slice(0, Math.max(0, SCM_BRANCH_DETAIL_MAX - pinned.length))];
    const batched = base === null ? null : yield* batchAheadBehind(repo, base);
    const branches =
      batched !== null
        ? refs.map(({ ref, ...b }): ScmBranchDetail => {
            if (base === null || ref === base) {
              return { ...b, ...mainOf({ ref, ...b }), aheadBase: null, behindBase: null };
            }
            const ab = batched.get(ref);
            return {
              ...b,
              ...mainOf({ ref, ...b }),
              aheadBase: ab === undefined ? null : ab[0],
              behindBase: ab === undefined ? null : ab[1],
            };
          })
        : yield* Effect.forEach(
            refs,
            ({ ref, ...b }) =>
              base === null || ref === base
                ? Effect.succeed<ScmBranchDetail>({ ...b, ...mainOf({ ref, ...b }), aheadBase: null, behindBase: null })
                : scmReadValue(repo, [
                    "rev-list",
                    "--left-right",
                    "--count",
                    `${base}...${ref}`,
                    "--",
                  ]).pipe(
                    Effect.map((s): ScmBranchDetail => {
                      const m = /^(\d+)\s+(\d+)$/.exec(s);
                      return {
                        ...b,
                        ...mainOf({ ref, ...b }),
                        aheadBase: m === null ? null : Number(m[2]),
                        behindBase: m === null ? null : Number(m[1]),
                      };
                    }),
                    Effect.catch(() =>
                      Effect.succeed<ScmBranchDetail>({ ...b, ...mainOf({ ref, ...b }), aheadBase: null, behindBase: null }),
                    ),
                  ),
            { concurrency: AB_CONCURRENCY },
          );
    return {
      base: base === null ? null : shortRef(base),
      branches,
      truncated: all.length > refs.length,
    };
  });

// ---------------------------------------------------------------------------------------------
// Revert.
// ---------------------------------------------------------------------------------------------

const IN_PROGRESS = ["MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"] as const;

const subjectLabel = (subject: string) =>
  subject.length > 60 ? `${subject.slice(0, 59)}…` : subject;
/** The Undo stack's line for a revert. */
export const revertLabel = (subject: string, ref: string): string =>
  `Revert “${subjectLabel(subject)}”${ref.startsWith("refs/heads/") ? ` on ${ref.slice("refs/heads/".length)}` : ""}`;

/**
 * P8b History: `git revert --no-edit <sha>` on the checked-out branch, as the owner (their hooks on
 * the project checkout). Refused on a detached HEAD, with any tracked change or an operation in
 * progress, for a merge commit, and for a commit the branch does not contain. A revert that
 * conflicts is aborted (`git revert --abort`): nothing changes. The caller holds `withGit`.
 */
export const revertCommit = (repo: ScmRepo, sha: string, entries: ReadonlyArray<ScmEntry>) =>
  Effect.gen(function* () {
    if (!FULL_SHA.test(sha)) return yield* Effect.fail(refused("not-allowed", "Not a commit"));
    const heads = yield* readHeads(repo.dir).pipe(
      Effect.mapError(scmToRefused(repo, "git could not read HEAD")),
    );
    if (!heads.ref.startsWith("refs/heads/") || !FULL_SHA.test(heads.head)) {
      return yield* Effect.fail(refused("not-allowed", "Check out a branch to revert on"));
    }
    if (entries.some((e) => e.kind !== "untracked")) {
      return yield* Effect.fail(
        refused("changed", "Commit or discard your changes first: a revert needs a clean tree"),
      );
    }
    for (const ref of IN_PROGRESS) {
      if ((yield* scmReadValue(repo, ["rev-parse", "--verify", "-q", ref])) !== "") {
        return yield* Effect.fail(
          refused("busy", "Finish the merge, rebase or revert in progress first"),
        );
      }
    }
    const full = yield* scmReadValue(repo, ["rev-parse", "--verify", "-q", `${sha}^{commit}`]);
    if (full !== sha)
      return yield* Effect.fail(refused("changed", "That commit is not in this repository"));
    const mergeBase = yield* scmReadValue(repo, ["merge-base", sha, "HEAD"]).pipe(
      Effect.catch(() => Effect.succeed("")),
    );
    if (mergeBase !== sha)
      return yield* Effect.fail(refused("not-allowed", "That commit is not on this branch"));
    const parents = (yield* scmReadValue(repo, ["rev-list", "--parents", "-n", "1", sha, "--"]))
      .split(" ")
      .slice(1);
    if (parents.length > 1)
      return yield* Effect.fail(
        refused("not-allowed", "A merge commit can't be reverted here; revert it in a terminal"),
      );
    const subject = yield* scmReadValue(repo, ["show", "-s", "--format=%s", sha, "--"]);
    const failed = yield* scmHookedWrite(repo, ["revert", "--no-edit", sha], {
      timeoutMs: SCM_COMMIT_TIMEOUT_MS,
    }).pipe(
      Effect.as(null),
      Effect.catch((e: RemoteRunError) => Effect.succeed(e)),
    );
    if (failed !== null) {
      // A conflict (or a hook's refusal) leaves the revert in progress: put everything back.
      const pending = yield* scmReadValue(repo, [
        "rev-parse",
        "--verify",
        "-q",
        "REVERT_HEAD",
      ]).pipe(Effect.catch(() => Effect.succeed("")));
      if (pending !== "") yield* scmWrite(repo, ["revert", "--abort"]).pipe(Effect.ignore);
      if (failed.failure === "timeout")
        return yield* Effect.fail(refused("timeout", "git did not finish in time"));
      return yield* Effect.fail(
        refused(
          "git-error",
          pending !== ""
            ? "The revert conflicts with later changes; nothing was changed"
            : ownerText(failed.stderr, repo.dir) || "git revert failed",
        ),
      );
    }
    const after = yield* readHeads(repo.dir).pipe(
      Effect.mapError(scmToRefused(repo, "git could not read HEAD")),
    );
    const rec: CommitRecord = { ref: heads.ref, sha: after.head, parent: heads.head };
    return { rec, label: revertLabel(subject, heads.ref) };
  });

// ---------------------------------------------------------------------------------------------
// Worktree sizes.
// ---------------------------------------------------------------------------------------------

const DU_TIMEOUT_MS = 60_000;
const SIZE_CONCURRENCY = 2;
const sizes = new Map<string, { readonly bytes: number | null; readonly at: number }>();
const pending = new Map<string, Promise<number | null>>();

/** `du -sk <path>`'s first field (pure), in bytes; null when unreadable. */
export const parseDu = (out: string): number | null => {
  const m = /^(\d+)\s/.exec(out);
  return m === null ? null : Number(m[1]) * 1024;
};

const du = (path: string): Promise<number | null> =>
  new Promise((resolve) => {
    execFile(
      "/usr/bin/du",
      ["-sk", path],
      { timeout: DU_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        // du exits 1 for one unreadable file inside the tree; its total is still printed.
        resolve(error !== null && stdout === "" ? null : parseDu(stdout));
      },
    );
  });

/** TEST ONLY: forget every cached size. */
export const clearWorktreeSizes = (): void => sizes.clear();

/** Each worktree's disk size, cached for `SCM_WORKTREE_SIZE_TTL_MS` (`refresh`: read again). */
export const worktreeSizes = (
  worktrees: ReadonlyArray<ScmWorktree>,
  opts: { readonly refresh: boolean; readonly now?: number },
) =>
  Effect.forEach(
    worktrees,
    (w): Effect.Effect<ScmWorktreeSize> => {
      if (w.prunable) return Effect.succeed({ path: w.path, bytes: null });
      const now = opts.now ?? Date.now();
      const cached = sizes.get(w.path);
      if (!opts.refresh && cached !== undefined && now - cached.at < SCM_WORKTREE_SIZE_TTL_MS) {
        return Effect.succeed({ path: w.path, bytes: cached.bytes });
      }
      return Effect.promise(() => {
        let running = pending.get(w.path);
        if (running === undefined) {
          running = du(w.path).finally(() => pending.delete(w.path));
          pending.set(w.path, running);
        }
        return running;
      }).pipe(
        Effect.tap((bytes) => Effect.sync(() => sizes.set(w.path, { bytes, at: Date.now() }))),
        Effect.map((bytes) => ({ path: w.path, bytes })),
      );
    },
    { concurrency: SIZE_CONCURRENCY },
  );

// ---------------------------------------------------------------------------------------------
// Prune idle.
// ---------------------------------------------------------------------------------------------

/**
 * P8b "Prune idle": `git worktree remove <path>` (never `--force`: git itself refuses a tree with
 * changes) for each asked path that `listed` (read under the caller's `withGit`, with `dirty`)
 * still shows idle. Paths not listed in this repository are kept, never touched.
 */
export const pruneWorktrees = (
  repo: ScmRepo,
  listed: ReadonlyArray<ScmWorktree>,
  paths: ReadonlyArray<string>,
  now: number,
) =>
  Effect.gen(function* () {
    const removed: string[] = [];
    const kept: { path: string; reason: string }[] = [];
    for (const path of new Set(paths)) {
      const w = listed.find((x) => x.path === path);
      if (w === undefined) {
        kept.push({ path, reason: "not a worktree of this repository" });
        continue;
      }
      const why = keptReason(w, now);
      if (why !== null) {
        kept.push({ path, reason: why });
        continue;
      }
      const done = yield* scmWrite(repo, ["worktree", "remove", w.path]).pipe(
        Effect.as(null),
        Effect.catch((e: RemoteRunError) =>
          Effect.succeed(ownerText(e.stderr ?? "", repo.dir) || "git refused to remove it"),
        ),
      );
      if (done === null) removed.push(w.path);
      else kept.push({ path, reason: done });
    }
    for (const p of removed) sizes.delete(p);
    return { removed, kept };
  });
