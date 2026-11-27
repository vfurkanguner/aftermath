/*
 * Local calendar days of an IANA zone, shared by the server (day buckets) and the renderer
 * (its `endDay` and the midnight re-subscribe): one implementation, so both sides agree on
 * where a day starts. Pure `Intl`, browser-safe. A day is [its first instant, the next day's
 * first instant): 23 or 25 hours across a DST change, and a midnight that DST skips starts at
 * the first instant that exists. Callers pass a zone this runtime knows (`Intl` throws otherwise).
 */

const HOUR_MS = 3_600_000;
/** Offsets change in whole quarter hours: the step that finds a day's first instant. */
const QUARTER_HOUR_MS = 900_000;
/** Zones cached; a zone can be client input (any letter case), so the cache is capped. */
const FORMATTER_CACHE_MAX = 32;
/** More than any real offset jump: a day whose start is not found within this is a defect. */
const MAX_FORWARD_STEPS = 48;
const MAX_BACK_STEPS = MAX_FORWARD_STEPS * (HOUR_MS / QUARTER_HOUR_MS);
const MS_PER_SECOND = 1000;

const formatters = new Map<string, Intl.DateTimeFormat>();

/** One cached formatter per zone (construction is the slow part), keyed case-insensitively. */
const formatterFor = (tz: string): Intl.DateTimeFormat => {
  const key = tz.toLowerCase();
  const cached = formatters.get(key);
  if (cached !== undefined) return cached;
  if (formatters.size >= FORMATTER_CACHE_MAX) formatters.clear();
  const made = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  formatters.set(key, made);
  return made;
};

interface Wall {
  readonly y: number;
  readonly m: number;
  readonly d: number;
  readonly h: number;
  readonly min: number;
  readonly s: number;
}

const wallTime = (tz: string, instant: number): Wall => {
  const parts: Record<string, number> = {};
  for (const p of formatterFor(tz).formatToParts(instant)) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return {
    y: parts.year ?? 0,
    m: parts.month ?? 0,
    d: parts.day ?? 0,
    h: parts.hour ?? 0,
    min: parts.minute ?? 0,
    s: parts.second ?? 0,
  };
};

/** Local wall time minus the instant, in ms (whole seconds; sub-second parts cancel out). */
const offsetMs = (tz: string, instant: number): number => {
  const w = wallTime(tz, instant);
  const wallAsUtc = Date.UTC(w.y, w.m - 1, w.d, w.h, w.min, w.s);
  return wallAsUtc - (instant - (((instant % MS_PER_SECOND) + MS_PER_SECOND) % MS_PER_SECOND));
};

const pad = (n: number, width: number) => String(n).padStart(width, "0");

const toDay = (y: number, m: number, d: number): string => `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`;

const parseDay = (day: string): readonly [number, number, number] => {
  const [y, m, d] = day.split("-").map(Number);
  return [y ?? 0, m ?? 0, d ?? 0];
};

/** The local calendar day (`YYYY-MM-DD`) of `instant` in `tz`. */
export const localDay = (tz: string, instant: number): string => {
  const w = wallTime(tz, instant);
  return toDay(w.y, w.m, w.d);
};

/** Calendar arithmetic: `day` plus `n` days. */
export const addDays = (day: string, n: number): string => {
  const [y, m, d] = parseDay(day);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return toDay(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
};

/** The first instant whose local date in `tz` is `day`. */
export const dayStartMs = (tz: string, day: string): number => {
  const [y, m, d] = parseDay(day);
  const guess = Date.UTC(y, m - 1, d);
  const off1 = offsetMs(tz, guess);
  let t = guess - off1;
  const off2 = offsetMs(tz, t);
  if (off2 !== off1) t = guess - off2;
  // A multi-hour fall-back at midnight repeats the day's first hours: `t` may be a later
  // occurrence of midnight. Step back while the earlier instant is still on `day`.
  for (let step = 0; localDay(tz, t - QUARTER_HOUR_MS) === day && step < MAX_BACK_STEPS; step += 1) {
    t -= QUARTER_HOUR_MS;
  }
  // Midnight skipped by DST: the day starts at the first hour that exists.
  for (let step = 0; localDay(tz, t) < day && step < MAX_FORWARD_STEPS; step += 1) t += HOUR_MS;
  return t;
};
