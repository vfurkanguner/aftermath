import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { SCM_WORKTREE_IDLE_DAYS, type ScmWorktree } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import type { WorktreeRow } from "../../db/worktrees.js";
import { parseWorktreeList, type RawWorktree } from "../worktree.js";
import { isAppPath } from "./paths.js";
import { type ScmRepo, scmRead, scmToRefused } from "./scm-service.js";

/*
 * UI v3 Worktrees: every git worktree of a project's repository (`git worktree list`), each linked
 * to the card or worktree chat Aftermath made it for, by path. Read-only: no lock is taken.
 */

/** `worktree list` names every worktree of a full board: room for a large listing. */
const LIST_MAX_BUFFER = 16 * 1024 * 1024;
/** How many worktrees' status are read at once (`dirty`). */
const DIRTY_CONCURRENCY = 4;

const physical = (path: string) => realpath(path).catch(() => null);

/**
 * The listed worktrees with their Aftermath row (pure). A row matches by its path, as stored or
 * resolved (`real`: a path's physical spelling, null when unresolvable); with several rows at one
 * path the newest wins (`rows` oldest first).
 */
export const linkWorktrees = (
  listed: ReadonlyArray<RawWorktree>,
  rows: ReadonlyArray<WorktreeRow>,
  real: ReadonlyMap<string, string | null>,
): ScmWorktree[] =>
  listed.map((w, i) => {
    const wReal = real.get(w.path) ?? null;
    const row = rows.findLast((r) => r.path === w.path || (wReal !== null && (real.get(r.path) ?? null) === wReal));
    return {
      path: w.path,
      branch: w.branch,
      head: w.head,
      detached: w.detached,
      isMain: i === 0,
      locked: w.locked !== null,
      prunable: w.prunable,
      origin: row?.origin ?? null,
      cardId: row?.cardId ?? null,
      threadId: row?.threadId ?? null,
    };
  });

/**
 * Whether `git status --porcelain -z` lists a change (pure). The app's own `.aftermath/` (card
 * worktrees inside an older checkout) is not one, as the Source Control panel never lists it.
 */
export const changedCount = (porcelainZ: string): number => {
  const fields = porcelainZ.split("\0");
  let n = 0;
  for (let i = 0; i < fields.length; i += 1) {
    const record = fields[i]!;
    if (record.length < 4) continue;
    // A rename or copy is followed by its source path.
    if (/[RC]/.test(record.slice(0, 2))) i += 1;
    if (!isAppPath(record.slice(3))) n += 1;
  }
  return n;
};
export const hasChanges = (porcelainZ: string): boolean => changedCount(porcelainZ) > 0;

/** How many uncommitted changes (tracked or untracked) the worktree at `path` has; none when unreadable. */
const dirtyAt = (projectId: string, path: string) =>
  scmRead({ projectId, dir: path, isProject: false }, ["status", "--porcelain", "-z", "--untracked-files=normal"]).pipe(
    Effect.map(changedCount),
    Effect.option,
  );

const DAY_MS = 24 * 60 * 60_000;

/**
 * P8b "Prune idle": whether `w` is one it removes (pure). Not the main checkout, not locked or
 * missing, on a named branch (its commits stay reachable), no card or chat of Aftermath's, known clean, and last used `SCM_WORKTREE_IDLE_DAYS` ago.
 */
export const isIdleWorktree = (
  w: Pick<ScmWorktree, "isMain" | "locked" | "prunable" | "origin" | "cardId" | "threadId" | "dirty" | "lastUsedAt" | "branch" | "detached">,
  now: number,
): boolean =>
  !w.isMain &&
  !w.locked &&
  !w.prunable &&
  // On a named branch only: a detached HEAD's commits may be reachable from nowhere else.
  !w.detached &&
  w.branch !== null &&
  w.origin === null &&
  w.cardId === null &&
  w.threadId === null &&
  w.dirty === false &&
  w.lastUsedAt !== undefined &&
  now - w.lastUsedAt >= SCM_WORKTREE_IDLE_DAYS * DAY_MS;

