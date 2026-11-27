import type { UsageRange, UsageSummary } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { onConnected } from "./connection";

/*
 * The Usage panel's live summary: one `WatchUsage` stream while the panel is mounted (there is
 * only one Usage panel), and one timer that re-subscribes at the owner's local midnight so
 * "today" rolls over without a reload. The server pushes; nothing here polls.
 */

export type UsageState = "loading" | "ready" | "stale";

export interface UsageView {
  readonly summary: UsageSummary | null;
  readonly state: UsageState;
}

const MS_PER_DAY = 86_400_000;
/** A midnight timer fires this long after the computed instant, so the new day has begun. */
const MIDNIGHT_SLACK_MS = 50;
/** The longest delay `setTimeout` keeps (2^31 − 1 ms); a day is far below it. */
const MAX_TIMEOUT_MS = 2_147_483_647;

let subscriptions = 0;
let timers = 0;

/** Diagnostics, counts only. */
export const usageDiagnostics = (): { subscriptions: number; timers: number } => ({
  subscriptions,
  timers,
});

/** The renderer's IANA zone, read fresh at each (re)subscribe. */
export const currentTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

const dayFormats = new Map<string, Intl.DateTimeFormat>();
const clockFormats = new Map<string, Intl.DateTimeFormat>();

const cached = (
  cache: Map<string, Intl.DateTimeFormat>,
  timeZone: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat => {
  let f = cache.get(timeZone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat("en-US", { ...options, timeZone });
    cache.set(timeZone, f);
  }
  return f;
};

const partsOf = (f: Intl.DateTimeFormat, ms: number): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const p of f.formatToParts(ms)) if (p.type !== "literal") out[p.type] = Number(p.value);
  return out;
};

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** The calendar day of `ms` in `timeZone`, `YYYY-MM-DD`. */
export const localDay = (ms: number, timeZone: string): string => {
  const p = partsOf(
    cached(dayFormats, timeZone, { year: "numeric", month: "2-digit", day: "2-digit" }),
    ms,
  );
  return `${p.year}-${pad2(p.month ?? 1)}-${pad2(p.day ?? 1)}`;
};

/** `timeZone`'s offset from UTC at instant `ms`, in ms (wall clock − UTC). */
const zoneOffsetMs = (ms: number, timeZone: string): number => {
  const p = partsOf(
    cached(clockFormats, timeZone, {
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      hourCycle: "h23",
    }),
    ms,
  );
  const wall = Date.UTC(p.year ?? 1970, (p.month ?? 1) - 1, p.day ?? 1, p.hour, p.minute, p.second);
  return wall - Math.floor(ms / 1000) * 1000;
};

/** The first instant of `day` in `timeZone` (DST included: two passes settle the offset). */
const dayStartMs = (day: string, timeZone: string): number => {
  const [y, m, d] = day.split("-").map(Number);
  const wall = Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1);
  const first = wall - zoneOffsetMs(wall, timeZone);
  return wall - zoneOffsetMs(first, timeZone);
};

/** Milliseconds from `now` until the next local midnight in `timeZone`. */
const msUntilMidnight = (now: number, timeZone: string): number => {
  const today = localDay(now, timeZone);
  const [y, m, d] = today.split("-").map(Number);
  const tomorrow = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + 1)).toISOString().slice(0, 10);
  const next = dayStartMs(tomorrow, timeZone);
  // A zone whose offset math lands at or before now still waits for a day boundary.
  const delay = next > now ? next - now : MS_PER_DAY;
  return Math.min(delay + MIDNIGHT_SLACK_MS, MAX_TIMEOUT_MS);
};

const LOADING: UsageView = { summary: null, state: "loading" };

/** A dropped stream keeps the last summary, marked stale until the next emit. */
const toStale = (v: UsageView): UsageView =>
  v.summary === null || v.state === "stale" ? v : { summary: v.summary, state: "stale" };

/**
 * The live summary for `range`. Re-subscribes on every (re)connect, on a range change and at
 * local midnight; the zone and `endDay` are read at each subscribe. A summary of another range
 * (a range just switched) reads as `loading` until the new one arrives.
 */
export const useUsageSummary = (range: UsageRange): UsageView => {
  const [view, setView] = useState<UsageView>(LOADING);
  const [day, setDay] = useState(0);

  useEffect(() => {
    let live = true;
    const dispose = onConnected((client) => {
      const timeZone = currentTimeZone();
      const endDay = localDay(Date.now(), timeZone);
      return Stream.runForEach(client.WatchUsage({ timeZone, endDay, range }), (summary) =>
        Effect.sync(() => {
          if (live) setView({ summary, state: "ready" });
        }),
      ).pipe(
        // A drop interrupts the stream; an error or an end leaves it too. Not our own dispose.
        Effect.onExit(() =>
          Effect.sync(() => {
            if (live) setView(toStale);
          }),
        ),
      );
    });
    subscriptions += 1;
    const timer = setTimeout(() => setDay((n) => n + 1), msUntilMidnight(Date.now(), currentTimeZone()));
    timers += 1;
    return () => {
      live = false;
      dispose();
      subscriptions -= 1;
      clearTimeout(timer);
      timers -= 1;
    };
  }, [range, day]);

  if (view.summary !== null && view.summary.range !== range && view.state === "ready") {
    return { summary: view.summary, state: "loading" };
  }
  return view;
};

const timeOfDay = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });
const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
/** `h:mm a, MMM d` in the owner's zone: `3:05 PM, Nov 27`. */
export const formatResetTime = (ms: number): string => `${timeOfDay.format(ms)}, ${monthDay.format(ms)}`;
