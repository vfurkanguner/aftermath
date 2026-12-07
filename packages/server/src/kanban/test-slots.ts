/*
 * Test slots (owner rule 2026-12-07): at most `limit` test runs past waiting at once, across every
 * project (`board.maxTestRuns`, default 3). A slot is held from a test run's claim until its suite's
 * process tree is dead (or it goes back to waiting). It is not an agent slot: a suite takes none,
 * and only a test-writing turn needs one as well (`testClaimable`).
 *
 * What the runs share is nothing the board must serialize: each runs in its card's own worktree
 * (its own output dir, `e2e/artifacts`, `e2e/test-results`), and the suite gives every test its own
 * temp HOME, data dir, Electron user-data dir, ports and Bonjour type. Whatever can truly run only
 * once (a simulator or emulator) is the suite's own named exclusive lock
 * (`scripts/board-e2e/exclusive-lock.mjs`, taken by `e2e/run.mjs`'s device lane): only those
 * specs wait, never a whole run.
 */

export class TestSlots<T> {
  private readonly held = new Set<T>();
  constructor(private max: number) {}

  /** Runs holding a slot now. */
  get size(): number {
    return this.held.size;
  }

  get limit(): number {
    return this.max;
  }

  /** A lower limit never stops a holder: it only keeps the next claim waiting. */
  setLimit(n: number): void {
    this.max = n;
  }

  free(): boolean {
    return this.held.size < this.max;
  }

  has(run: T): boolean {
    return this.held.has(run);
  }

  /** Takes a slot for `run`: true when it holds one now (already held, or one was free). */
  take(run: T): boolean {
    if (this.held.has(run)) return true;
    if (!this.free()) return false;
    this.held.add(run);
    return true;
  }

  release(run: T): void {
    this.held.delete(run);
  }
}

/**
 * Whether a waiting test run may be claimed now: a test slot is free, and, when it is already
 * known to need its test-writing turn, an agent slot too. A run not yet known to need one is
 * claimed without (its set-up and the turn decision take no agent slot; a suite-only run never
 * takes one).
 */
export const testClaimable = (p: {
  readonly testSlotFree: boolean;
  readonly agentSlotFree: boolean;
  readonly wantsTurn: boolean;
}): boolean => p.testSlotFree && (p.agentSlotFree || !p.wantsTurn);
