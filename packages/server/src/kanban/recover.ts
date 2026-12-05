import { lstat } from "node:fs/promises";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import * as CardRuns from "../db/card-runs.js";
import * as Projects from "../db/projects.js";
import * as Worktrees from "../db/worktrees.js";
import { requireProjectGitDir } from "../git/project-git-dir.js";
import { worktreeStatus } from "../git/worktree.js";

/**
 * Boot only, after `recoverInterruptedTurns` and before the listener opens: no card run
 * survives a restart. Every `pending`, `queued` and `running` run becomes `interrupted` and its
 * card shows Resume (Retry review in Review). Nothing is restarted, queued, forked or scheduled
 * here (the engine does not exist yet); the returned runs go to the engine once it is built,
 * which requeues them when `board.resumeAfterRestart` is on (C1 §5, `KanbanEngine.resumeAfterRestart`).
 */
export const recoverCardRuns: Effect.Effect<
  ReadonlyArray<CardRuns.InterruptedAtBoot>,
  never,
  SqlClient.SqlClient
> = Effect.gen(function* () {
  const runs = yield* CardRuns.interruptAllLive(new Date().toISOString());
  yield* Effect.sync(() => console.error(`[server] recovered ${runs.length} card run(s)`));
  return runs;
});

/** Whether anything (even a dangling symlink) is at `path`. */
const pathExists = (path: string) =>
  Effect.promise(() =>
    lstat(path).then(
      () => true,
      () => false,
    ),
  );

/**
 * Boot only, before the listener opens: worktree rows a quit left mid-git are reconciled
 * against `git worktree list`, and never made `active` unless git really lists the tree.
 * - `creating`: adopted (`active`) when git lists it at its path on its branch; dropped when
 *   neither its branch nor its folder exists (the next start makes it afresh, same slug);
 *   `stale` otherwise (the next start re-attaches its own branch, or surfaces a folder in the
 *   way). A card can never end up with two worktrees.
 * - `removing`: `removed` when git no longer lists it and the folder is gone; otherwise
 *   `removal-failed` (the tree may be half-deleted, so no run starts there until the owner
 *   retries the removal or presses Recreate).
 * A git failure leaves the safe state (`stale` / `removal-failed`). Logs carry counts only.
 *
 * Phase 10 T12 (ruling 11.6.20): a worktree chat's row (`origin = 'chat'`) settles exactly as a
 * card's: the query and every step below ignore the origin on purpose. A chat create the quit
 * cut before its thread bind is left with no thread, so the board lists it as a `chat` orphan
 * (an adopted `active` one included) and nothing is lost silently.
 */
export const recoverWorktrees: Effect.Effect<number, never, SqlClient.SqlClient> = Effect.gen(function* () {
  const rows = yield* Worktrees.listUnsettled();
  for (const w of rows) {
    const project = yield* Projects.get(w.projectId);
    const status = Option.isNone(project)
      ? null
      : // R9-8: a refused project repo reads like a git failure (the safe state).
        yield* requireProjectGitDir(project.value.path).pipe(
          Effect.andThen(worktreeStatus(project.value.path, w.path, w.branch)),
          Effect.catch(() => Effect.succeed(null)),
        );
    const folder = yield* pathExists(w.path);
    if (w.state === "creating") {
      if (status === "active") yield* Worktrees.setState(w.id, "creating", "active");
      else if (status === "branch-missing" && !folder) yield* Worktrees.deleteCreating(w.id);
      else yield* Worktrees.setState(w.id, "creating", "stale");
    } else {
      const gone = (status === "missing" || status === "branch-missing") && !folder;
      yield* Worktrees.setState(w.id, "removing", gone ? "removed" : "removal-failed");
    }
  }
  if (rows.length > 0) yield* Effect.sync(() => console.error(`[server] reconciled ${rows.length} worktree row(s)`));
  return rows.length;
});
