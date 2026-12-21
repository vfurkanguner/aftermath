import {
  type CardRunKind,
  type CardType,
  PRECHECK_BUG_RUNS_PER_ROUND,
  PRECHECK_ERRORED_RUNS_PER_ROUND,
  PRECHECK_RUNS_PER_ROUND,
  type TestReport,
} from "@aftermath/contracts";
import type { PrecheckOutcome } from "../db/card-prechecks.js";
import type { GateOutcome } from "./pipeline.js";
import type { SuiteOutcome } from "./test-run.js";

/*
 * Pre-review e2e runs (owner card 2026-12-11, "card agents run their affected e2e tests before
 * review"). A card's agent cannot launch Electron or Chromium inside its sandbox, so it used to
 * hand in UI work it never ran and the Test stage bounced it back. `board_run_e2e` asks the
 * harness to run the project's E2E command in the card's worktree, outside the sandbox, as the
 * Test stage does: the same command, so the same selection (the suite picks the tests the
 * worktree's changes affect, uncommitted ones included); the same test slots, App URL key and
 * whole-suite slot (the engine's `runPrecheck`); every process it started closed afterwards
 * (`runSuite`). Offered, never required, and capped per round. The Test stage still runs after
 * review: a pre-review pass never replaces it. Pure: the engine reads the state, this decides.
 */

/** The card runs whose turn may ask: an implement turn (any start) or a fix round. */
const PRECHECK_KINDS: ReadonlySet<CardRunKind> = new Set<CardRunKind>(["first", "continue", "resume", "reply", "fix"]);

export const PRECHECK_NOT_A_CARD_RUN =
  "Only a card's own implement or fix run can run its e2e tests before review (not a chat, a review or the Test stage's own turn).";
export const PRECHECK_BUSY = "This card's e2e tests are already running; wait for that result.";
export const precheckCapCopy = (cap: number): string =>
  `This round already ran its e2e tests ${cap} ${cap === 1 ? "time" : "times"}, the most per round. Fix what they found and hand the card in: the Test stage runs them after review.`;
export const precheckErroredCapCopy = (cap: number): string =>
  `This round's e2e runs already errored ${cap} ${cap === 1 ? "time" : "times"} without judging the change, the most per round. Read the errors: if your change causes them (the app does not start, the command fails), fix that and hand the card in; if they are not your change's, report them with board_report_problem. The Test stage runs the tests after review.`;
export const PRECHECK_SANDBOXED =
  "Pre-review e2e runs need “Run the test suite outside the sandbox” on for this project (Board → Tests): the owner's choice. The Test stage runs the tests after review.";
export const PRECHECK_NO_WORKTREE = "This card has no worktree yet, so there is nothing to test.";
export const PRECHECK_STOPPED = "The e2e run was stopped (the card's run ended or the app quit); every process it started was closed.";
export const PRECHECK_GATES_UNREAD = "The card's changes could not be checked for secrets and rule files, so its e2e tests did not run.";
export const precheckGateCopy = (message: string): string =>
  `The card's changes did not pass the diff gates, so its e2e tests did not run outside the sandbox: ${message}`;

/**
 * Harness 2026-12-14 (agents reported `board_run_e2e` "never returned": the turn's watchdog stopped
 * it first, so the run's result was lost). A pre-review run, its wait for a test slot included,
 * ends this long before its turn's watchdog limit at the latest: the agent gets its answer and
 * still has time to act on it and hand the card in.
 */
export const PRECHECK_TURN_MARGIN_MS = 5 * 60_000;
/**
 * Review of AFT-524 (AFT-521's four 84 min timeouts, each with nothing to show): a pre-review
 * suite's own time limit ends this long before the run's deadline, so it stops itself on its
 * budget and the report of what it ran (the passes, the failures, the test it hung in) is kept and
 * returned, rather than the turn's deadline killing it with nothing read.
 */
export const PRECHECK_SUITE_STOP_MS = 2 * 60_000;
/** With less than this for the run itself (the margin taken off), it is refused before it starts. */
export const PRECHECK_MIN_RUN_MS = 10 * 60_000;

