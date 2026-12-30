import { Cause, type Context, Effect, Option, type Scope } from "effect";
import type { SqlClient } from "effect/sql";
import * as Cards from "../db/cards.js";
import * as GitRefMoves from "../db/git-ref-moves.js";
import type { GitRefMoveRow } from "../db/git-ref-moves.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import * as Worktrees from "../db/worktrees.js";
import { projectKey } from "../kanban/e2e-config.js";
import type { KanbanEngineShape } from "../kanban/engine.js";
import { type CardBase, readBoardGit } from "./board-git.js";
import { GIT_SYNC_KEY_PREFIX, type GitSync, makeGitSync, parseSyncSetting, syncBeforeMerge } from "./sync.js";

/*
 * C2 §3: the git sync at server boot. Projects and the `git.sync.<projectId>` setting from the
 * database, the fast-forward under the board engine's `withGit` lock, the dispatcher's pre-start
 * hook set, and the 5-minute loop forked into the server scope. The caller feeds app focus in
 * (`GitSync.onFocus`) from the shell port's window state. C2 §5: after every sync the board's git
 * line is re-read (`board.refreshGit` → `refreshLine`), and "Fetch now" reaches `fetchNow`.
 */
export const startGitSync = (
  db: Context.Context<SqlClient.SqlClient>,
  board: KanbanEngineShape,
  scope: Scope.Scope,
  /** E2E only (`ServerConfig.testGit*`): a `file://` remote, a shorter loop and gap. */
  test: { readonly testAllowFileProtocol?: boolean; readonly intervalMs?: number | undefined; readonly minGapMs?: number | undefined } = {},
  /** C3: after each project's sync in a cycle (the merge queue's retry of its waiting cards). */
  afterSync?: (projectId: string) => Effect.Effect<void>,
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
    const syncEnabled = (projectId: string) =>
      Settings.get(projectKey(GIT_SYNC_KEY_PREFIX, projectId)).pipe(withDb, Effect.map(parseSyncSetting), orElse(false));
    const rootOf = (projectId: string) =>
      Projects.get(projectId).pipe(
        withDb,
        Effect.map((row) => (Option.isSome(row) ? row.value.path : null)),
        orElse<string | null>(null),
      );
    /** Live card worktrees outside Done: whose bases the cards show. */
    const basesOf = (projectId: string) =>
      Effect.gen(function* () {
        const cards = yield* Cards.listByProject(projectId).pipe(withDb);
        const open = new Set(cards.filter((c) => c.column !== "done").map((c) => c.id));
        const worktrees = yield* Worktrees.listByProject(projectId).pipe(withDb);
        return worktrees.flatMap((w): CardBase[] =>
          w.cardId !== null && open.has(w.cardId) && w.state === "active" ? [{ cardId: w.cardId, baseSha: w.baseSha }] : [],
        );
      }).pipe(orElse<ReadonlyArray<CardBase>>([]));
    // `sync` is made below; the line only reads its pause flag.
    let fetchPaused: (projectId: string) => boolean = () => false;
    const refreshLine = (projectId: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const root = yield* rootOf(projectId);
        if (root === null) return;
        const state = yield* readBoardGit(root, {
          last: yield* GitRefMoves.last(projectId).pipe(withDb, orElse<GitRefMoveRow | null>(null)),
          syncEnabled: yield* syncEnabled(projectId),
          fetchPaused: fetchPaused(projectId),
          bases: yield* basesOf(projectId),
          lastOnRef: (ref) => GitRefMoves.lastOnRef(projectId, ref).pipe(withDb, orElse<GitRefMoveRow | null>(null)),
          cardLive: (cardId) => board.liveRunOf(cardId) !== undefined,
        });
        yield* board.setGit(projectId, state);
      });
    const sync = makeGitSync(
      {
        projects: Projects.list({ includeRepos: true }).pipe(
          withDb,
          Effect.map((rows) => rows.map((p) => ({ id: p.id, path: p.path }))),
          orElse<ReadonlyArray<{ id: string; path: string }>>([]),
        ),
        rootOf,
        // Unreadable: no fast-forward this time (fail closed).
        syncEnabled,
        withGit: board.withGit,
        // C2 §4: a failed write is a defect: the move does not happen, the sync reads as failed.
        moves: {
          record: (move) => GitRefMoves.record(move).pipe(withDb),
          discard: (id) => GitRefMoves.discard(id).pipe(withDb),
          last: (projectId) => GitRefMoves.last(projectId).pipe(withDb),
          lastOnRef: (projectId, ref) => GitRefMoves.lastOnRef(projectId, ref).pipe(withDb),
        },
        onChange: board.refreshGit,
        ...(afterSync === undefined ? {} : { afterSync }),
        testAllowFileProtocol: test.testAllowFileProtocol === true,
        ...(test.intervalMs === undefined ? {} : { intervalMs: test.intervalMs }),
        ...(test.minGapMs === undefined ? {} : { minGapMs: test.minGapMs }),
      },
      scope,
    );
    fetchPaused = sync.fetchPaused;
    board.setBeforeDispatchStart(sync.beforeDispatchStart);
    // AFT-581: a card read against its base (a Review or Test start, "Mark merged and close") reads
    // the base fetched and fast-forwarded, as a merge attempt does.
    board.setSyncBase((projectId) => syncBeforeMerge(sync.syncProject, projectId));
    board.setGitHooks({ refresh: refreshLine, fetchNow: (projectId) => sync.fetchNow(projectId).pipe(Effect.asVoid) });
    yield* sync.run.pipe(Effect.forkIn(scope));
    return sync;
  });
