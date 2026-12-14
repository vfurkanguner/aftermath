import { Option } from "effect";
import {
  type CardRunKind,
  WATCHDOG_DEFAULTS,
  WATCHDOG_MIN_MAX,
  WATCHDOG_MIN_MIN,
  type WatchdogLimits,
} from "@aftermath/contracts";
import type { WatchdogReason } from "./failure-class.js";

/**
 * C1 §4: the board's watchdog. A 30 s engine tick checks every live card turn with these; a hit
 * interrupts the turn with a watchdog reason, and the run's end fails it as transient (retried
 * per §2). A second hit in the same retry chain gives up with the stuck copy. Pure.
 */

/** How often the engine checks live card turns. */
export const WATCHDOG_TICK_MS = 30_000;

/** The limits in ms, as `watchdogDue` reads them. */
export interface WatchdogLimitsMs {
  readonly idleMs: number;
  readonly implementMs: number;
  readonly reviewMs: number;
  readonly testMs: number;
  /** Harness 2026-12-13: a suite runner with no output and no child process this long is hung. */
  readonly suiteIdleMs: number;
}

const MIN_MS = 60_000;
export const limitsMs = (l: WatchdogLimits): WatchdogLimitsMs => ({
  idleMs: l.idleMin * MIN_MS,
  implementMs: l.implementMin * MIN_MS,
  reviewMs: l.reviewMin * MIN_MS,
  testMs: l.testMin * MIN_MS,
  suiteIdleMs: l.suiteIdleMin * MIN_MS,
});

/**
 * The total limit of a run kind's turn, or null for a turn never watched: an owner's reply on the
 * card (the chat's own turn: owner chats keep today's behaviour).
 */
export const totalMs = (kind: CardRunKind, l: WatchdogLimitsMs): number | null => {
  switch (kind) {
    case "first":
    case "continue":
    case "resume":
    case "fix":
      return l.implementMs;
    case "review":
      return l.reviewMs;
    case "test":
    case "setup":
      return l.testMs;
    case "reply":
      return null;
  }
};

/**
 * Whether a live card turn is due to be stopped: `total` past its kind's limit (whatever it is
 * doing), `idle` with no activity for the idle limit and no tool call running (a long Bash command
 * is never idle: only the total bounds it), else null. Only a `running` turn is watched: never the
 * `suite` phase (the e2e command, timed by its own setting), nor a run not yet started.
 */
export const watchdogDue = (p: {
  readonly kind: CardRunKind;
  readonly phase: string;
  readonly startedAtMs: number;
  readonly lastActivityAtMs: number;
  readonly toolRunning: boolean;
  readonly nowMs: number;
  readonly limits: WatchdogLimitsMs;
}): "idle" | "total" | null => {
  if (p.phase !== "running") return null;
  const total = totalMs(p.kind, p.limits);
  if (total === null) return null;
  if (p.nowMs - p.startedAtMs >= total) return "total";
  if (!p.toolRunning && p.nowMs - p.lastActivityAtMs >= p.limits.idleMs) return "idle";
  return null;
};

/** Harness 2026-12-13: a test run's set-up and turn get the test limit plus this, from its claim. */
export const TEST_RUN_GRACE_MS = 10 * 60_000;
/** After the backstop interrupted a test run's turn, how long its end may take before the run is stopped. */
export const TEST_RUN_STOP_GRACE_MS = 2 * 60_000;

/**
 * Harness 2026-12-13 (a test run held its test slot 106 min "writing e2e tests"): the backstop
 * on a test run past its claim and before its suite, which holds a test slot
 * whatever its turn does. `watchdogDue` only sees a turn the chat still tracks; a run stuck before
 * its turn started, or whose turn the chat no longer reports (ending, never ended), escaped it.
 * From its claim it gets the test limit plus `TEST_RUN_GRACE_MS`; then a live turn is interrupted
 * (its end fails the run as any watchdog stop does), and a run with no live turn, or whose
 * interrupted turn has not ended within `TEST_RUN_STOP_GRACE_MS`, is stopped outright. Null: not
 * due. The suite phase is never looked at: its own time limit bounds it. Pure.
 */
