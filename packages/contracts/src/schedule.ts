/*
 * Scheduled tasks (spec 2026-12-06-scheduled-tasks-design.md §3): the schedule maths, shared by the
 * server (when a task is due) and the form (the next 3 runs as the owner types). Pure; no
 * dependency. A cron is 5 fields (minute hour day-of-month month day-of-week) read on the wall
 * clock of an IANA time zone. A wall time a DST jump skips is skipped; one that repeats runs once.
 */

export interface CronSpec {
  /** The text as given (trimmed, single-spaced). */
  readonly source: string;
  readonly minutes: ReadonlyArray<number>;
  readonly hours: ReadonlyArray<number>;
  readonly doms: ReadonlyArray<number>;
  readonly months: ReadonlyArray<number>;
  /** 0 = Sunday … 6 = Saturday (7 is read as 0). */
  readonly dows: ReadonlyArray<number>;
  /** The day-of-month field was `*` (cron's rule: two restricted day fields match either). */
  readonly domStar: boolean;
  readonly dowStar: boolean;
}

export type CronResult = { readonly ok: true; readonly spec: CronSpec } | { readonly ok: false; readonly error: string };

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DOW_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const MACROS: Readonly<Record<string, string>> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

interface FieldDef {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly names?: ReadonlyArray<string>;
  /** The first name's value (months: 1). */
  readonly nameBase?: number;
}

const FIELDS: ReadonlyArray<FieldDef> = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTH_NAMES, nameBase: 1 },
  { name: "day of week", min: 0, max: 7, names: DOW_NAMES, nameBase: 0 },
];

const valueOf = (raw: string, f: FieldDef): number | null => {
  if (/^\d+$/.test(raw)) return Number(raw);
  const i = f.names?.indexOf(raw.toLowerCase()) ?? -1;
  return i < 0 ? null : i + (f.nameBase ?? 0);
};

const parseField = (text: string, f: FieldDef): ReadonlyArray<number> | string => {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^([^/]+)(?:\/(\d+))?$/.exec(part);
    if (m === null) return `Could not read the ${f.name} field "${text}".`;
    const range = m[1] as string;
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (step < 1) return `The ${f.name} step must be at least 1.`;
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = f.min;
      hi = f.name === "day of week" ? 6 : f.max;
    } else {
      const bounds = range.split("-");
      if (bounds.length > 2) return `Could not read the ${f.name} field "${text}".`;
      const a = valueOf(bounds[0] as string, f);
      const b = bounds.length === 2 ? valueOf(bounds[1] as string, f) : m[2] === undefined ? a : f.max;
      if (a === null || b === null) return `Could not read the ${f.name} field "${text}".`;
      lo = a;
      hi = b;
    }
    if (lo < f.min || hi > f.max || lo > hi) return `The ${f.name} must be ${f.min}–${f.max}.`;
    for (let v = lo; v <= hi; v += step) out.add(f.name === "day of week" && v === 7 ? 0 : v);
  }
  return [...out].sort((a, b) => a - b);
};

/** Reads a 5-field cron (or an `@daily`-style macro). */
export const parseCron = (text: string): CronResult => {
  const trimmed = text.trim().replace(/\s+/g, " ");
  const expanded = MACROS[trimmed.toLowerCase()] ?? trimmed;
  const parts = expanded.split(" ");
  if (parts.length !== 5) return { ok: false, error: "A cron has 5 fields: minute hour day month weekday." };
  const values: Array<ReadonlyArray<number>> = [];
  for (let i = 0; i < 5; i++) {
    const v = parseField(parts[i] as string, FIELDS[i] as FieldDef);
    if (typeof v === "string") return { ok: false, error: v };
    values.push(v);
  }
  const [minutes, hours, doms, months, dows] = values as [number[], number[], number[], number[], number[]];
  return {
    ok: true,
    spec: {
      source: expanded,
      minutes,
      hours,
      doms,
      months,
      dows,
      domStar: (parts[2] as string).startsWith("*"),
      dowStar: (parts[4] as string).startsWith("*"),
    },
  };
};

// ── Time zones ────────────────────────────────────────────────────────────────────────────────

interface Wall {
  readonly y: number;
  readonly mo: number;
  readonly d: number;
  readonly h: number;
  readonly mi: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const formatterFor = (tz: string): Intl.DateTimeFormat => {
  let f = formatters.get(tz);
  if (f === undefined) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
    formatters.set(tz, f);
  }
  return f;
};

