import { dirname, sep } from "node:path";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import * as BackgroundJobs from "../db/background-jobs.js";
import * as Projects from "../db/projects.js";
import * as Worktrees from "../db/worktrees.js";
import { copySessionFolder } from "../chat/session-bundle.js";
import { moveWorktreeOutOfProject, removeEmptyLegacyWorktreesDir } from "../git/worktree.js";
import { legacyCardWorktreesDir } from "../git/worktree-location.js";
import { realpathOrSelf } from "../sandbox/policy.js";

/** What the boot move did: moved, left where they were (busy or refused), and why it left them. */
export interface RelocateSummary {
  readonly moved: number;
  readonly kept: number;
}

const inside = (path: string, dir: string): boolean => path === dir || path.startsWith(`${dir}${sep}`);

/**
 * AFT-584, boot only (after `recoverCardRuns` and `recoverWorktrees`, before the listener opens:
 * no card run or chat turn is live): every `active` card or chat worktree still at the legacy
 * `<root>/.aftermath/worktrees/<slug>` is moved outside the project (`moveWorktreeOutOfProject`),
 * its row takes the new path, and each account's CLI sessions for the old cwd are copied to the
 * new one (`copySessionFolder`) so its chat resumes there. A worktree a background job still runs
 * in, or one git refuses to move, stays and keeps working at its old path; the next boot tries
 * again. An emptied legacy folder is removed. Never fails the boot.
 */
export const relocateLegacyWorktrees = (
  configDirs: ReadonlyArray<string | null>,
): Effect.Effect<RelocateSummary, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const rows = yield* Worktrees.listActive();
    // Fast skip when no active worktree path even contains `.aftermath/worktrees`.
    const legacyCandidates = rows.filter((w) => w.path.includes(`${sep}.aftermath${sep}worktrees`));
    if (legacyCandidates.length === 0) return { moved: 0, kept: 0 };
    const busy = (yield* BackgroundJobs.running().pipe(Effect.orElseSucceed(() => []))).flatMap((j) =>
      j.cwd === null || j.cwd === undefined ? [] : [realpathOrSelf(j.cwd)],
    );
    let moved = 0;
    let kept = 0;
    const roots = new Set<string>();
    const projectRoots = new Map<string, { readonly root: string; readonly realRoot: string } | null>();
    for (const w of legacyCandidates) {
      let cached = projectRoots.get(w.projectId);
      if (cached === undefined) {
        const project = yield* Projects.get(w.projectId).pipe(Effect.orElseSucceed(() => Option.none()));
        cached = Option.isNone(project)
          ? null
          : { root: project.value.path, realRoot: realpathOrSelf(project.value.path) };
        projectRoots.set(w.projectId, cached);
      }
      if (cached === null) continue;
      const { root, realRoot } = cached;
      if (dirname(w.path) !== legacyCardWorktreesDir(realRoot) && dirname(w.path) !== legacyCardWorktreesDir(root)) continue;
      roots.add(root);
      if (busy.some((cwd) => inside(cwd, w.path))) {
        kept += 1;
        continue;
      }
      const target = yield* moveWorktreeOutOfProject(root, w.path).pipe(
        Effect.map((p): string | null => p),
        Effect.catch((e) =>
          Effect.sync(() => {
            console.error(`[server] worktree move: kept at its old path (${e.reason})`);
            return null;
          }),
        ),
      );
      if (target === null) {
        kept += 1;
        continue;
      }
      const recorded = yield* Worktrees.setPath(w.id, w.path, target);
      if (!recorded) {
        // The row changed under us (nothing else runs at boot): say so; the tree is at `target`.
        console.error("[server] worktree move: its row changed meanwhile, not updated");
        kept += 1;
        continue;
      }
      for (const dir of configDirs) {
        yield* Effect.promise(() => copySessionFolder(dir, w.path, target).catch(() => 0));
      }
      moved += 1;
    }
    for (const root of roots) yield* removeEmptyLegacyWorktreesDir(root).pipe(Effect.ignore);
    if (moved + kept > 0) console.error(`[server] worktrees moved out of project folders: ${moved} moved, ${kept} kept`);
    return { moved, kept };
  });
