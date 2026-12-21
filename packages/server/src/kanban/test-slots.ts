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

import { type MachinePressure, pressureHolds } from "./machine-load.js";

export class TestSlots<T> {
  private readonly held = new Set<T>();
  /**
   * AFT-632: `pressure` is the machine's own reading (`machine-load.ts`): while it says why the
   * machine cannot carry one more suite, no slot past the first is granted, below the limit too.
   */
  constructor(
    private max: number,
    private readonly pressure: () => MachinePressure | null = () => null,
    private readonly onActiveChange?: (active: boolean) => void,
  ) {}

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
    return this.held.size < this.max && this.heldByMachine() === null;
  }

  /**
   * AFT-632: what holds the next claim although the limit has room (memory pressure, swapping, an
   * overloaded machine), or null. Never while no run holds a slot: the first suite always goes.
   */
  heldByMachine(): MachinePressure | null {
    return this.held.size < this.max ? pressureHolds(this.held.size, this.pressure()) : null;
  }

  has(run: T): boolean {
    return this.held.has(run);
  }

  /** Takes a slot for `run`: true when it holds one now (already held, or one was free). */
  take(run: T): boolean {
    if (this.held.has(run)) return true;
    if (!this.free()) return false;
    const wasEmpty = this.held.size === 0;
    this.held.add(run);
    if (wasEmpty) this.onActiveChange?.(true);
    return true;
  }

  release(run: T): void {
    if (this.held.delete(run) && this.held.size === 0) this.onActiveChange?.(false);
  }

  /** Every run holding a slot now (harness 2026-12-16: said to a waiting `board_run_e2e`, swept for leaks). */
  holders(): T[] {
    return [...this.held];
  }
}

// ---------------------------------------------------------------- leaked slots (harness 2026-12-16)

/*
 * The night of 2026-12-16 a card's `board_run_e2e` waited four whole turns for a test slot while
 * the machine was idle and no suite process ran: the slot accounting said every slot was held, by
 * runs that no longer existed. A slot is held by a live run only: a card's Test run still in the
 * engine (or its suite's tree still dying), a suite outside the Test stage (main's batch, a probe,
 * a pre-review run) still in `mainSuites`. A holder that is none of those for longer than the grace
 * (a run between two of those states for a moment is not a leak) has leaked its slot: it is
 * released, and the next waiting run goes.
 */

/** How long a slot's holder may look gone before its slot is released as leaked. */
export const SLOT_LEAK_GRACE_MS = 60_000;

/**
 * The holders whose run is gone (`alive` false) since at least `graceMs`. `deadSince` remembers when
 * each was first seen gone (a holder seen alive again is forgotten); the leaked ones leave it.
 */
export const leakedSlotHolders = <T>(p: {
  readonly held: Iterable<T>;
  readonly alive: (holder: T) => boolean;
  readonly deadSince: Map<T, number>;
  readonly nowMs: number;
  readonly graceMs?: number;
}): T[] => {
  const grace = p.graceMs ?? SLOT_LEAK_GRACE_MS;
  const held = new Set(p.held);
  // A holder no longer holding anything is forgotten.
  for (const h of [...p.deadSince.keys()]) if (!held.has(h)) p.deadSince.delete(h);
  const leaked: T[] = [];
  for (const h of held) {
    if (p.alive(h)) {
      p.deadSince.delete(h);
      continue;
    }
    const since = p.deadSince.get(h);
    if (since === undefined) p.deadSince.set(h, p.nowMs);
    else if (p.nowMs - since >= grace) {
      p.deadSince.delete(h);
      leaked.push(h);
    }
  }
  return leaked;
};

/** What holds a test slot, as a waiting `board_run_e2e` reads it. */
export interface SlotHolderView {
  readonly kind: "test" | "main" | "probe" | "precheck" | "runner" | "unknown";
  readonly id: string;
  /** Its card (a Test run's, a pre-review run's). */
  readonly card?: string | undefined;
  /** When it took its slot (epoch ms). */
  readonly sinceMs?: number | undefined;
}

/**
 * A slot holder's view from its own fields (no lookup: it reads the same at its release, once its
 * run has left the engine's maps). A card's Test run is a `LiveRun` (kind `test`); a suite outside
 * the Test stage is a `MainSuiteHolder` (kind `main`, or `precheck` for a pre-review run; a
 * bisection probe is a `main` whose id has `-bisect-`).
 */
