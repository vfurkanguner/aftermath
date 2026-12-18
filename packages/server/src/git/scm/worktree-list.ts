import { realpath } from "node:fs/promises";
import type { ScmWorktree } from "@aftermath/contracts";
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
export const hasChanges = (porcelainZ: string): boolean => {
  const fields = porcelainZ.split("\0");
  for (let i = 0; i < fields.length; i += 1) {
    const record = fields[i]!;
    if (record.length < 4) continue;
    // A rename or copy is followed by its source path.
    if (/[RC]/.test(record.slice(0, 2))) i += 1;
    if (!isAppPath(record.slice(3))) return true;
  }
  return false;
};

/** Whether the worktree at `path` has uncommitted changes (tracked or untracked); none when unreadable. */
const dirtyAt = (projectId: string, path: string) =>
  scmRead({ projectId, dir: path, isProject: false }, ["status", "--porcelain", "-z", "--untracked-files=normal"]).pipe(
    Effect.map(hasChanges),
    Effect.option,
  );

/** `ScmWorktreeList` for the repository at `repo` (the project checkout) and the project's rows. */
export const worktreeList = (repo: ScmRepo, rows: ReadonlyArray<WorktreeRow>, opts: { readonly dirty: boolean }) =>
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
          : Effect.map(dirtyAt(repo.projectId, w.path), (d) => (Option.isSome(d) ? { ...w, dirty: d.value } : w)),
      { concurrency: DIRTY_CONCURRENCY },
    );
  });