export const testRunOverdue = (p: {
  readonly kind: CardRunKind;
  readonly phase: string;
  readonly claimedAtMs: number;
  /** The chat reports the run's own turn as live (`turnActivity`, not ending). */
  readonly turnLive: boolean;
  /** When the backstop interrupted its turn; null: not yet. */
  readonly interruptedAtMs: number | null;
  readonly nowMs: number;
  readonly limits: WatchdogLimitsMs;
}): "interrupt" | "stop" | null => {
  if (p.kind !== "test") return null;
  if (p.phase !== "starting" && p.phase !== "running") return null;
  if (p.interruptedAtMs !== null) return p.nowMs - p.interruptedAtMs >= TEST_RUN_STOP_GRACE_MS ? "stop" : null;
  if (p.nowMs - p.claimedAtMs < p.limits.testMs + TEST_RUN_GRACE_MS) return null;
  return p.turnLive ? "interrupt" : "stop";
};

const minutes = (ms: number) => Math.max(1, Math.round(ms / MIN_MS));
const limitOf = (reason: WatchdogReason, l: WatchdogLimitsMs, kind: CardRunKind) =>
  minutes(reason === "watchdog-idle" ? l.idleMs : (totalMs(kind, l) ?? l.implementMs));

/** Every watchdog failure's error starts with this (how a chain's earlier hit is recognised). */
export const WATCHDOG_ERROR_PREFIX = "Watchdog: ";

/** The failed run's error for a watchdog hit. */
export const watchdogMessage = (reason: WatchdogReason, l: WatchdogLimitsMs, kind: CardRunKind): string =>
  reason === "watchdog-idle"
    ? `${WATCHDOG_ERROR_PREFIX}no progress for ${limitOf(reason, l, kind)} min; the turn was stopped.`
    : `${WATCHDOG_ERROR_PREFIX}the turn ran past its ${limitOf(reason, l, kind)} min limit and was stopped.`;

/** Harness 2026-12-13: the error of a test run `testRunOverdue` stopped outright. */
export const testRunStoppedMessage = (l: WatchdogLimitsMs): string =>
  `${WATCHDOG_ERROR_PREFIX}the test run ran past its ${minutes(l.testMs + TEST_RUN_GRACE_MS)} min limit (set-up and test-writing turn) and was stopped; its test slot is free.`;

/** The card's error when a second watchdog hit in the chain gives up (spec copy). */
export const stuckMessage = (reason: WatchdogReason, l: WatchdogLimitsMs, kind: CardRunKind): string =>
  reason === "watchdog-idle"
    ? `Stuck: no progress for ${limitOf(reason, l, kind)} min (twice)`
    : `Stuck: ran past the ${limitOf(reason, l, kind)} min limit (twice)`;

/**
 * Whether an earlier run of `currentId`'s retry chain was stopped by the watchdog. `runs`: the
 * card's newest runs, newest first (`CardRuns.listForCard`). The chain is the runs right before
 * the current one whose `retryCount` counts down by one to 0; a fresh run (count 0) has none.
 */
export const earlierWatchdogHit = (
  runs: ReadonlyArray<{ readonly id: string; readonly retryCount: number; readonly error: string | null }>,
  currentId: string,
  currentRetryCount: number,
): boolean => {
  const at = runs.findIndex((r) => r.id === currentId);
  if (at === -1) return false;
  let expected = currentRetryCount - 1;
  for (const r of runs.slice(at + 1)) {
    if (expected < 0 || r.retryCount !== expected) return false;
    if (r.error?.startsWith(WATCHDOG_ERROR_PREFIX) === true) return true;
    expected -= 1;
  }
  return false;
};

const validMin = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= WATCHDOG_MIN_MIN && n <= WATCHDOG_MIN_MAX;

/** `board.watchdog` as stored (JSON): each field in range is kept, any other is its default. */
export const parseWatchdogLimits = (raw: Option.Option<string>): WatchdogLimits => {
  if (Option.isNone(raw)) return WATCHDOG_DEFAULTS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.value);
  } catch {
    return WATCHDOG_DEFAULTS;
  }
  if (typeof parsed !== "object" || parsed === null) return WATCHDOG_DEFAULTS;
  const o = parsed as Record<string, unknown>;
  const pick = (key: keyof WatchdogLimits) => (validMin(o[key]) ? o[key] : WATCHDOG_DEFAULTS[key]);
  return {
    idleMin: pick("idleMin"),
    implementMin: pick("implementMin"),
    reviewMin: pick("reviewMin"),
    testMin: pick("testMin"),
    suiteIdleMin: pick("suiteIdleMin"),
  };
};

/** `SetBoardSettings`' `watchdog`: true when any limit is out of `WATCHDOG_MIN_MIN..WATCHDOG_MIN_MAX`. */
export const watchdogInvalid = (l: WatchdogLimits | undefined): boolean =>
  l !== undefined &&
  !(validMin(l.idleMin) && validMin(l.implementMin) && validMin(l.reviewMin) && validMin(l.testMin) && validMin(l.suiteIdleMin));