export const holderViewOf = (h: {
  readonly id: string;
  readonly kind?: string;
  readonly cardId?: string;
  readonly claimedAtMs?: number;
  readonly slotSinceMs?: number;
}): SlotHolderView => {
  const sinceMs = h.slotSinceMs ?? h.claimedAtMs;
  const kind: SlotHolderView["kind"] =
    h.kind === "precheck"
      ? "precheck"
      : h.kind === "runner"
        ? "runner"
        : h.kind === "main"
        ? h.id.includes("-bisect-")
          ? "probe"
          : "main"
        : h.kind === "test"
          ? "test"
          : "unknown";
  return { kind, id: h.id, card: h.cardId, sinceMs };
};

/**
 * Owner 2026-12-16 (AFT-524: the night's holder could not be named after the fact): every test
 * slot event is one server log line with its run and card ids, so the next stuck slot can be named
 * from the log. `held`/`limit`: the slots held after the event.
 */
export type SlotEvent = "grant" | "release" | "wait" | "leak";
export const slotLogLine = (p: {
  readonly event: SlotEvent;
  readonly holder: SlotHolderView;
  readonly held: number;
  readonly limit: number;
  /** Why it waits (`wait` only). */
  readonly why?: string;
}): string => {
  const who = `${p.holder.kind} run ${p.holder.id}${p.holder.card === undefined ? "" : ` (card ${p.holder.card})`}`;
  const slots = `${p.held}/${p.limit} held`;
  switch (p.event) {
    case "grant":
      return `test slot: granted to ${who}; ${slots}`;
    case "release":
      return `test slot: released by ${who}; ${slots}`;
    case "wait":
      return `test slot: ${who} waits${p.why === undefined ? "" : `: ${p.why}`}; ${slots}`;
    case "leak":
      return `test slot: leaked by ${who} (its run is gone), released; ${slots}`;
  }
};

/** The test slots now, as `board_slots` answers (owner 2026-12-16). */
export interface SlotState {
  /** The test runs allowed at once: the owner's "Test runs at once", else `machineDefault`. */
  readonly limit: number;
  /** AFT-632: this machine's own default from its memory (one per 8 GB), used while the owner set none. */
  readonly machineDefault: number;
  /** AFT-632: the machine's pressure now (memory pressure, swapping, a full swap, load), or null. */
  readonly machineLoad: string | null;
  /** AFT-632: why a free slot is not granted now ("memory pressure (…)"): the next suite waits; null: it would go. */
  readonly heldByMachine: string | null;
  readonly holders: ReadonlyArray<SlotHolderView & { readonly label: string }>;
  /** Suites outside the Test stage waiting for a test slot, in line order. */
  readonly waiting: ReadonlyArray<SlotHolderView & { readonly label: string }>;
  /** Card Test runs queued for a slot. */
  readonly testRunsQueued: number;
  readonly wholeSuite: { readonly holder: string | null; readonly queued: number };
  /** The board holds every new start (an app update installing). */
  readonly dispatchHeld: boolean;
}

/** One holder in words: "main's whole-suite run nightly-12 (for 41 min)". */
export const slotHolderLabel = (h: SlotHolderView, nowMs: number): string => {
  const what =
    h.kind === "test"
      ? `card ${h.card ?? h.id}'s Test run`
      : h.kind === "precheck"
        ? `card ${h.card ?? h.id}'s board_run_e2e run`
        : h.kind === "main"
          ? `main's whole-suite run ${h.id}`
          : h.kind === "probe"
            ? `main's bisection probe ${h.id}`
            : h.kind === "runner"
              ? `another machine's Test job ${h.id}`
              : `run ${h.id}`;
  if (h.sinceMs === undefined) return what;
  const min = Math.max(0, Math.floor((nowMs - h.sinceMs) / 60_000));
  return `${what} (for ${min} min)`;
};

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

  /** The run holding `key`, or undefined. */
  holderOf(key: string): T | undefined {
    return this.holders.get(key);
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
  /** Harness 2026-12-15: its project's main is red and it is not the red card's run. */
  readonly mainRedHeld?: boolean;
}): boolean => p.testSlotFree && p.keyHeld !== true && p.mainRedHeld !== true && (p.agentSlotFree || !p.wantsTurn);