/** The round's cap for a card of this type: a bug gets one more (its regression test runs failing, then passing). */
export const precheckCapOf = (cardType: CardType | null): number =>
  cardType === "bug" ? PRECHECK_BUG_RUNS_PER_ROUND : PRECHECK_RUNS_PER_ROUND;

/**
 * How long the run may take, its wait for a slot included: the turn's time left before its
 * watchdog limit, less the margin. Null: the turn has no limit (an owner's reply), so no deadline.
 */
export const precheckDeadlineMs = (turnLeftMs: number | null, marginMs: number = PRECHECK_TURN_MARGIN_MS): number | null =>
  turnLeftMs === null ? null : Math.max(0, turnLeftMs - marginMs);

/**
 * The calling turn's time left before its watchdog limit, as the watchdog counts it (from the
 * turn's start). `limitMs`: the watchdog's total limit for the run's kind (null: none, so no
 * deadline). `turn`: the chat's activity for the thread. When that lookup misses (no activity, or
 * another turn's), the whole limit counts from now: a run with a limit is never left without a
 * deadline, which is how `board_run_e2e` used to hang until the watchdog cut the turn.
 */
export const precheckTurnLeftMs = (p: {
  readonly limitMs: number | null;
  readonly turn: { readonly turnId: string; readonly startedAtMs: number } | null;
  readonly turnId: string;
  readonly nowMs: number;
}): number | null => {
  if (p.limitMs === null) return null;
  if (p.turn === null || p.turn.turnId !== p.turnId) return p.limitMs;
  return p.limitMs - (p.nowMs - p.turn.startedAtMs);
};

/** This round's runs still allowed: none once its errored runs reached their own cap. */
export const precheckRunsLeft = (p: {
  readonly used: number;
  readonly errored: number;
  readonly cap: number;
  readonly erroredCap?: number;
}): number => (p.errored >= (p.erroredCap ?? PRECHECK_ERRORED_RUNS_PER_ROUND) ? 0 : Math.max(0, p.cap - p.used));

const minutesOf = (ms: number): number => Math.max(0, Math.floor(ms / 60_000));

export const precheckNoTimeCopy = (deadlineMs: number, minRunMs: number = PRECHECK_MIN_RUN_MS): string =>
  `This turn has too little time left for an e2e run (${minutesOf(deadlineMs)} min before it must end; a run needs at least ${minutesOf(minRunMs)}). Hand the card in: the Test stage runs them after review.`;
/**
 * Where a stopped pre-review run stood (harness 2026-12-16, review of AFT-524: "waiting for a free
 * test slot included" never said which it was, so a night of timeouts could not be told apart):
 * still waiting for a test slot (and why), or running since it got one.
 */
export type PrecheckStanding =
  | { readonly kind: "waiting"; readonly why: string }
  | { readonly kind: "running"; readonly waitedMs: number; readonly ranMs: number };

export const precheckStandingCopy = (s: PrecheckStanding): string =>
  s.kind === "waiting"
    ? `It was still waiting for a test slot: ${s.why}.`
    : `It got a test slot after ${minutesOf(s.waitedMs)} min and its suite had been running for ${minutesOf(s.ranMs)} min.`;

export const precheckTimedOutCopy = (deadlineMs: number, standing?: PrecheckStanding): string =>
  `The e2e run did not end within the ${minutesOf(deadlineMs)} min this turn had left (waiting for a free test slot included), so it was stopped and every process it started was closed.${standing === undefined ? "" : ` ${precheckStandingCopy(standing)}`} It does not count against this round's runs. Hand the card in: the Test stage runs them after review.`;

/*
 * Harness 2026-12-16 (AFT-521 waited four whole turns for a test slot while nothing ran): a
 * pre-review run waits for a test slot at most `PRECHECK_SLOT_WAIT_MS`, never a whole turn. When it
 * has to wait, the card's activity says who holds the slots; when no slot came free in time, the
 * tool answers at once with that reason (`no-slot`), not counted against the round. While it waits,
 * every `PRECHECK_SLOT_POLL_MS` the engine releases slots leaked by runs that are gone
 * (`leakedSlotHolders`) and lets the line move.
 */

/** The longest a pre-review run waits for a test slot before it answers `no-slot`. */
export const PRECHECK_SLOT_WAIT_MS = 15 * 60_000;
/** How often a waiting pre-review run has leaked slots swept and the line moved. */
export const PRECHECK_SLOT_POLL_MS = 30_000;