/** True when `tz` is an IANA zone this runtime knows. */
export const isTimeZone = (tz: string): boolean => {
  try {
    formatterFor(tz);
    return true;
  } catch {
    return false;
  }
};

/** The wall clock of `ms` in `tz`. */
export const wallIn = (ms: number, tz: string): Wall => {
  const parts = formatterFor(tz).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return { y: get("year"), mo: get("month"), d: get("day"), h: get("hour") % 24, mi: get("minute") };
};

const MINUTE = 60_000;
const DAY = 86_400_000;

const offsetAt = (ms: number, tz: string): number => {
  const floored = Math.floor(ms / MINUTE) * MINUTE;
  const w = wallIn(floored, tz);
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi) - floored;
};

const sameWall = (a: Wall, b: Wall) => a.y === b.y && a.mo === b.mo && a.d === b.d && a.h === b.h && a.mi === b.mi;

/**
 * The instant a wall time in `tz` names: the first one when it repeats (a DST fall-back), null when
 * it does not exist (a DST jump skips it).
 */
export const zonedWallToInstant = (wall: Wall, tz: string): number | null => {
  const guess = Date.UTC(wall.y, wall.mo - 1, wall.d, wall.h, wall.mi);
  const offsets = new Set([offsetAt(guess - DAY, tz), offsetAt(guess, tz), offsetAt(guess + DAY, tz)]);
  let best: number | null = null;
  for (const o of offsets) {
    const candidate = guess - o;
    if (sameWall(wallIn(candidate, tz), wall) && (best === null || candidate < best)) best = candidate;
  }
  return best;
};

/** `2026-12-24T18:00` (a `datetime-local` value) in `tz`; null when unreadable or skipped by DST. */
export const localDateTimeToInstant = (value: string, tz: string): number | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (m === null) return null;
  return zonedWallToInstant({ y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]), h: Number(m[4]), mi: Number(m[5]) }, tz);
};

