import type { Board } from "@aftermath/contracts";
import { Cause, Duration, Effect, PubSub, type Scope, Stream } from "effect";
import type { BoardNotice } from "./board-notices.js";

/*
 * "Needs you" (2026-12-07): feeds the notifier from the boards. It hears the board engine's change
 * signals (a project id, or every project), and at most once per `throttleMs` re-reads the boards
 * that changed (only projects that have cards), hands each to the tracker and sends what it says.
 * Started once, with the server; a failed board read skips that project until its next change; a
 * failed read of the projects keeps every change for the next pass.
 */

/** What the watcher feeds the boards to (`BoardNoticeTracker`, AFT-602 `CreatorNoticeTracker`). */
export interface NoticeTracker<N> {
  readonly observe: (board: Board) => ReadonlyArray<N>;
  readonly forgetExcept: (keep: ReadonlySet<string>) => void;
}

export interface BoardNoticesDeps<N = BoardNotice> {
  /** A subscription to board signals, taken before the first read. */
  readonly signals: Effect.Effect<Stream.Stream<string>, never, Scope.Scope>;
  /** The marker a signal for every project carries. */
  readonly all: string;
  /** The projects that have at least one card. */
  readonly projectsWithCards: Effect.Effect<ReadonlyArray<string>, unknown>;
  readonly snapshot: (projectId: string) => Effect.Effect<Board, unknown>;
  readonly notify: (notice: N) => Effect.Effect<void>;
  readonly tracker: NoticeTracker<N>;
  readonly throttleMs: number;
  readonly log: (line: string) => Effect.Effect<void>;
}

/** The board notices' re-read pace: a burst of moves is read once. */
export const BOARD_NOTICES_THROTTLE_MS = 1_000;

export const watchBoardNotices = <N = BoardNotice>(deps: BoardNoticesDeps<N>): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    let all = true;
    const dirty = new Set<string>();
    const wake = yield* PubSub.sliding<void>(1);
    yield* Effect.addFinalizer(() => PubSub.shutdown(wake));
    const woken = yield* PubSub.subscribe(wake);
    const signals = yield* deps.signals;
    yield* Effect.forkScoped(
      signals.pipe(
        Stream.runForEach((projectId) =>
          Effect.sync(() => {
            if (projectId === deps.all) all = true;
            else dirty.add(projectId);
          }).pipe(Effect.andThen(PubSub.publish(wake, undefined))),
        ),
      ),
    );

    const quiet = <A>(tag: string, effect: Effect.Effect<A, unknown>, fallback: A): Effect.Effect<A> =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause as Cause.Cause<never>) : deps.log(`board notices: ${tag} failed`).pipe(Effect.as(fallback)),
        ),
      ) as Effect.Effect<A>;

    const pass = Effect.gen(function* () {
      const read = yield* quiet("projects", deps.projectsWithCards, null as ReadonlyArray<string> | null);
      // Follow-ups A: a failed read keeps what changed for the next pass (the next signal), never
      // drops it: a card that went stuck meanwhile is still told.
      if (read === null) return;
      const withCards = new Set(read);
      const projects = all ? [...withCards] : [...dirty].filter((p) => withCards.has(p));
      all = false;
      dirty.clear();
      // A project with no cards left (deleted, or emptied) is forgotten: nothing held for it, and
      // its next board is taken silently again.
      deps.tracker.forgetExcept(withCards);
      for (const projectId of projects) {
        const board = yield* quiet("snapshot", Effect.map(deps.snapshot(projectId), (b): Board | null => b), null);
        if (board === null) continue;
        for (const notice of deps.tracker.observe(board)) yield* deps.notify(notice);
      }
    });

    // The first pass takes every board as it is (silently, the tracker's first look).
    yield* pass;
    yield* Effect.forkScoped(
      Effect.forever(
        PubSub.take(woken).pipe(
          Effect.andThen(Effect.sleep(Duration.millis(deps.throttleMs))),
          Effect.andThen(PubSub.takeUpTo(woken, 1)),
          Effect.andThen(pass),
        ),
      ),
    );
  });
