import { type DayString, InvalidTimeZone, USAGE_DAYS, addDays, dayStartMs } from "@aftermath/contracts";
import { Effect } from "effect";

/*
 * Local calendar days of an IANA zone as Unix-millisecond ranges. The day math (`dayStartMs`,
 * `addDays`, `localDay`) lives in `@aftermath/contracts` `zoned-days.ts`, shared with the
 * renderer so both agree on where a day starts.
 */

export { addDays, dayStartMs };

const LAST_7_DAYS = 7;
const LAST_30_DAYS = 30;

/** Fails `InvalidTimeZone` when this runtime does not know `tz`. */
export const assertTimeZone = (tz: string): Effect.Effect<string, InvalidTimeZone> =>
  Effect.try({
    try: () => {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      return tz;
    },
    catch: () => new InvalidTimeZone({ timeZone: tz }),
  });

export interface DayWindow {
  readonly day: DayString;
  readonly startMs: number;
  readonly endMs: number;
}

export interface UsageWindows {
  /** `USAGE_DAYS` of them, oldest first, the last one `endDay`. */
  readonly days: ReadonlyArray<DayWindow>;
  readonly todayStart: number;
  readonly last7Start: number;
  readonly last30Start: number;
  /** The start of the day after `endDay`. */
  readonly endMs: number;
}

export const windows = (tz: string, endDay: DayString): UsageWindows => {
  const starts: number[] = [];
  const names: DayString[] = [];
  for (let i = USAGE_DAYS - 1; i >= -1; i -= 1) {
    const day = addDays(endDay, -i) as DayString;
    names.push(day);
    starts.push(dayStartMs(tz, day));
  }
  const days: DayWindow[] = [];
  for (let i = 0; i < USAGE_DAYS; i += 1) {
    days.push({ day: names[i] as DayString, startMs: starts[i] as number, endMs: starts[i + 1] as number });
  }
  const endMs = starts[USAGE_DAYS] as number;
  return {
    days,
    todayStart: dayStartMs(tz, endDay),
    last7Start: dayStartMs(tz, addDays(endDay, -(LAST_7_DAYS - 1))),
    last30Start: dayStartMs(tz, addDays(endDay, -(LAST_30_DAYS - 1))),
    endMs,
  };
};