/** `ms` as a `datetime-local` value in `tz`. */
export const instantToLocalDateTime = (ms: number, tz: string): string => {
  const w = wallIn(ms, tz);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${w.y}-${p(w.mo)}-${p(w.d)}T${p(w.h)}:${p(w.mi)}`;
};

const dayMatches = (spec: CronSpec, y: number, mo: number, d: number): boolean => {
  if (!spec.months.includes(mo)) return false;
  const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  const domOk = spec.doms.includes(d);
  const dowOk = spec.dows.includes(dow);
  if (spec.domStar || spec.dowStar) return domOk && dowOk;
  return domOk || dowOk;
};

/** How far ahead a search looks (a Feb 29 on a given weekday can be years away). */
const SEARCH_DAYS = 366 * 8;

/**
 * The runs of `spec` in `tz` after `afterMs` (strictly), oldest first: at most `limit`, and none
 * past `untilMs` when given.
 */
export const nextRuns = (
  spec: CronSpec,
  tz: string,
  afterMs: number,
  limit: number,
  untilMs?: number,
): ReadonlyArray<number> => {
  const out: number[] = [];
  if (limit <= 0) return out;
  const start = wallIn(afterMs, tz);
  const startDay = Date.UTC(start.y, start.mo - 1, start.d);
  for (let i = 0; i < SEARCH_DAYS; i++) {
    const day = new Date(startDay + i * DAY);
    const y = day.getUTCFullYear();
    const mo = day.getUTCMonth() + 1;
    const d = day.getUTCDate();
    // A day starts at least 14 h before its UTC midnight in any zone: past `untilMs`, stop.
    if (untilMs !== undefined && Date.UTC(y, mo - 1, d) - 14 * 3_600_000 > untilMs) break;
    if (!dayMatches(spec, y, mo, d)) continue;
    for (const h of spec.hours) {
      if (i === 0 && h < start.h) continue;
      for (const mi of spec.minutes) {
        const at = zonedWallToInstant({ y, mo, d, h, mi }, tz);
        if (at === null || at <= afterMs) continue;
        if (untilMs !== undefined && at > untilMs) return out;
        out.push(at);
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
};

/** The shortest gap between the next runs, in minutes (null with fewer than two). */
export const minIntervalMinutes = (spec: CronSpec, tz: string, fromMs: number): number | null => {
  const runs = nextRuns(spec, tz, fromMs, 60);
  let min: number | null = null;
  for (let i = 1; i < runs.length; i++) {
    const gap = ((runs[i] as number) - (runs[i - 1] as number)) / MINUTE;
    if (min === null || gap < min) min = gap;
  }
  return min;
};

/** Intervals under this many minutes get a warning in the form. */
export const SHORT_INTERVAL_MINUTES = 15;

// ── Words ─────────────────────────────────────────────────────────────────────────────────────

const pad2 = (n: number) => String(n).padStart(2, "0");
const DOW_WORDS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];

const listWords = (items: ReadonlyArray<string>): string =>
  items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

const isFull = (values: ReadonlyArray<number>, min: number, max: number) => values.length === max - min + 1;

/** A step list (`0,15,30,45`) as its step (15), else null. */
const stepOf = (values: ReadonlyArray<number>, max: number): number | null => {
  if (values.length < 2 || values[0] !== 0) return null;
  const step = (values[1] as number) - (values[0] as number);
  for (let i = 1; i < values.length; i++) if ((values[i] as number) - (values[i - 1] as number) !== step) return null;
  return (values[values.length - 1] as number) + step > max ? step : null;
};

/** The schedule in words ("Weekdays at 09:00"); a cron words cannot say plainly reads "Cron: …". */
export const describeCron = (spec: CronSpec): string => {
  const allHours = isFull(spec.hours, 0, 23);
  const anyDay = spec.domStar && spec.dowStar && isFull(spec.months, 1, 12);
  if (anyDay && allHours) {
    if (isFull(spec.minutes, 0, 59)) return "Every minute";
    const step = stepOf(spec.minutes, 59);
    if (step !== null) return `Every ${step} minutes`;
    if (spec.minutes.length === 1) return spec.minutes[0] === 0 ? "Every hour" : `Every hour at :${pad2(spec.minutes[0] as number)}`;
  }
  if (anyDay && spec.minutes.length === 1) {
    const step = stepOf(spec.hours, 23);
    if (step !== null) {
      const at = spec.minutes[0] === 0 ? "" : ` at :${pad2(spec.minutes[0] as number)}`;
      return `Every ${step} hours${at}`;
    }
  }
  if (spec.minutes.length !== 1 || spec.hours.length > 4 || !isFull(spec.months, 1, 12)) return `Cron: ${spec.source}`;
  const times = `at ${listWords(spec.hours.map((h) => `${pad2(h)}:${pad2(spec.minutes[0] as number)}`))}`;
  if (spec.domStar && spec.dowStar) return `Every day ${times}`;
  if (spec.domStar) {
    const d = spec.dows.join(",");
    if (d === "1,2,3,4,5") return `Weekdays ${times}`;
    if (d === "0,6") return `Weekends ${times}`;
    return `${listWords(spec.dows.map((x) => DOW_WORDS[x] as string))} ${times}`;
  }
  if (spec.dowStar) return `On day ${listWords(spec.doms.map(String))} of every month ${times}`;
  return `Cron: ${spec.source}`;
};

/** Lowercase with Turkish letters folded to ASCII (`hafta içi` → `hafta ici`). */
const fold = (text: string): string =>
  text
    .toLocaleLowerCase("tr-TR")
    .replace(/ı/g, "i")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[’`]/g, "'");

/** Day names, longest first (so `pazartesi` wins over `pazar`, `cumartesi` over `cuma`). */
const DAY_WORDS: ReadonlyArray<readonly [string, number]> = (
  [
    ["pazartesi", 1],
    ["cumartesi", 6],
    ["wednesday", 3],
    ["thursday", 4],
    ["saturday", 6],
    ["tuesday", 2],
    ["carsamba", 3],
    ["persembe", 4],
    ["monday", 1],
    ["friday", 5],
    ["sunday", 0],
    ["pazar", 0],
    ["sali", 2],
    ["cuma", 5],
    ["thurs", 4],
    ["tues", 2],
    ["mon", 1],
    ["tue", 2],
    ["wed", 3],
    ["thu", 4],
    ["fri", 5],
    ["sat", 6],
    ["sun", 0],
  ] as const
).slice();

