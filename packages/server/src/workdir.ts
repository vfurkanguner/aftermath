import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { NotFound } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import * as GitRefMoves from "./db/git-ref-moves.js";
import * as Projects from "./db/projects.js";
import * as Threads from "./db/threads.js";
import * as Worktrees from "./db/worktrees.js";
import { branchPoint, gatesBase } from "./git/worktree.js";

/**
 * The one seam that decides where a project or thread works and what its diff is measured
 * against. Nothing else computes a cwd or a base: the turn's cwd, the approval gate's
 * outside-cwd boundary, the media grant roots, the terminal cwd, the top-bar head and the diff
 * all come from here.
 */

/** The folder every card worktree lives under, relative to the project root. */
export const AFTERMATH_DIR = ".aftermath";
/** A full object name (SHA-1 or SHA-256): the only base sha ever handed to git. */
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface Workdir {
  readonly projectId: string;
  readonly path: string;
  readonly kind: "root" | "worktree";
  readonly branch?: string;
  /** A worktree's row state: anything but `active` means no turn or terminal may use it. */
  readonly state?: Worktrees.WorktreeRowState;
}

/**
 * The project's path, or (for a thread with a `worktrees` row, whether `active` or `removed`)
 * that worktree's path. A removed or missing folder is reported by the caller's own folder
 * check (a turn then fails `Worktree folder is missing`). A `threadId` must belong to the project.
 */
export const workdirFor = (projectId: string, threadId?: string) =>
  Effect.gen(function* () {
    const project = yield* Projects.get(projectId);
    if (Option.isNone(project)) {
      return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
    }
    if (threadId !== undefined) {
      const thread = yield* Threads.get(threadId);
      if (Option.isNone(thread) || thread.value.projectId !== projectId) {
        return yield* Effect.fail(new NotFound({ what: "thread", id: threadId }));
      }
      const worktree = yield* Worktrees.byThread(threadId);
      if (Option.isSome(worktree)) {
        const w: Workdir = {
          projectId,
          path: worktree.value.path,
          kind: "worktree",
          branch: worktree.value.branch,
          state: worktree.value.state,
        };
        return w;
      }
    }
    const root: Workdir = { projectId, path: project.value.path, kind: "root" };
    return root;
  });

/**
 * HEAD of the project's checkout for a root thread. For a worktree thread, the base the diff
 * gates judge the card by (`gatesBase`): the card's recorded fork sha (`branchPoint`: the
 * merge-base when the branch was rebased), or, once the card has merged main, its merge base with
 * the newest main commit the harness recorded, so main's own changes (the 2026-12-15 history
 * cleanup's deleted docs) never count as the card's. The drawer's branch +/− and the Changes tab
 * then match `git diff main...<branch>`. When git cannot answer (a missing folder), the recorded
 * base sha.
 *
 * `repo`: that repository's worktree on a thread that works in several; absent, the thread's own folder.
 */
export const diffBaseFor = (threadId: string, repo?: string) =>
  Effect.gen(function* () {
    const thread = yield* Threads.get(threadId);
    if (Option.isNone(thread)) {
      return yield* Effect.fail(new NotFound({ what: "thread", id: threadId }));
    }
    const other = repo === undefined || repo === thread.value.projectId ? undefined : (yield* Worktrees.reposOfThread(threadId)).find((w) => w.projectId === repo);
    if (other === undefined && repo !== undefined && repo !== thread.value.projectId) return yield* Effect.fail(new NotFound({ what: "repository", id: repo }));
    const workdir = other === undefined ? yield* workdirFor(thread.value.projectId, threadId) : { path: other.path, kind: "worktree" as const };
    const worktree = other === undefined ? yield* Worktrees.byThread(threadId) : Option.some(other);
    if (workdir.kind === "worktree" && Option.isSome(worktree) && FULL_SHA.test(worktree.value.baseSha)) {
      const w = worktree.value;
      const trustedMain = yield* GitRefMoves.trustedMainOf(w.projectId, w.baseRef);
      const sha = yield* gatesBase(w.path, w.baseSha, trustedMain).pipe(
        Effect.catch(() => branchPoint(w.path, w.baseSha)),
        Effect.catch(() => Effect.succeed(w.baseSha)),
      );
      if (!FULL_SHA.test(sha)) return { workdir: workdir.path, base: { kind: "head" as const } };
      return {
        workdir: workdir.path,
        base: { kind: "branch-point" as const, branch: w.branch, baseRef: w.baseRef, sha },
      };
    }
    return { workdir: workdir.path, base: { kind: "head" as const } };
  });

/** The kernel's spelling of `path`, or `path` itself when it cannot be resolved. */
const real = (path: string) =>
  Effect.promise(() =>
    realpath(path).then(
      (p) => p,
      () => path,
    ),
  );

/**
 * Note (spec §7.4, owner decision): this confines the Write-family tools and media only. In
 * `auto`, a Bash command may still write anywhere the shell can, `.aftermath/` included; Bash is
 * not path-gated by design.
 *
 * Directories inside the thread's cwd that still count as outside it, for writes (the approval
 * gate) and media. A root thread: `<project realpath>/.aftermath` (the card worktrees), so a
 * root chat cannot silently edit a card's worktree. A worktree thread: none (the root checkout
 * and the sibling worktrees are already outside its cwd).
 */
export const excludedFor = (threadId: string) =>
  Effect.gen(function* () {
    const none: ReadonlyArray<string> = [];
    const thread = yield* Threads.get(threadId);
    if (Option.isNone(thread)) return none;
    const workdir = yield* workdirFor(thread.value.projectId, threadId).pipe(
      Effect.catch(() => Effect.succeed(null)),
    );
    if (workdir === null || workdir.kind === "worktree") return none;
    const project = yield* Projects.get(thread.value.projectId);
    const root = yield* real(workdir.path);
    const excluded: string[] = [join(root, AFTERMATH_DIR)];
    // Project-free General workspace has no `.git`: guard `<root>/.git` from Write/Edit in auto mode
    // so an agent cannot silently plant `.git/config` or hooks.
    if (Option.isSome(project) && project.value.kind === "general") {
      excluded.push(join(root, ".git"));
    }
    return excluded;
  });