/** Why "Prune idle" keeps `w` (pure), or null when it is idle. */
export const keptReason = (
  w: Pick<ScmWorktree, "isMain" | "locked" | "prunable" | "origin" | "cardId" | "threadId" | "dirty" | "lastUsedAt" | "branch" | "detached">,
  now: number,
): string | null => {
  if (w.isMain) return "the main checkout";
  if (w.locked) return "locked";
  if (w.prunable) return "its folder is missing";
  if (w.detached || w.branch === null) return "detached HEAD";
  if (w.origin !== null || w.cardId !== null || w.threadId !== null) return "belongs to a card or chat";
  if (w.dirty !== false) return "has uncommitted changes";
  if (!isIdleWorktree(w, now)) return "used recently";
  return null;
};

const mtimeOf = (path: string) =>
  stat(path).then(
    (s) => s.mtimeMs,
    () => 0,
  );

/** When the worktree at `path` was last used: its HEAD commit, its index or HEAD file, the newest; none when unreadable. */
const lastUsedAt = (projectId: string, path: string) =>
  Effect.gen(function* () {
    const repo = { projectId, dir: path, isProject: false };
    const committed = yield* scmRead(repo, ["log", "-1", "--format=%ct", "HEAD", "--"]).pipe(
      Effect.map((s) => Number(s.trim()) * 1000 || 0),
      Effect.catch(() => Effect.succeed(0)),
    );
    const gitDir = yield* scmRead(repo, ["rev-parse", "--absolute-git-dir"]).pipe(
      Effect.map((s) => s.trim()),
      Effect.catch(() => Effect.succeed("")),
    );
    const touched = gitDir === "" ? 0 : Math.max(yield* Effect.promise(() => mtimeOf(join(gitDir, "index"))), yield* Effect.promise(() => mtimeOf(join(gitDir, "HEAD"))));
    const at = Math.max(committed, touched);
    return at > 0 ? Option.some(at) : Option.none<number>();
  });

/** `ScmWorktreeList` for the repository at `repo` (the project checkout) and the project's rows. */
export const worktreeList = (repo: ScmRepo, rows: ReadonlyArray<WorktreeRow>, opts: { readonly dirty: boolean; readonly now?: number }) =>
  Effect.gen(function* () {
    const out = yield* scmRead(repo, ["worktree", "list", "--porcelain", "-z"], { maxBuffer: LIST_MAX_BUFFER }).pipe(
      Effect.mapError(scmToRefused(repo, "git could not list the worktrees")),
    );
    const listed = parseWorktreeList(out);
    const paths = [...new Set([...listed.map((w) => w.path), ...rows.map((r) => r.path)])];
    const resolved = yield* Effect.promise(() => Promise.all(paths.map(async (p) => [p, await physical(p)] as const)));
    const linked = linkWorktrees(listed, rows, new Map(resolved));
    if (!opts.dirty) return linked;
    return yield* Effect.forEach(
      linked,
      (w) =>
        w.prunable || listed.find((l) => l.path === w.path)?.bare === true
          ? Effect.succeed(w)
          : Effect.gen(function* () {
              const d = yield* dirtyAt(repo.projectId, w.path);
              const withDirty: ScmWorktree = Option.isSome(d) ? { ...w, dirty: d.value > 0, changed: d.value } : w;
              if (w.isMain) return withDirty;
              const used = yield* lastUsedAt(repo.projectId, w.path);
              const withUsed: ScmWorktree = Option.isSome(used) ? { ...withDirty, lastUsedAt: used.value } : withDirty;
              return { ...withUsed, idle: isIdleWorktree(withUsed, opts.now ?? Date.now()) };
            }),
      { concurrency: DIRTY_CONCURRENCY },
    );
  });