/** Words that carry no meaning of their own here (EN and TR fillers, suffixes). */
const FILLER = new Set([
  "every", "each", "on", "at", "the", "and", "of", "in", "a", "an", "day", "days", "s", "from", "to", "through",
  "her", "saat", "gunu", "gunleri", "gun", "de", "da", "te", "ta", "ve", "ile", "leri", "lari", "i", "inde", "unda", "ünde", "nda", "nde",
  "inci", "uncu", "ncu", "nci", "ayin", "ayda", "month", "months", "monthly", "of", "st", "nd", "rd", "th", "ci", "si", "e", "a", "er", "ar",
  "pm", "am", "o'clock", "oclock",
]);

export type ParsedSchedule =
  | { readonly ok: true; readonly cron: string; readonly spec: CronSpec; readonly words: string }
  | { readonly ok: false; readonly error: string };

const ok = (cron: string): ParsedSchedule => {
  const r = parseCron(cron);
  return r.ok ? { ok: true, cron: r.spec.source, spec: r.spec, words: describeCron(r.spec) } : { ok: false, error: r.error };
};

const CRON_SHAPE = /^[\d*/,\-a-z]+(\s+[\d*/,\-a-z]+){4}$/i;

/**
 * A repeating schedule typed in plain words, English or Turkish ("every weekday at 9", "hafta içi
 * her gün 09:00", "every 15 minutes", "her pazartesi 10:00", "her ayın 1'i 09:00"), or a cron.
 * A word it does not know is an error, never a guess.
 */
