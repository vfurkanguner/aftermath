import { type PlanLimits, type UsageRange, type UsageSummary, addDays, dayStartMs, localDay } from "@aftermath/contracts";
import { Cause, Effect, Exit, Stream } from "effect";
import { useCallback, useEffect, useState } from "react";
import { call, onConnected } from "./connection";

/*
 * The Usage panel's live summary: one `WatchUsage` stream while the panel is mounted (there is
 * only one Usage panel), and one timer that re-subscribes at the owner's local midnight so
 * "today" rolls over without a reload. The day math is the server's own (`@aftermath/contracts`
 * `zoned-days.ts`), so both sides agree on where a day starts. The server pushes; nothing here
 * polls.
 */

export type UsageState = "loading" | "ready" | "stale";

export interface UsageView {
  readonly summary: UsageSummary | null;
  readonly state: UsageState;
  /** The stream failed (a server answer, not a drop) before any summary arrived. */
  readonly failed: boolean;
  /** The account filter the summary was subscribed with (`null`: every account). */
  readonly accountId: string | null;
}

/** A midnight timer fires this long after the computed instant, so the new day has begun. */
const MIDNIGHT_SLACK_MS = 50;
/** When the computed start is not ahead of now (a defect), look again this soon, not in a day. */
const MIDNIGHT_RETRY_MS = 60_000;
/**
 * The midnight timer never waits longer than this: `setTimeout` runs on a clock that stops
 * while macOS sleeps, so a long wait would fire hours late after a sleep that kept the window
 * visible (no `visibilitychange`, no `focus`). Each wake-up compares the wall-clock day.
 */
const DAY_CHECK_MAX_MS = 60_000;
/** How often relative times ("as of …", a reset that has passed) are refreshed while shown. */
const NOW_TICK_MS = 60_000;

let subscriptions = 0;
let timers = 0;
let tickers = 0;

/**
 * Diagnostics, counts only: live `WatchUsage` subscriptions, midnight timers, and the minute
 * tickers that refresh relative times while the panel is visible.
 */
export const usageDiagnostics = (): { subscriptions: number; timers: number; tickers: number } => ({
  subscriptions,
  timers,
  tickers,
});

/** The renderer's IANA zone, read fresh at each (re)subscribe. */
export const currentTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Milliseconds from `now` until the next local midnight in `timeZone` (DST included). */
const msUntilMidnight = (now: number, timeZone: string): number => {
  const next = dayStartMs(timeZone, addDays(localDay(timeZone, now), 1));
  return next > now ? next - now + MIDNIGHT_SLACK_MS : MIDNIGHT_RETRY_MS;
};

const LOADING: UsageView = { summary: null, state: "loading", failed: false, accountId: null };

/** A dropped stream keeps the last summary, marked stale until the next emit. */
const toStale = (v: UsageView): UsageView =>
  v.summary === null || v.state === "stale" ? v : { summary: v.summary, state: "stale", failed: false, accountId: v.accountId };

/** A failed stream: stale with what it had; with nothing yet, an error the panel can retry. */
const toFailed = (v: UsageView): UsageView =>
  v.summary === null ? { summary: null, state: "stale", failed: true, accountId: v.accountId } : toStale(v);

/**
 * The live summary for `range`. Re-subscribes on every (re)connect, on a range change, at local
 * midnight, on `retry`, and on a new local day noticed on wake: the page becoming visible, the
 * window gaining focus, or the day timer (at most `DAY_CHECK_MAX_MS` apart, so a sleep with the
 * window visible is caught within a minute of waking). The zone and `endDay` are read at each
 * subscribe. A summary of
 * another range (a range just switched) reads as `loading` until the new one arrives.
 */