/**
 * Why a waiting test run is not started (the engine's `waitingForOf`, shown on its card), in this
 * order: every test slot is taken ("Waiting for a test slot (N running)"), or the machine holds the
 * next one although the limit has room (AFT-632: "Waiting: memory pressure"); another test run of the
 * project serves its App URL; its account is rate limited; its test-writing turn waits for an agent
 * slot. Null: nothing holds it (it starts with the next promotion, or waits for its thread).
 */
export const testWaitingFor = (p: {
  readonly testSlotFree: boolean;
  readonly keyHeld: boolean;
  readonly accountLimited: boolean;
  readonly wantsTurn: boolean;
  readonly agentSlotFree: boolean;
  /** AFT-632: the slot limit has room but the machine holds the next suite (`TestSlots.heldByMachine`). */
  readonly machineHeld?: boolean;
}): "test-run" | "machine-load" | "app-url" | "rate-limit" | "agent-slot" | null => {
  if (!p.testSlotFree) return p.machineHeld === true ? "machine-load" : "test-run";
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

/**
 * Harness 2026-12-13 (test runs starved): the agent slots the dispatcher may give to new To do
 * cards. Queued agent runs (`queuedIdle`: reviews, fixes, resumes) come first, as before; so do
 * the test runs that need (or may yet need) their test-writing turn: queued ones known to want it
 * (`wantsTurn`) and claimed ones still deciding (`slotless`). Those are capped at the test slots
 * (`maxTestRuns`): no more test turns can ever run at once. A finished implementation's slot thus
 * goes to the card already past review, never to the next To do card first. Never negative.
 */
export const dispatchFreeSlots = (p: {
  readonly maxRunning: number;
  readonly used: number;
  readonly queuedAgentRuns: number;
  readonly waitingTestTurns: number;
  readonly testSlotLimit: number;
}): number =>
  Math.max(0, p.maxRunning - p.used - p.queuedAgentRuns - Math.min(p.waitingTestTurns, Math.max(0, p.testSlotLimit)));

/**
 * Whether a test run counts toward `dispatchFreeSlots`' `waitingTestTurns`: queued and known to
 * want its turn (not held by a retry's wait or its account's rate limit, which hold no slot), or
 * claimed without an agent slot and still deciding whether it needs one.
 */
export const waitsForTestTurn = (run: {
  readonly kind: string;
  readonly phase: string;
  readonly wantsTurn?: boolean;
  readonly slotless?: boolean;
  /** A retry's `not_before` not yet reached, or its account rate limited. */
  readonly held: boolean;
}): boolean =>
  run.kind === "test" &&
  ((run.phase === "queued" && run.wantsTurn === true && !run.held) || (run.phase === "starting" && run.slotless === true));

// ---------------------------------------------------------------- main is red (harness 2026-12-15)

/*
 * The night of 2026-12-14/15: a "main is red" card's tests-only fix waited ~84 min three times for
 * a test slot (its `board_run_e2e` timed out each time) while every slot ran other cards' Test
 * runs, which could not merge anyway: the merge queue held them for the red main. So, while a
 * project's main is red (it has an open "main is red" card, which is what holds its merges):
 * - the red card's e2e requests (its Test stage and its `board_run_e2e`) go first in the slot queue;
 * - no new Test run of another card of that project starts (running ones finish); once main is
 *   green they start in their usual order.
 */

/** Where a test run stands while its project's main is red: `first` (the red card's own), `held` (another card's), or null (main is green). */
export type MainRedStanding = "first" | "held" | null;

/** A run's standing from its project's open "main is red" cards (an empty or absent set: main is green). */
export const mainRedStanding = (redCards: ReadonlySet<string> | undefined, cardId: string): MainRedStanding =>
  redCards === undefined || redCards.size === 0 ? null : redCards.has(cardId) ? "first" : "held";

/** The test queue's order: the red card's runs first, then higher priority, then the oldest request. */
export const testQueueOrder = (
  a: { readonly standing: MainRedStanding; readonly priority: number; readonly requestedAt: string },
  b: { readonly standing: MainRedStanding; readonly priority: number; readonly requestedAt: string },
): number =>
  (a.standing === "first" ? 0 : 1) - (b.standing === "first" ? 0 : 1) ||
  a.priority - b.priority ||
  (a.requestedAt < b.requestedAt ? -1 : a.requestedAt > b.requestedAt ? 1 : 0);

/**
 * A suite waiting outside the Test stage (a `board_run_e2e` run, the nightly) joins the line for a
 * test slot: the red card's goes before every other waiting one (behind an earlier red one only),
 * the rest first come first served. Returns whether it went ahead of anyone.
 */
export const joinSlotLine = <T extends { readonly mainRed?: boolean }>(line: T[], holder: T): boolean => {
  if (holder.mainRed !== true) {
    line.push(holder);
    return false;
  }
  const at = line.findIndex((h) => h.mainRed !== true);
  if (at === -1) {
    line.push(holder);
    return false;
  }
  line.splice(at, 0, holder);
  return true;
};

/**
 * How long the engine's read of a project's open "main is red" cards counts as fresh for a promotion
 * (moves, landed merges and newly opened red cards read again at once).
 */
export const MAIN_RED_READ_MS = 30_000;

/**
 * Whether a waiting Test run could have taken the slot the red card's run took: not held for a red
 * main, not waiting for its retry time, not rate limited. Only those count as passed (the jump line).
 */
export const couldTakeSlot = (p: { readonly standing: MainRedStanding; readonly retryWaiting: boolean; readonly limited: boolean }): boolean =>
  p.standing === null && !p.retryWaiting && !p.limited;

/** The red card's activity line when its e2e run went ahead of others waiting for a slot (exact copy). */
export const MAIN_RED_JUMP_LINE = "Main is red: this card's e2e run went to the front of the test-slot queue";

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

  /** Whole-suite runs waiting for the slot now. */
  get queued(): number {
    return this.queue.length;
  }

  holds(run: T): boolean {
    return this.holder === run;
  }

  /** The run holding the slot now, or null. */
  current(): T | null {
    return this.holder;
  }

  waiting(run: T): boolean {
    return this.queue.includes(run);
  }

  /**
   * `run` asks for the slot: true when it holds it now (free and nobody waiting before it); false
   * when it waits in line (`next` / `grant`).
   */
  request(run: T, first = false): boolean {
    if (this.holder === run) return true;
    if (this.holder === null && this.queue.length === 0) {
      this.holder = run;
      return true;
    }
    if (!this.queue.includes(run)) {
      // Harness 2026-12-15: a red main's card's run goes before every waiting run but an earlier red one.
      const at = first ? this.queue.findIndex((r) => !this.firsts.has(r)) : -1;
      if (at === -1) this.queue.push(run);
      else this.queue.splice(at, 0, run);
      if (first) this.firsts.add(run);
    }
    return false;
  }

  /** The waiting runs that asked as the red main's card (`request`'s `first`). */
  private readonly firsts = new Set<T>();

  /** The waiting run that may take the slot now (the earliest), or null (held, or none waits). */
  next(): T | null {
    return this.holder === null ? (this.queue[0] ?? null) : null;
  }

  /** Hands the free slot to a waiting run (`next`). */
  grant(run: T): void {
    const at = this.queue.indexOf(run);
    if (at !== -1) this.queue.splice(at, 1);
    this.firsts.delete(run);
    this.holder = run;
  }

  /** Gives the slot back, or leaves the line. */
  release(run: T): void {
    if (this.holder === run) this.holder = null;
    const at = this.queue.indexOf(run);
    if (at !== -1) this.queue.splice(at, 1);
    this.firsts.delete(run);
  }
}