/** Why no test slot is free for a pre-review run now, in words (the holders, a paused board, its App URL). */
export const precheckSlotWhy = (p: {
  /** `slotHolderLabel` of each holder of a test slot. */
  readonly holders: ReadonlyArray<string>;
  readonly limit: number;
  /** The board holds every start for an app update (`setDispatchHold`). */
  readonly dispatchHeld: boolean;
  /** The label of the run serving the project's App URL, when another one does. */
  readonly appUrlHeldBy: string | null;
  /** Other suites waiting before it in the line. */
  readonly ahead: number;
  /** AFT-632: why the machine holds the next suite although a slot is free (memory pressure, load), or none. */
  readonly machine?: string | null;
}): string => {
  const parts: string[] = [];
  if (p.dispatchHeld) parts.push("the board holds every new start while an app update installs");
  if (p.machine !== undefined && p.machine !== null) parts.push(`the machine cannot carry another suite now: ${p.machine}`);
  if (p.holders.length >= p.limit) {
    parts.push(
      p.holders.length === 0
        ? `the board allows no test runs (Board → Tests: at most ${p.limit} at once)`
        : `every test slot (${p.limit}) is held: ${p.holders.join("; ")}`,
    );
  }
  if (p.appUrlHeldBy !== null) parts.push(`the project's App URL is in use by ${p.appUrlHeldBy}`);
  if (p.ahead > 0) parts.push(`${p.ahead} other ${p.ahead === 1 ? "suite waits" : "suites wait"} before it`);
  if (parts.length === 0) parts.push(`a test slot is free (${p.holders.length} of ${p.limit} held), its turn in line is next`);
  return parts.join("; ");
};

/**
 * AFT-595: what a pre-review run was, said on every line it writes and in its answer. On Rovenue a
 * bug card's run with its fix undone (meant to fail) read as the card's final result. The agent
 * says it (`run`): a control run without the fix, the card's run (its change as it is), or a
 * rerun. Unsaid: the round's first run is the card's run and a later one a rerun; on a bug card,
 * where a control run is expected, an unsaid run is labelled as not saying whether the fix was in.
 */
export const PRECHECK_RUN_LABELS = ["without-fix", "with-fix", "rerun"] as const;
export type PrecheckRunLabel = (typeof PRECHECK_RUN_LABELS)[number] | "unsaid";
export const PRECHECK_RUN_LABEL_COPY: Readonly<Record<PrecheckRunLabel, string>> = {
  "without-fix": "Control run without the fix",
  "with-fix": "Card's run",
  rerun: "Rerun",
  unsaid: "Run not labelled (with or without the fix not said)",
};

/** The run's label from the tool's `run` input: `used` the round's runs already counted, `bug` a bug card. */
export const precheckRunLabelOf = (input: unknown, p: { readonly used: number; readonly bug: boolean }): PrecheckRunLabel => {
  const said = typeof input === "string" ? input.trim().toLowerCase() : "";
  if ((PRECHECK_RUN_LABELS as readonly string[]).includes(said)) return said as PrecheckRunLabel;
  if (p.bug) return "unsaid";
  return p.used > 0 ? "rerun" : "with-fix";
};

/** The card's activity line when its `board_run_e2e` has to wait for a test slot. */
export const precheckWaitingLine = (agentLabel: string, why: string, waitMs: number, label?: PrecheckRunLabel): string =>
  `${label === undefined ? "" : `${PRECHECK_RUN_LABEL_COPY[label]}: `}board_run_e2e (asked by ${agentLabel}) waits for a test slot, at most ${minutesOf(waitMs)} min: ${why}`;

export const precheckNoSlotCopy = (waitMs: number, why: string): string =>
  `No test slot came free within ${minutesOf(waitMs)} min, so the e2e run did not start (${why}). It does not count against this round's runs. Ask again later, or hand the card in: the Test stage runs them after review.`;

/**
 * Why a turn's `board_run_e2e` is refused before anything runs, or null: it runs. In order: the
 * caller is the card's live implement or fix turn; the card has no pre-review run going; the round
 * has runs left; the turn has time left for a run; the owner let the project's suite run outside
 * the sandbox.
 */