export const useUsageSummary = (
  range: UsageRange,
  accountId: string | null = null,
): UsageView & { retry: () => void } => {
  const [view, setView] = useState<UsageView>(LOADING);
  const [epoch, setEpoch] = useState(0);
  const retry = useCallback(() => {
    setView((v) => (v.failed ? LOADING : v));
    setEpoch((n) => n + 1);
  }, []);

  useEffect(() => {
    let live = true;
    let subscribedDay: string | null = null;
    const dispose = onConnected((client) => {
      const timeZone = currentTimeZone();
      const endDay = localDay(timeZone, Date.now());
      subscribedDay = endDay;
      return Stream.runForEach(client.WatchUsage({ timeZone, endDay, range, ...(accountId === null ? {} : { accountId }) }), (summary) =>
        Effect.sync(() => {
          if (live) setView({ summary, state: "ready", failed: false, accountId });
        }),
      ).pipe(
        // A drop interrupts the stream; an error or an end leaves it too. Not our own dispose.
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (!live) return;
            const failed = Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause);
            const fallback = failed ? toFailed : toStale;
            // A summary of another filter is never shown as this filter's stale one.
            setView((v) => fallback(v.accountId === accountId ? v : { ...LOADING, accountId }));
          }),
        ),
      );
    });
    subscriptions += 1;
    const newDay = (): boolean =>
      subscribedDay !== null && localDay(currentTimeZone(), Date.now()) !== subscribedDay;
    // One timer, re-armed: at midnight, or sooner (`DAY_CHECK_MAX_MS`) to compare the day.
    let timer: ReturnType<typeof setTimeout>;
    const arm = (): void => {
      timer = setTimeout(
        () => {
          if (newDay()) setEpoch((n) => n + 1);
          else arm();
        },
        Math.min(msUntilMidnight(Date.now(), currentTimeZone()), DAY_CHECK_MAX_MS),
      );
    };
    arm();
    timers += 1;
    const onWake = (): void => {
      if (document.visibilityState !== "visible") return;
      if (newDay()) setEpoch((n) => n + 1);
    };
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
    return () => {
      live = false;
      dispose();
      subscriptions -= 1;
      clearTimeout(timer);
      timers -= 1;
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
    };
  }, [range, accountId, epoch]);

  if (
    view.summary !== null &&
    (view.summary.range !== range || view.accountId !== accountId) &&
    view.state === "ready"
  ) {
    return { summary: view.summary, state: "loading", failed: false, accountId: view.accountId, retry };
  }
  return { ...view, retry };
};

/**
 * `Date.now()`, refreshed once a minute while `enabled` (the panel is visible and shows
 * something relative). One interval at most; none while hidden or closed.
 */
export const useMinuteNow = (enabled: boolean): number => {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), NOW_TICK_MS);
    tickers += 1;
    return () => {
      clearInterval(id);
      tickers -= 1;
    };
  }, [enabled]);
  return now;
};

let planSubscriptions = 0;

/** Diagnostics, a count only: live `WatchPlanLimits` streams (the sidebar's Usage chip). */
export const planLimitsDiagnostics = (): { subscriptions: number } => ({ subscriptions: planSubscriptions });

/**
 * UI 3: every account's plan windows and extra usage, live (`WatchPlanLimits`): light, no usage
 * totals, so the always-visible sidebar can hold it. `null` until the first emit, and for a caller
 * the server refuses (another person's device): the chip then stays hidden.
 */
export const usePlanLimits = (): PlanLimits | null => {
  const [limits, setLimits] = useState<PlanLimits | null>(null);
  useEffect(() => {
    let live = true;
    const dispose = onConnected((client) =>
      Stream.runForEach(client.WatchPlanLimits({}), (next) =>
        Effect.sync(() => {
          if (live) setLimits(next);
        }),
      ).pipe(Effect.ignore),
    );
    planSubscriptions += 1;
    return () => {
      live = false;
      dispose();
      planSubscriptions -= 1;
    };
  }, []);
  return limits;
};

/** UI 3: "Check now": the account's plan limits without a turn; the watchers then update. */
export const checkPlanUsage = (accountId: string) => call((c) => c.CheckPlanUsage({ accountId }));

const timeOfDay = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
/** `h:mm a, MMM d` in the owner's zone: `3:05 PM, Nov 27`. */
export const formatResetTime = (ms: number): string => `${timeOfDay.format(ms)}, ${monthDay.format(ms)}`;
