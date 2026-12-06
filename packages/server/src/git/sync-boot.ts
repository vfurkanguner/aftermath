import { Cause, type Context, Effect, Option, type Scope } from "effect";
import type { SqlClient } from "effect/sql";
import * as GitRefMoves from "../db/git-ref-moves.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import { projectKey } from "../kanban/e2e-config.js";
import type { KanbanEngineShape } from "../kanban/engine.js";
import { GIT_SYNC_KEY_PREFIX, type GitSync, makeGitSync, parseSyncSetting } from "./sync.js";

/*
 * C2 §3: the git sync at server boot. Projects and the `git.sync.<projectId>` setting from the
 * database, the fast-forward under the board engine's `withGit` lock, the dispatcher's pre-start
 * hook set, and the 5-minute loop forked into the server scope. The caller feeds app focus in
 * (`GitSync.onFocus`) from the shell port's window state.
 */
export const startGitSync = (
  db: Context.Context<SqlClient.SqlClient>,
  board: KanbanEngineShape,
  scope: Scope.Scope,
  /** E2E only (`ServerConfig.testGit*`): a `file://` remote, a shorter loop and gap. */
  test: { readonly testAllowFileProtocol?: boolean; readonly intervalMs?: number | undefined; readonly minGapMs?: number | undefined } = {},
): Effect.Effect<GitSync> =>
  Effect.gen(function* () {
    const withDb = Effect.provideContext(db);
    /** A database failure reads as `fallback` (never a defect in the loop); interrupts pass. */
    const orElse =
      <A>(fallback: A) =>
      <E>(effect: Effect.Effect<A, E>): Effect.Effect<A> =>
        effect.pipe(
          Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause as Cause.Cause<never>) : Effect.succeed(fallback))),
        );
    const sync = makeGitSync(
      {
        projects: Projects.list().pipe(
          withDb,
          Effect.map((rows) => rows.map((p) => ({ id: p.id, path: p.path }))),
          orElse<ReadonlyArray<{ id: string; path: string }>>([]),
        ),
        rootOf: (projectId) =>
          Projects.get(projectId).pipe(
            withDb,
            Effect.map((row) => (Option.isSome(row) ? row.value.path : null)),
            orElse<string | null>(null),
          ),
        // Unreadable: no fast-forward this time (fail closed).
        syncEnabled: (projectId) =>
          Settings.get(projectKey(GIT_SYNC_KEY_PREFIX, projectId)).pipe(withDb, Effect.map(parseSyncSetting), orElse(false)),
        withGit: board.withGit,
        // C2 §4: a failed write is a defect: the move does not happen, the sync reads as failed.
        moves: {
          record: (move) => GitRefMoves.record(move).pipe(withDb),
          discard: (id) => GitRefMoves.discard(id).pipe(withDb),
          last: (projectId) => GitRefMoves.last(projectId).pipe(withDb),
        },
        testAllowFileProtocol: test.testAllowFileProtocol === true,
        ...(test.intervalMs === undefined ? {} : { intervalMs: test.intervalMs }),
        ...(test.minGapMs === undefined ? {} : { minGapMs: test.minGapMs }),
      },
      scope,
    );
    board.setBeforeDispatchStart(sync.beforeDispatchStart);
    yield* sync.run.pipe(Effect.forkIn(scope));
    return sync;
  });
