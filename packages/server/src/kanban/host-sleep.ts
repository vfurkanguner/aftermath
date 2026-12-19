import type { SuiteOutcome } from "./test-run.js";

/*
 * AFT-605 (broworks BRO-21): the Mac suspended during a Test run, and on wake the suite's tests
 * timed out: the card got "Tests failed" and a fix round for a failure that was the host's. A
 * suite that did not pass while the host slept is the harness's (no round spent): the card stays
 * in Test and is tested again by itself, as after a hung runner.
 *
 * How a sleep is seen: the wall clock (`Date.now`) goes on while the host sleeps; the monotonic
 * clock (`performance.now`: `mach_absolute_time` on macOS, CLOCK_MONOTONIC on Linux) stops. The
 * gap between the two over the run is the time asleep. Pure apart from `clockMark`.
 */

/** A suite with less time asleep than this is judged as it ran (a short nap, or a clock step). */
export const HOST_SLEEP_MIN_MS = 60_000;

/** Both clocks at one moment. */
export interface ClockMark {
  readonly wall: number;
  readonly mono: number;
}

export const clockMark = (): ClockMark => ({ wall: Date.now(), mono: performance.now() });

/** How long the host slept between two marks: wall time the monotonic clock did not count. */
export const sleptMs = (from: ClockMark, to: ClockMark): number => Math.max(0, to.wall - from.wall - (to.mono - from.mono));

/** The run's message when the host slept through it. */
export const hostSleepCopy = (slept: number): string =>
  `The computer slept for ${Math.max(1, Math.round(slept / 60_000))} min during the test run, so its result does not count: it runs again.`;

/**
 * A suite's outcome once the host's sleep is known: one that did not pass while the host slept
 * `slept` ms (at least `HOST_SLEEP_MIN_MS`) becomes the harness's `host-sleep` stop (its report
 * kept, marked incomplete). A pass stands: its tests passed all the same.
 */
export const withHostSleep = (outcome: SuiteOutcome, slept: number): SuiteOutcome => {
  if (slept < HOST_SLEEP_MIN_MS || outcome.kind === "passed") return outcome;
  const message = hostSleepCopy(slept);
  if (outcome.kind === "error") return { kind: "error", message, stop: "host-sleep" };
  return {
    kind: "incomplete",
    report: { ...outcome.report, incomplete: "host-sleep" },
    ...(outcome.shots === undefined ? {} : { shots: outcome.shots }),
    ...(outcome.flakyAll === undefined ? {} : { flakyAll: outcome.flakyAll }),
    message,
    stop: "host-sleep",
  };
};
