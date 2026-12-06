import { Cause, Effect, Semaphore } from "effect";

/*
 * One dispatcher pass, in three steps (C1 dispatcher, C2 §3 pre-start sync):
 *
 * 1. `pick`, under the dispatch lock: read the board and decide which cards start.
 * 2. `beforeStart` for each picked project, with NO lock held: the git sync's fetch and
 *    fast-forward (up to `DISPATCH_WAIT_MS` per project). Held under the lock, one slow remote
 *    would stall every other dispatch behind it, project after project.
 * 3. `start`, under the dispatch lock again. The board may have changed meanwhile (another pass
 *    started a card, a slot filled, the owner moved a card), so each start re-checks its pick under
 *    the project lock (`dispatchStart` → `startStillAllowed`): a pick seen twice starts once.
 *
 * A `beforeStart` failure is logged and never stops the start.
 */
export const runDispatchPass = <P, E>(opts: {
  readonly lock: Semaphore.Semaphore;
  /** Under the lock: the picks (empty: nothing to start, steps 2 and 3 skipped). */
  readonly pick: Effect.Effect<ReadonlyArray<P>, E>;
  readonly projectOf: (pick: P) => string;
  /** Outside every lock, once per picked project. */
  readonly beforeStart: (projectId: string) => Effect.Effect<void>;
  /** Under the lock: start the picks (each re-checked). */
  readonly start: (picks: ReadonlyArray<P>) => Effect.Effect<void, E>;
  readonly onHookFailure: Effect.Effect<void>;
}): Effect.Effect<void, E> =>
  Effect.gen(function* () {
    const picks = yield* Semaphore.withPermit(opts.lock, opts.pick);
    if (picks.length === 0) return;
    for (const projectId of new Set(picks.map(opts.projectOf))) {
      yield* opts.beforeStart(projectId).pipe(
        Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : opts.onHookFailure)),
      );
    }
    yield* Semaphore.withPermit(opts.lock, opts.start(picks));
  });
