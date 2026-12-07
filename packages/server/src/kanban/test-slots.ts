/*
 * Test slots (owner rule 2026-12-07): at most `limit` test runs past waiting at once, across every
 * project (`board.maxTestRuns`, default 3). A slot is held from a test run's claim until its suite's
 * process tree is dead (or it goes back to waiting). It is not an agent slot: a suite takes none,
 * and only a test-writing turn needs one as well (`testClaimable`).
 *
 * One thing the board does serialize: a project whose settings start its app at one App URL tests
 * one card there at a time (`ExclusiveKeys`, key `app:<url>`); only its own runs wait. Otherwise
 * what the runs share is nothing the board must serialize: each runs in its card's own worktree
 * (its own output dir, `e2e/artifacts`, `e2e/test-results`), and the suite gives every test its own
 * temp HOME, data dir, Electron user-data dir, ports and Bonjour type. Whatever can truly run only
 * once (a simulator or emulator) is the suite's own named exclusive lock
 * (`e2e/helpers/exclusive-lock.mjs`, taken by `e2e/run.mjs`'s device lane): only those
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
 * Named exclusive keys among test runs (review finding 1): what one run serves at a fixed place
 * cannot be shared. A project whose test settings start the app (`App start command` + `App URL`)
 * serves every card's app at that one URL, so two test runs of it would meet there (the second
 * sees the first's server and ends "Something else is already serving the App URL", or tests the
 * other card's code). Such a run takes the key `app:<url>`; only runs wanting the same key wait.
 */
export class ExclusiveKeys<T> {
  private readonly holders = new Map<string, T>();

  /** True when `run` holds `key` now (already, or it was free). */
  take(key: string, run: T): boolean {
    const holder = this.holders.get(key);
    if (holder !== undefined && holder !== run) return false;
    this.holders.set(key, run);
    return true;
  }

  /** Whether another run than `run` holds `key`. */
  heldByOther(key: string, run: T): boolean {
    const holder = this.holders.get(key);
    return holder !== undefined && holder !== run;
  }

  /** Gives back every key `run` holds. */
  release(run: T): void {
    for (const [key, holder] of this.holders) if (holder === run) this.holders.delete(key);
  }
}

/** The exclusive key of a test run's app, or null when the project's settings start none. */
export const appKeyOf = (app: { readonly url: string } | null): string | null => (app === null ? null : `app:${app.url}`);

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
  /** Its exclusive key (its app's URL), when known, is held by another run. */
  readonly keyHeld?: boolean;
}): boolean => p.testSlotFree && p.keyHeld !== true && (p.agentSlotFree || !p.wantsTurn);

/**
 * Why a waiting test run is not started (the engine's `waitingForOf`, shown on its card), in this
 * order: every test slot is taken ("Waiting for a test slot (N running)"); another test run of the
 * project serves its App URL; its account is rate limited; its test-writing turn waits for an agent
 * slot. Null: nothing holds it (it starts with the next promotion, or waits for its thread).
 */
export const testWaitingFor = (p: {
  readonly testSlotFree: boolean;
  readonly keyHeld: boolean;
  readonly accountLimited: boolean;
  readonly wantsTurn: boolean;
  readonly agentSlotFree: boolean;
}): "test-run" | "app-url" | "rate-limit" | "agent-slot" | null => {
  if (!p.testSlotFree) return "test-run";
  if (p.keyHeld) return "app-url";
  if (p.accountLimited) return "rate-limit";
  return p.wantsTurn && !p.agentSlotFree ? "agent-slot" : null;
};

/**
 * A claimed test run whose set-up says it needs its test-writing turn: it takes an agent slot now
 * when one is free; else it goes back to waiting (its test slot given back, `wantsTurn` kept), and
 * `testClaimable` claims it again only once an agent slot is free too (never a claim → set-up →
 * requeue loop while the agent slots stay full).
 */
export const turnTakesSlotNow = (p: { readonly agentSlotFree: boolean }): boolean => p.agentSlotFree;

/** The workers one suite uses alone (Aftermath's functional lane; scripts/board-e2e/workers.mjs). */
export const LONE_RUN_WORKERS = 4;

/** The workers a suite takes among `parallel` running suites (itself included): 4 / n, at least 1. */
export const suiteWorkersFor = (parallel: number): number =>
  parallel > 1 ? Math.max(1, Math.floor(LONE_RUN_WORKERS / parallel)) : LONE_RUN_WORKERS;

/**
 * A suite's timeout when it shares the machine (review 5, finding 1): the owner's timeout is sized
 * for a lone run, so a suite that starts with fewer workers (and keeps them) gets it scaled by the
 * same factor (1 of 4 workers: 4× the time). A lone run keeps the owner's timeout.
 */
export const suiteTimeoutFor = (baseMs: number, parallel: number): number =>
  Math.round((baseMs * LONE_RUN_WORKERS) / suiteWorkersFor(parallel));

/**
 * The timeout a suite actually gets (follow-ups B, finding 1): only a suite told its share
 * (`E2E_PARALLEL_RUNS`, unsandboxed suites only) takes fewer workers, so only it gets the scaled
 * timeout. A sandboxed suite keeps every worker and the owner's timeout: a hung one holds its test
 * slot no longer than when it runs alone.
 */
export const suiteTimeoutOf = (baseMs: number, parallel: number, sharesWorkers: boolean): number =>
  sharesWorkers ? suiteTimeoutFor(baseMs, parallel) : baseMs;

/**
 * Whether a queued run gives the promotion something it may claim (its no-DB-read early exit): any
 * queued run while an agent slot is free; with every agent slot taken, only a test run not yet
 * known to need its test-writing turn (follow-ups B: one that `wantsTurn` waits for an agent slot,
 * as `testClaimable` says, so it must not cost every promotion a DB read).
 */
export const promotable = (
  run: { readonly phase: string; readonly kind: string; readonly wantsTurn?: boolean },
  agentFull: boolean,
): boolean => run.phase === "queued" && (!agentFull || (run.kind === "test" && run.wantsTurn !== true));

/**
 * A queued test run's app key once the project's App settings changed (follow-ups B): the key it
 * waits on is the one its next set-up would take, not the one of its earlier claim. Never claimed
 * (`undefined`): it stays unknown until its set-up reads the settings.
 */
export const refreshedAppKey = (
  current: string | null | undefined,
  app: { readonly url: string } | null,
): string | null | undefined => (current === undefined ? undefined : appKeyOf(app));
