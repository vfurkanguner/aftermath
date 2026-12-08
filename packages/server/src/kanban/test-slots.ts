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

// ---------------------------------------------------------------- whole-suite slot (owner 2026-12-08)

/*
 * A whole-suite run (the change touches the e2e harness or the app's boot path) takes ~25 min on a
 * quiet Mac; two or three at once saturated it (an 84 min run, a suite timeout, timing-sensitive
 * specs failing on load). So beside its test slot a whole-suite run takes the one exclusive
 * whole-suite slot: at most one at a time, across every project. Affected-test runs keep sharing
 * the test slots, so up to `maxTestRuns - 1` of them run beside it.
 *
 * The board learns that a run is whole-suite from the suite itself (`test-run.ts`, the plan
 * handshake: the adapter writes its selection's plan and waits for the board's go). A whole-suite
 * run that finds the slot taken gives its test slot back while it waits (affected runs use it),
 * and is first in line once the slot frees (`grantWaitingWholeSuite`, before any queued claim).
 * Its time limit starts at the go: queue time never counts against it.
 */

/** The exclusive whole-suite slot and its waiting runs, first come first served. */
export class WholeSuiteSlot<T> {
  private holder: T | null = null;
  private readonly queue: T[] = [];

  /** Whole-suite runs running now (0 or 1). */
  get running(): number {
    return this.holder === null ? 0 : 1;
  }

  holds(run: T): boolean {
    return this.holder === run;
  }

  waiting(run: T): boolean {
    return this.queue.includes(run);
  }

  /**
   * `run` asks for the slot: true when it holds it now (free and nobody waiting before it); false
   * when it waits in line (`next` / `grant`).
   */
  request(run: T): boolean {
    if (this.holder === run) return true;
    if (this.holder === null && this.queue.length === 0) {
      this.holder = run;
      return true;
    }
    if (!this.queue.includes(run)) this.queue.push(run);
    return false;
  }

  /** The waiting run that may take the slot now (the earliest), or null (held, or none waits). */
  next(): T | null {
    return this.holder === null ? (this.queue[0] ?? null) : null;
  }

  /** Hands the free slot to a waiting run (`next`). */
  grant(run: T): void {
    const at = this.queue.indexOf(run);
    if (at !== -1) this.queue.splice(at, 1);
    this.holder = run;
  }

  /** Gives the slot back, or leaves the line. */
  release(run: T): void {
    if (this.holder === run) this.holder = null;
    const at = this.queue.indexOf(run);
    if (at !== -1) this.queue.splice(at, 1);
  }
}

/**
 * Gives the free whole-suite slot to the earliest waiting run when a test slot is free for it too
 * (it gave its own back while waiting): the run granted, or null. Called before any queued test run
 * is claimed, so a waiting whole-suite run is never starved by affected runs taking every test slot.
 */
export const grantWaitingWholeSuite = <T>(tests: TestSlots<T>, whole: WholeSuiteSlot<T>): T | null => {
  const next = whole.next();
  if (next === null || !tests.take(next)) return null;
  whole.grant(next);
  return next;
};

/** Logical CPUs one Playwright worker of an Electron suite keeps busy (the app, its renderer, its server). */
export const CPUS_PER_WORKER = 2;

/** The workers every running suite may share on this machine (`os.availableParallelism()`). */
export const workerBudget = (cpus: number): number => Math.max(1, Math.floor(cpus / CPUS_PER_WORKER));

/**
 * The workers a starting suite takes (owner 2026-12-08: "fewer workers under load", from the
 * machine's own parallelism): what the budget has left after the suites already running
 * (`othersWorkers`), at least 1, at most a lone run's (`LONE_RUN_WORKERS`, or the budget when
 * smaller). While another run holds the whole-suite slot, an affected run takes at most half of a
 * lone run's; a whole-suite run never drops below that half (it runs the most tests).
 */
export const suiteWorkers = (p: {
  readonly cpus: number;
  /** The workers of the suites already running (not this one). */
  readonly othersWorkers: number;
  /** Another run holds the whole-suite slot now. */
  readonly wholeSuiteLive: boolean;
  /** This run is a whole-suite run. */
  readonly whole: boolean;
}): number => {
  const budget = workerBudget(p.cpus);
  const lone = Math.min(LONE_RUN_WORKERS, budget);
  const half = Math.max(1, Math.floor(lone / 2));
  const cap = !p.whole && p.wholeSuiteLive ? half : lone;
  const floor = p.whole ? half : 1;
  return Math.max(floor, Math.min(cap, budget - Math.max(0, p.othersWorkers)));
};

/** Of the owner's timeout (sized for a lone whole-suite run), the part spent before the tests: install and build. */
export const SETUP_SHARE = 0.25;
/** The most a suite may ask the board to reserve for its main check (`SuitePlan.reserveMs`). */
export const RESERVE_MAX_MS = 60 * 60_000;

/**
 * A planned suite's time limit, from its go on (owner 2026-12-08): the owner's timeout is sized
 * for a lone whole-suite run, so its test part scales with the selection's share of the suite and
 * with the workers it got (1 of 4: 4× as long); never below the owner's timeout. The main check's
 * budget (`reserveMs`, a whole-suite run's re-run of its failures at main's head) is added up front,
 * so a slow suite never leaves it "only 3 min of the run's time left".
 */
export const suiteBudgetMs = (p: {
  readonly baseMs: number;
  readonly workers: number;
  readonly tests: number | null;
  readonly suiteTests: number | null;
  readonly reserveMs: number;
}): number => {
  const share =
    p.tests !== null && p.suiteTests !== null && p.suiteTests > 0 ? Math.min(1, Math.max(0, p.tests / p.suiteTests)) : 1;
  const factor = LONE_RUN_WORKERS / Math.max(1, p.workers);
  const scaled = p.baseMs * (SETUP_SHARE + (1 - SETUP_SHARE) * share * factor);
  const reserve = Math.min(RESERVE_MAX_MS, Math.max(0, p.reserveMs));
  return Math.round(Math.max(p.baseMs, scaled) + reserve);
};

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