export const parseSchedule = (input: string): ParsedSchedule => {
  const raw = input.trim();
  if (raw === "") return { ok: false, error: "Type when it should run, e.g. “every weekday at 9:00”." };
  if (raw.startsWith("@") || (CRON_SHAPE.test(raw) && /[*\d]/.test(raw.split(/\s+/)[0] as string))) return ok(raw);
  let text = ` ${fold(raw).replace(/[,;]/g, " ")} `;

  // Intervals.
  const every = (re: RegExp) => re.exec(text);
  const minuteN = every(/ (?:every|her) (\d+) ?(?:minutes?|mins?|m|dakika(?:da)?(?: bir)?|dk(?:da)?)\s*$/) ?? every(/^ ?(\d+) (?:dakikada|dakika) bir\s*$/);
  if (minuteN !== null) {
    const n = Number(minuteN[1]);
    if (n < 1 || n > 59) return { ok: false, error: "Minutes must be 1–59." };
    return ok(`*/${n} * * * *`);
  }
  if (/^ (?:every minute|her dakika) $/.test(text)) return ok("* * * * *");
  const hourN = every(/ (?:every|her) (\d+) ?(?:hours?|hrs?|h|saatte(?: bir)?|saat)\s*$/) ?? every(/^ ?(\d+) saatte bir\s*$/);
  if (hourN !== null) {
    const n = Number(hourN[1]);
    if (n < 1 || n > 23) return { ok: false, error: "Hours must be 1–23." };
    return ok(`0 */${n} * * *`);
  }
  if (/^ (?:every hour|hourly|her saat|saatte bir|saat basi|her saat basi) $/.test(text)) return ok("0 * * * *");

  // A time of day.
  let hours: number[] = [];
  let minute: number | null = null;
  const addTime = (h: number, m: number): string | null => {
    if (h > 23 || m > 59) return "Times must be 00:00–23:59.";
    if (minute !== null && minute !== m) return "Several times in one schedule must share their minutes (09:00 and 17:00).";
    minute = m;
    if (!hours.includes(h)) hours.push(h);
    return null;
  };
  const timeRe = / (?:saat )?(\d{1,2})(?:[:.](\d{2}))? ?(am|pm|'?(?:da|de|te|ta|'?d[ae]))?(?= )/g;
  const consumed: Array<[number, number]> = [];
  // Only numbers that look like times: with minutes, am/pm, a Turkish suffix, or after at/saat.
  for (const m of text.matchAll(timeRe)) {
    const before = text.slice(0, m.index + 1);
    const hasMinutes = m[2] !== undefined;
    const suffix = m[3];
    const cue = /(?:at|saat) $/.test(before) || / saat$/.test(before.trimEnd()) || m[0].includes("saat");
    const ordinalNext = /^(?:st|nd|rd|th|'?(?:i|si|inde|unda|nda|nde|ci|inci|uncu)) /.test(text.slice(m.index + m[0].length).trimStart() + " ");
    if (ordinalNext && !hasMinutes) continue;
    if (!hasMinutes && suffix === undefined && !cue) continue;
    let h = Number(m[1]);
    const mm = hasMinutes ? Number(m[2]) : 0;
    if (suffix === "pm" && h < 12) h += 12;
    if (suffix === "am" && h === 12) h = 0;
    const err = addTime(h, mm);
    if (err !== null) return { ok: false, error: err };
    consumed.push([m.index, m.index + m[0].length]);
  }
  for (const [a, b] of consumed.reverse()) text = `${text.slice(0, a)} ${text.slice(b)}`;
  const named: ReadonlyArray<readonly [RegExp, number]> = [
    [/ (?:noon|midday|oglen|ogle) /, 12],
    [/ (?:midnight|gece yarisi) /, 0],
  ];
  for (const [re, h] of named) {
    if (re.test(text)) {
      const err = addTime(h, 0);
      if (err !== null) return { ok: false, error: err };
      text = text.replace(re, " ");
    }
  }
  const softTime: ReadonlyArray<readonly [RegExp, number]> = [
    [/ (?:mornings?|sabah(?:lari)?) /, 9],
    [/ (?:evenings?|aksam(?:lari)?) /, 18],
  ];
  for (const [re, h] of softTime) {
    if (re.test(text)) {
      if (hours.length === 0) addTime(h, 0);
      text = text.replace(re, " ");
    }
  }

  // The days.
  let dow: string | null = null;
  let dom: string | null = null;
  const take = (re: RegExp): boolean => {
    if (!re.test(text)) return false;
    text = text.replace(re, " ");
    return true;
  };
  if (take(/ (?:weekdays?|work ?days?|business days?|hafta ?ici|is gunleri|mon ?- ?fri|monday (?:to|through|-) friday|pazartesi ?- ?cuma) /)) dow = "1-5";
  else if (take(/ (?:weekends?|hafta ?sonu|hafta ?sonlari) /)) dow = "0,6";
  if (dow === null) {
    const days = new Set<number>();
    let found = true;
    while (found) {
      found = false;
      for (const [word, n] of DAY_WORDS) {
        const re = new RegExp(` ${word}(?:s|day|leri|lari|ları|ları|ler|lar|'?[ydt][ae]|'?si|'?i)? `);
        if (re.test(text)) {
          days.add(n);
          text = text.replace(re, " ");
          found = true;
          break;
        }
      }
    }
    if (days.size > 0) dow = [...days].sort((a, b) => a - b).join(",");
  }
  const monthly = / (?:month|months|monthly|ayin|ayda|aylik|her ay) /.test(text);
  if (monthly) {
    const d = / (\d{1,2}) ?(?:st|nd|rd|th|'?(?:i|si|inde|unda|nda|nde|ci|inci|uncu|nci|ncu|'?[ydt][ae]))? /.exec(text);
    const n = d === null ? 1 : Number(d[1]);
    if (n < 1 || n > 31) return { ok: false, error: "The day of the month must be 1–31." };
    dom = String(n);
    if (d !== null) text = text.replace(d[0], " ");
    text = text.replace(/ (?:month|months|monthly|ayin|ayda|aylik|her ay) /g, " ");
  }
  const daily = take(/ (?:daily|every ?day|each day|her ?gun|gunluk|gunde bir) /);
  const weekly = take(/ (?:weekly|every week|haftalik|her hafta) /);
  if (weekly && dow === null) dow = "1";

  for (const word of text.split(/\s+/).filter((w) => w !== "")) {
    const bare = word.replace(/^'+|'+$/g, "");
    if (bare === "" || FILLER.has(bare) || /^'?(?:[ydt][ae]|i|si)$/.test(bare)) continue;
    return { ok: false, error: `Could not read “${bare}”. Try “every weekday at 9:00” or a cron.` };
  }
  if (hours.length === 0) {
    if (dow === null && dom === null && !daily && !weekly) {
      return { ok: false, error: "Say when it should run, e.g. “every day at 9:00”." };
    }
    addTime(9, 0);
  }
  hours = hours.sort((a, b) => a - b);
  return ok(`${minute ?? 0} ${hours.join(",")} ${dom ?? "*"} * ${dow ?? "*"}`);
};

/** The form's preset chips: a label and the words they fill in. */
export const SCHEDULE_PRESETS: ReadonlyArray<{ readonly label: string; readonly text: string }> = [
  { label: "Every morning", text: "every day at 9:00" },
  { label: "Weekdays 09:00", text: "every weekday at 9:00" },
  { label: "Mondays 10:00", text: "every monday at 10:00" },
  { label: "Every hour", text: "every hour" },
];