/**
 * The suites sharing the machine (follow-ups G): of `suites` (running suite phases), those not
 * waiting for the whole-suite slot. A waiting one has given its test slot back and runs no
 * Playwright worker yet, so it must not shrink a starting suite's share or stretch its timeout.
 */
export const suitesSharing = <T>(suites: Iterable<T>, waiting: (suite: T) => boolean): number => {
  let n = 0;
  for (const s of suites) if (!waiting(s)) n += 1;
  return n;
};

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
  /**
   * Another run holds the whole-suite slot now, or (for an affected run) one waits for it: workers
   * are fixed at the go, so an affected run going while a whole-suite run waits is capped too
   * (follow-ups G), else it keeps a lone run's workers beside the whole-suite run once that goes.
   */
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

/*
 * Board tests, 2026-12-08: a whole-suite run of 617 tests on 4 workers took ~42 min and timed out
 * at a 45 min limit (the owner's 30 + the main check's 15) with "only 3 min of the run's time left".
 * So the limit comes from measured history, not a constant: the p90 of the project's last
 * whole-suite runs (their `runMs` less their main check, at the same worker count) × 1.3, plus the
 * main check's reserve, between a floor and a ceiling. Affected runs scale it by their share of the
 * suite's tests. Until enough runs are measured, a whole-suite run gets the ceiling.
 */