export const precheckRefusal = (p: {
  /** The card run whose running turn called (null: no such run, e.g. a chat or a review thread). */
  readonly run: { readonly kind: CardRunKind; readonly phase: string } | null;
  /** A pre-review run of this card is going now. */
  readonly busy: boolean;
  /** Pre-review runs this round (the card run) already started. */
  readonly used: number;
  readonly cap?: number;
  /** Pre-review runs this round that errored (not in `used`; capped on their own). */
  readonly errored?: number;
  readonly erroredCap?: number;
  /** `precheckDeadlineMs` of the calling turn (null or absent: no deadline). */
  readonly deadlineMs?: number | null;
  /** Replaces `PRECHECK_MIN_RUN_MS` (tests). */
  readonly minRunMs?: number;
  /** The project's "Run the test suite outside the sandbox". */
  readonly unsandboxed: boolean;
}): string | null => {
  if (p.run === null || p.run.phase !== "running" || !PRECHECK_KINDS.has(p.run.kind)) return PRECHECK_NOT_A_CARD_RUN;
  if (p.busy) return PRECHECK_BUSY;
  const cap = p.cap ?? PRECHECK_RUNS_PER_ROUND;
  if (p.used >= cap) return precheckCapCopy(cap);
  const erroredCap = p.erroredCap ?? PRECHECK_ERRORED_RUNS_PER_ROUND;
  if ((p.errored ?? 0) >= erroredCap) return precheckErroredCapCopy(erroredCap);
  const minRunMs = p.minRunMs ?? PRECHECK_MIN_RUN_MS;
  if (p.deadlineMs !== undefined && p.deadlineMs !== null && p.deadlineMs < minRunMs) return precheckNoTimeCopy(p.deadlineMs, minRunMs);
  if (!p.unsandboxed) return PRECHECK_SANDBOXED;
  return null;
};

/**
 * The diff gates before a pre-review run: code outside the sandbox only for a clean change. A
 * secret, a rule file or generated output the gate flags refuses it (the card meets the same gate
 * on its way into Review).
 */
export const precheckGateRefusal = (gate: GateOutcome | { readonly unread: string }): string | null => {
  if ("unread" in gate) return PRECHECK_GATES_UNREAD;
  return gate.kind === "clean" ? null : precheckGateCopy(gate.message);
};

/** A suite outcome as the stored row's end. */
export const precheckRowOf = (
  outcome: SuiteOutcome | null,
): { readonly outcome: PrecheckOutcome; readonly slot: string | null; readonly runMs: number | null; readonly failed: number | null } => {
  if (outcome === null) return { outcome: "stopped", slot: null, runMs: null, failed: null };
  if (outcome.kind === "error") return { outcome: "error", slot: null, runMs: null, failed: null };
  const r = outcome.report;
  return { outcome: outcome.kind, slot: r.slot ?? null, runMs: r.runMs ?? r.durationMs ?? null, failed: r.failed };
};

/** The most failures the tool result lists (the kept report has them all). */
export const PRECHECK_FAILURES_SHOWN = 20;

/** What the agent reads back: pass or fail, the failing tests with their messages, and where the report is. */
export interface PrecheckResult {
  /** AFT-595: what this run was (`PRECHECK_RUN_LABEL_COPY`), first so it is read first. */
  readonly run?: string;
  readonly result: "passed" | "failed" | "incomplete" | "error" | "stopped" | "timed-out" | "no-slot";
  readonly summary: string;
  /** `no-slot`: who held the test slots (`precheckSlotWhy`). */
  readonly waitingFor?: string;
  readonly passed?: number;
  readonly failed?: number;
  readonly scope?: "whole suite" | "affected tests";
  readonly failures?: ReadonlyArray<{ readonly name: string; readonly message: string }>;
  readonly failuresNotShown?: number;
  readonly flaky?: ReadonlyArray<string>;
  readonly preExistingOnMain?: ReadonlyArray<string>;
  readonly reportPath?: string;
  /**
   * 2026-12-14: every screenshot the selected tests saved, passing ones included (at most
   * `PRECHECK_SCREENSHOTS_KEPT_MAX`), copied under the report's folder: the agent Reads the files.
   */
  readonly screenshots?: ReadonlyArray<{ readonly name: string; readonly path: string }>;
  readonly screenshotsNotKept?: number;
  readonly runsLeftThisRound: number;
  readonly note: string;
}

