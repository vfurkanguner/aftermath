import {
  nextRuns,
  parseCron,
  SCHEDULE_CATCH_UP_AFTER_MS,
  SCHEDULE_MAX_LATENESS_MS,
  type ScheduledRunStatus,
  type ScheduledRunTrigger,
  type ScheduleTrigger,
} from "@aftermath/contracts";

/*
 * Scheduled tasks §3 (pure): what a due task's tick writes. The newest due slot runs once (a
 * catch-up when late) if it is within 12 h; older due slots are recorded as missed (at most
 * `MISSED_ROWS_MAX`, newest first). A slot of a task whose previous run still goes is skipped
 * (`skipped-overlap`); one past the daily cap is `skipped-cap`.
 */

/** At most this many missed slots are recorded per wake (older ones are not listed). */
export const MISSED_ROWS_MAX = 20;
/** Missed slots are looked for this far back at most. */
export const MISSED_LOOKBACK_MS = 7 * 86_400_000;
/** At most this many slots are enumerated per wake. */
const SLOTS_MAX = 20_000;

export interface DueTask {
  readonly trigger: ScheduleTrigger;
  readonly cron: string | null;
  readonly runAt: number | null;
  readonly timezone: string;
  readonly enabled: boolean;
  readonly nextRunAt: number | null;
  readonly dailyCap: number;
  /** AFT-586: a self-paced loop: its one slot runs, the task stays on (the run's agent sets the next). */
  readonly loopMode?: "interval" | "self-paced" | null;
  /**
   * Harness 2026-12-23: a verification task (the nightly whole suite on main): its newest due slot
   * runs however late it is (the Mac asleep or off at 03:00 skipped two nights in a week), and the
   * daily cap never skips it (it skips itself when main has not moved). Its older slots are missed.
   */
  readonly alwaysCatchUp?: boolean;
}

export interface DueRow {
  readonly scheduledFor: number;
  readonly trigger: ScheduledRunTrigger;
  readonly status: Extract<ScheduledRunStatus, "claimed" | "skipped-overlap" | "skipped-cap" | "missed">;
}

export interface DuePlan {
  /** Oldest first; the last one is the slot that runs (or is skipped). */
  readonly rows: ReadonlyArray<DueRow>;
  readonly nextRunAt: number | null;
  /** A one-time task (or an unreadable cron) turns itself off. */
  readonly disable: boolean;
}

/** The first slot of a task after `afterMs` (null: none, or the task is not scheduled). */
export const firstSlotAfter = (t: Pick<DueTask, "trigger" | "cron" | "runAt" | "timezone">, afterMs: number): number | null => {
  if (t.trigger === "once") return t.runAt;
  if (t.trigger !== "cron" || t.cron === null) return null;
  const parsed = parseCron(t.cron);
  if (!parsed.ok) return null;
  return nextRuns(parsed.spec, t.timezone, afterMs, 1)[0] ?? null;
};

/** The next `n` slots (empty for manual, off or spent tasks). */
export const upcomingSlots = (t: DueTask, nowMs: number, n: number): ReadonlyArray<number> => {
  if (!t.enabled || t.nextRunAt === null) return [];
  if (t.trigger === "once") return [t.nextRunAt];
  if (t.trigger !== "cron" || t.cron === null) return [];
  const parsed = parseCron(t.cron);
  if (!parsed.ok) return [];
  const first = t.nextRunAt;
  return [first, ...nextRuns(parsed.spec, t.timezone, Math.max(first, nowMs), n - 1)].slice(0, n);
};

/**
 * What a tick at `nowMs` writes for the task, or null when it is not due. `active`: a run of it
 * still goes. `startedLastDay`: its runs claimed in the last 24 h (the daily cap counts them).
 */
export const planDue = (
  t: DueTask,
  nowMs: number,
  state: { readonly active: boolean; readonly startedLastDay: number },
): DuePlan | null => {
  if (!t.enabled || t.nextRunAt === null || t.nextRunAt > nowMs) return null;
  let slots: ReadonlyArray<number>;
  let nextRunAt: number | null;
  let disable = false;
  if (t.trigger === "cron" && t.cron !== null) {
    const parsed = parseCron(t.cron);
    if (!parsed.ok) return { rows: [], nextRunAt: null, disable: true };
    const floor = nowMs - MISSED_LOOKBACK_MS;
    const tail =
      t.nextRunAt >= floor
        ? [t.nextRunAt, ...nextRuns(parsed.spec, t.timezone, t.nextRunAt, SLOTS_MAX, nowMs)]
        : nextRuns(parsed.spec, t.timezone, floor, SLOTS_MAX, nowMs);
    // A task whose stored slot no longer fits its cron (edited meanwhile) still runs that one slot.
    slots = tail.length === 0 ? [t.nextRunAt] : tail;
    nextRunAt = nextRuns(parsed.spec, t.timezone, nowMs, 1)[0] ?? null;
  } else if (t.loopMode === "self-paced") {
    // The next slot is set when the run ends (the agent's `board_loop_next`, else the default).
    slots = [t.nextRunAt];
    nextRunAt = null;
  } else {
    // `once` (or anything else with a slot): that slot, then off.
    slots = [t.nextRunAt];
    nextRunAt = null;
    disable = true;
  }
  const newest = slots[slots.length - 1] as number;
  const older = slots.slice(0, -1).slice(-MISSED_ROWS_MAX);
  const rows: DueRow[] = older.map((scheduledFor) => ({ scheduledFor, trigger: "schedule", status: "missed" }));
  const late = nowMs - newest;
  const verifies = t.alwaysCatchUp === true;
  if (late > SCHEDULE_MAX_LATENESS_MS && !verifies) {
    rows.push({ scheduledFor: newest, trigger: "schedule", status: "missed" });
  } else {
    const trigger: ScheduledRunTrigger = late > SCHEDULE_CATCH_UP_AFTER_MS ? "catch-up" : "schedule";
    const capped = !verifies && state.startedLastDay >= t.dailyCap;
    const status = state.active ? "skipped-overlap" : capped ? "skipped-cap" : "claimed";
    rows.push({ scheduledFor: newest, trigger, status });
  }
  return { rows, nextRunAt, disable };
};