/** A whole-suite run's limit is never below this (the main check's reserve included). */
export const WHOLE_SUITE_FLOOR_MS = 60 * 60_000;
/** No planned run's limit is above this (or above the owner's timeout, when that is longer). */
export const SUITE_CEILING_MS = 120 * 60_000;
/** The whole-suite runs history looks at, newest first. */
export const SUITE_HISTORY_RUNS = 10;
/** Fewer measured runs than this: no history (the owner's timeout, scaled, as before). */
export const SUITE_HISTORY_MIN_RUNS = 3;
/** The percentile of the measured runs, and the margin on top of it. */
export const SUITE_HISTORY_PERCENTILE = 0.9;
export const SUITE_HISTORY_MARGIN = 1.3;

/** One measured whole-suite run: its workers and its time from the go to the end of its tests (main check excluded). */
export interface SuiteRunSample {
  readonly workers: number;
  readonly ms: number;
  /** Stopped on its time budget: `ms` is a lower bound of what the suite needs. */
  readonly incomplete?: true;
}

/**
 * A sample's time on `workers`: only its test part scales with the workers; its set-up (install,
 * build: `SETUP_SHARE`, as `suiteBudgetMs` models it) does not.
 */
const scaledSampleMs = (s: SuiteRunSample, workers: number): number =>
  s.ms * SETUP_SHARE + (s.ms * (1 - SETUP_SHARE) * s.workers) / Math.max(1, workers);

/** The `p` percentile of `values` (nearest rank); null when empty. */
export const percentile = (values: ReadonlyArray<number>, p: number): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)));
  return sorted[rank - 1] ?? null;
};

/**
 * A whole-suite run's expected time on `workers` from history (newest first): the p90 of the last
 * `SUITE_HISTORY_RUNS` runs at the same worker count × `SUITE_HISTORY_MARGIN`. Too few at that
 * count: every run's time scaled to it (its test part only: 2 workers take twice as long for the
 * tests, the same for the set-up). Too few at all: null.
 * Runs stopped on their budget, newer than every run that finished, are lower bounds: the expected
 * time is at least the largest of them, so a p90 that would ignore one (the max of ten samples)
 * cannot keep the limit where runs no longer fit (review of 2026-12-10).
 */
export const historyWholeSuiteMs = (history: ReadonlyArray<SuiteRunSample>, workers: number): number | null => {
  const valid = history.filter((s) => Number.isFinite(s.ms) && s.ms > 0 && Number.isInteger(s.workers) && s.workers > 0);
  const same = valid.filter((s) => s.workers === workers).slice(0, SUITE_HISTORY_RUNS);
  const chosen =
    same.length >= SUITE_HISTORY_MIN_RUNS
      ? same
      : valid.slice(0, SUITE_HISTORY_RUNS).map((s) => ({ ...s, ms: scaledSampleMs(s, workers) }));
  if (chosen.length < SUITE_HISTORY_MIN_RUNS) return null;
  const p90 = percentile(
    chosen.map((s) => s.ms),
    SUITE_HISTORY_PERCENTILE,
  );
  if (p90 === null) return null;
  const firstDone = chosen.findIndex((s) => s.incomplete !== true);
  const newestStops = chosen.slice(0, firstDone === -1 ? chosen.length : firstDone);
  return Math.max(p90, ...newestStops.map((s) => s.ms)) * SUITE_HISTORY_MARGIN;
};

/**
 * A planned suite's time limit, from its go on (owner 2026-12-08; queue time never counts).
 * The whole suite's expected time on these workers comes from history (`historyWholeSuiteMs`);
 * with too little history, from the owner's timeout (sized for a lone whole-suite run) scaled by
 * the workers (1 of 4: the test part 4× as long). A run's test part then scales with its share of
 * the suite's tests. The main check's reserve (`reserveMs`, a whole-suite run's re-run of its
 * failures at main's head) is added up front, so the tests never eat it.
 * - whole suite: between `WHOLE_SUITE_FLOOR_MS` and `SUITE_CEILING_MS`;
 * - affected tests: never below the owner's timeout, never above `SUITE_CEILING_MS`.
 * The ceiling never cuts below the owner's own timeout.
 */