const NOTE = "The Test stage still runs these tests after review; this run does not replace it.";

const scopeOf = (report: TestReport): PrecheckResult["scope"] =>
  report.slot === "whole-suite" ? "whole suite" : report.slot === "test" ? "affected tests" : undefined;

/** The tool's answer for a finished (or stopped) run; `runsLeft`: this round's runs still allowed. */
export const precheckResultOf = (outcome: SuiteOutcome | null, runsLeft: number): PrecheckResult => {
  const base = { runsLeftThisRound: Math.max(0, runsLeft), note: NOTE };
  if (outcome === null) return { result: "stopped", summary: PRECHECK_STOPPED, ...base };
  if (outcome.kind === "error") {
    // AFT-628: a runner's refusal says it all in its message (its harness detail is only the stage).
    const why = outcome.harness === undefined || outcome.harness.startsWith("runner ") ? outcome.message : outcome.harness;
    return { result: "error", summary: `The e2e run could not judge the change: ${why}`, ...base };
  }
  const r = outcome.report;
  const shots = outcome.shots;
  const failures = r.failures.slice(0, PRECHECK_FAILURES_SHOWN).map((f) => ({ name: f.name, message: f.message }));
  const notShown = r.failed - failures.length;
  const scope = scopeOf(r);
  const summary =
    outcome.kind === "incomplete"
      ? outcome.message
      : outcome.kind === "passed"
        ? `Passed: ${r.passed} ${r.passed === 1 ? "test" : "tests"}${scope === undefined ? "" : ` (${scope})`}.`
        : `Failed: ${r.failed} of ${r.passed + r.failed} ${r.passed + r.failed === 1 ? "test" : "tests"}${scope === undefined ? "" : ` (${scope})`}.`;
  return {
    result: outcome.kind,
    summary,
    passed: r.passed,
    failed: r.failed,
    ...(scope === undefined ? {} : { scope }),
    ...(failures.length > 0 ? { failures } : {}),
    ...(notShown > 0 ? { failuresNotShown: notShown } : {}),
    ...(r.flaky !== undefined && r.flaky.length > 0 ? { flaky: r.flaky.map((f) => f.name) } : {}),
    ...(r.preExisting !== undefined && r.preExisting.length > 0 ? { preExistingOnMain: r.preExisting.map((f) => f.name) } : {}),
    ...(r.reportPath === undefined ? {} : { reportPath: r.reportPath }),
    ...(shots !== undefined && shots.screenshots.length > 0 ? { screenshots: shots.screenshots } : {}),
    ...(shots?.screenshotsOmitted !== undefined && shots.screenshotsOmitted > 0 ? { screenshotsNotKept: shots.screenshotsOmitted } : {}),
    ...base,
  };
};

/** The tool's answer for a run stopped at its deadline (`precheckDeadlineMs`). */
export const precheckTimedOutResult = (deadlineMs: number, runsLeft: number, standing?: PrecheckStanding): PrecheckResult => ({
  result: "timed-out",
  summary: precheckTimedOutCopy(deadlineMs, standing),
  ...(standing?.kind === "waiting" ? { waitingFor: standing.why } : {}),
  runsLeftThisRound: Math.max(0, runsLeft),
  note: NOTE,
});

/** The tool's answer when no test slot came free within `PRECHECK_SLOT_WAIT_MS` (harness 2026-12-16). */
export const precheckNoSlotResult = (waitMs: number, why: string, runsLeft: number): PrecheckResult => ({
  result: "no-slot",
  summary: precheckNoSlotCopy(waitMs, why),
  waitingFor: why,
  runsLeftThisRound: Math.max(0, runsLeft),
  note: NOTE,
});

/** The card's activity line for a pre-review run's end. */
export const precheckActivityLine = (agentLabel: string, result: PrecheckResult, label?: PrecheckRunLabel): string =>
  `${label === undefined ? "Ran" : `${PRECHECK_RUN_LABEL_COPY[label]}: ran`} its affected e2e tests before review (asked by ${agentLabel}): ${result.summary}`;
