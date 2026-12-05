import type { CardRunKind } from "@aftermath/contracts";
import type { FailureClass } from "./failure-class.js";

/**
 * C1 §5: runs survive a restart and the Mac sleeping. Pure: the engine decides with these, then
 * writes.
 *
 * Restart: boot (`recover.ts`) still marks every live run `interrupted` (`error = 'app-restart'`)
 * before the engine exists; once it is built, the engine requeues those runs with `resumeOnBoot`
 * when `board.resumeAfterRestart` is on. A run that was itself made by such a resume less than
 * `RESUME_LOOP_MS` ago is left `interrupted`, so a crash loop stops after one resume. A run the
 * owner had pressed Stop on (`card_runs.stop_requested_at`) is ended by boot as `user`, not
 * `app-restart`, and never reaches here.
 *
 * Sleep: the desktop posts `power` `suspend`/`resume`; on the wake, a waiting retry whose failure
 * fell in the suspend window (`failedWhileAsleep`) starts now instead of after its backoff.
 */

/** A run resumed after a restart this recently is not resumed again (crash-loop guard). */
export const RESUME_LOOP_MS = 10 * 60_000;
/**
 * After the wake, the network is often still coming back: a failure this soon after `resume`
 * (the turn's dead connection reported late) still counts as one the sleep caused.
 */
export const WAKE_GRACE_MS = 60_000;

export type BootRun = {
  readonly id: string;
  readonly kind: CardRunKind;
  /** When this run was made by a restart-resume (`card_runs.resumed_at`); null for any other run. */
  readonly resumedAfterRestartAtMs: number | null;
};

/**
 * The kind a run interrupted by a restart is requeued as: an implement run (and a pipeline fix,
 * whose prompt source lived in the old process's memory) continues on the card's thread; a review
 * gets a new review run; a test runs its tests again. An owner's reply and an e2e set-up are the
 * owner's own to run again: null.
 */
export const restartKind = (kind: CardRunKind): CardRunKind | null => {
  switch (kind) {
    case "first":
    case "continue":
    case "resume":
    case "fix":
      return "continue";
    case "review":
    case "test":
      return kind;
    case "reply":
    case "setup":
      return null;
  }
};

/**
 * Which of the runs this boot interrupted are requeued and which stay `interrupted` (their cards
 * keep the attention `recover.ts` set). `on`: the `board.resumeAfterRestart` setting.
 */
export const resumeOnBoot = (
  runs: ReadonlyArray<BootRun>,
  nowMs: number,
  on: boolean,
): { requeue: string[]; interrupted: string[] } => {
  const requeue: string[] = [];
  const interrupted: string[] = [];
  for (const run of runs) {
    const looping = run.resumedAfterRestartAtMs !== null && nowMs - run.resumedAfterRestartAtMs < RESUME_LOOP_MS;
    if (on && !looping && restartKind(run.kind) !== null) requeue.push(run.id);
    else interrupted.push(run.id);
  }
  return { requeue, interrupted };
};

/** The last `suspend` seen and the `resume` after it (null while still asleep). */
export type PowerWindow = { readonly suspendAtMs: number | null; readonly resumeAtMs: number | null };

/** Whether a failure at `failedAtMs` fell between the last suspend and the wake (plus `WAKE_GRACE_MS`). */
export const failedWhileAsleep = (failedAtMs: number, power: PowerWindow): boolean =>
  power.suspendAtMs !== null &&
  failedAtMs >= power.suspendAtMs &&
  (power.resumeAtMs === null || failedAtMs <= power.resumeAtMs + WAKE_GRACE_MS);

/**
 * Only a `transient` failure is let go early on a wake: an `overloaded` API is still overloaded
 * (its one retry keeps its 2-min wait) and a rate limit still holds until its reset.
 */
const wakeable = (cls: FailureClass | null): boolean => cls === "transient";

/**
 * The `not_before` of a retry being made now (`startRetry`). A transient failure the sleep caused,
 * reported after the wake, starts at once; once per chain and wake: when the failed run was itself
 * a retry let go after the wake (`failedRunNotBeforeMs` at or past it), the outage is real and the
 * schedule's wait stands. Any other class, or still asleep: `notBefore` unchanged.
 */
export const wakeRetryNotBefore = (p: {
  readonly cls: FailureClass | null;
  readonly notBefore: number;
  readonly failedAtMs: number;
  readonly failedRunNotBeforeMs: number | null;
  readonly power: PowerWindow;
}): number => {
  const { resumeAtMs } = p.power;
  if (resumeAtMs === null || !wakeable(p.cls)) return p.notBefore;
  if (p.failedRunNotBeforeMs !== null && p.failedRunNotBeforeMs >= resumeAtMs) return p.notBefore;
  return failedWhileAsleep(p.failedAtMs, p.power) ? Math.min(p.notBefore, p.failedAtMs) : p.notBefore;
};

/** A queued retry as `onPower` sees it. */
export type WaitingRetry = {
  readonly id: string;
  readonly notBeforeMs: number | null;
  /** When the run it retries failed (set by `startRetry`); null for any run that is not a retry. */
  readonly failedAtMs: number | null;
  readonly cls: FailureClass | null;
};

/** On the wake: the waiting retries to start now (transient, failed in the suspend window, still waiting). */
export const retriesToWake = (retries: ReadonlyArray<WaitingRetry>, power: PowerWindow, nowMs: number): string[] =>
  retries
    .filter(
      (r) =>
        r.notBeforeMs !== null &&
        r.notBeforeMs > nowMs &&
        r.failedAtMs !== null &&
        wakeable(r.cls) &&
        failedWhileAsleep(r.failedAtMs, power),
    )
    .map((r) => r.id);