export const suiteBudgetMs = (p: {
  readonly baseMs: number;
  readonly workers: number;
  readonly wholeSuite: boolean;
  readonly tests: number | null;
  readonly suiteTests: number | null;
  readonly reserveMs: number;
  /** The project's measured whole-suite runs, newest first (`CardRuns.wholeSuiteReports`, mapped through `suiteRunSampleOf`). */
  readonly history: ReadonlyArray<SuiteRunSample>;
}): number => {
  const share =
    p.wholeSuite || p.tests === null || p.suiteTests === null || p.suiteTests <= 0
      ? 1
      : Math.min(1, Math.max(0, p.tests / p.suiteTests));
  const factor = LONE_RUN_WORKERS / Math.max(1, p.workers);
  const measured = historyWholeSuiteMs(p.history, p.workers);
  const ceiling = Math.max(SUITE_CEILING_MS, p.baseMs);
  // Nothing measured yet: a whole-suite run gets the ceiling, so it runs to its end and is measured
  // (a guess from the owner's timeout cut the first ones short, and a cut run measures little).
  if (measured === null && p.wholeSuite) return Math.round(ceiling);
  // The whole suite's time on these workers, as its set-up (install, build) and its tests: only the
  // tests scale with the selection (and, unmeasured, with the workers).
  const setupMs = (measured ?? p.baseMs) * SETUP_SHARE;
  const testsMs = measured === null ? p.baseMs * (1 - SETUP_SHARE) * factor : measured * (1 - SETUP_SHARE);
  const scaled = setupMs + testsMs * share;
  const reserve = Math.min(RESERVE_MAX_MS, Math.max(0, p.reserveMs));
  const floor = p.wholeSuite ? Math.max(WHOLE_SUITE_FLOOR_MS, p.baseMs) : p.baseMs;
  return Math.round(Math.min(ceiling, Math.max(floor, Math.max(p.baseMs, scaled) + reserve)));
};

/**
 * A granted suite's time limit and whether it got the ceiling for lack of history. The history is
 * read at the go (`readHistory`); a failed read, or a history the budget cannot use (it throws),
 * counts as no history, so a grant always settles (review of batch 4: a throw inside the go left
 * the run waiting forever with its slot held).
 */
export const grantBudget = async (
  readHistory: () => Promise<ReadonlyArray<SuiteRunSample>>,
  p: Omit<Parameters<typeof suiteBudgetMs>[0], "history">,
): Promise<{ readonly timeoutMs: number; readonly unmeasured: boolean }> => {
  const history = await readHistory().catch((): ReadonlyArray<SuiteRunSample> => []);
  try {
    return { timeoutMs: suiteBudgetMs({ ...p, history }), unmeasured: p.wholeSuite && historyWholeSuiteMs(history, p.workers) === null };
  } catch {
    return { timeoutMs: suiteBudgetMs({ ...p, history: [] }), unmeasured: p.wholeSuite };
  }
};

/**
 * A stored report as a history sample: a whole-suite run that says its workers and its time
 * (`runMs`), less its main check and the checks a card's sandbox blocks (`outsideChecksMs`: the
 * iPhone build, the Docker smoke; the change's time, not the suite's). A run stopped on its time
 * budget counts with the time it had, marked `incomplete` (a lower bound): while no newer run
 * finished, the next limit is at least 1.3× it (`historyWholeSuiteMs`), so a budget that is too
 * short grows until runs fit. Anything else (an affected run, an older report without `runMs`) is
 * no sample.
 */
export const suiteRunSampleOf = (report: {
  readonly slot?: string;
  readonly workers?: number;
  readonly runMs?: number;
  readonly mainCheckMs?: number;
  readonly outsideChecksMs?: number;
  /** Counted all the same (see above). */
  readonly incomplete?: string;
}): SuiteRunSample | null => {
  if (report.slot !== "whole-suite") return null;
  if (report.workers === undefined || report.runMs === undefined) return null;
  // Harness 2026-12-13: a hung runner's time says nothing about how long the suite takes.
  if (report.incomplete !== undefined && report.incomplete !== "time-budget") return null;
  const ms = report.runMs - (report.mainCheckMs ?? 0) - (report.outsideChecksMs ?? 0);
  if (!(ms > 0)) return null;
  return report.incomplete === undefined ? { workers: report.workers, ms } : { workers: report.workers, ms, incomplete: true };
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
