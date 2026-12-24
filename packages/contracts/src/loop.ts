import { describeCron, parseCron, parseSchedule } from "./schedule.js";

/*
 * AFT-586: `/loop` in the composer. A chat repeats a prompt on its own, run by Aftermath's scheduler
 * (it outlives the agent's session and works for every agent). Claude Code's semantics:
 *
 * - `/loop <interval> <prompt>` (`10m`, `2h`, `1d`, `30s`), or plain words before or after the
 *   prompt (`every 15 minutes`, `her 10 dakikada bir`): the prompt runs on that schedule.
 * - `/loop <prompt>`: self-paced: after each run the agent picks when to run next (60 s – 1 h) or
 *   stops the loop (`board_loop_next`, `board_loop_stop`); none named: `LOOP_SELF_DEFAULT_S`.
 * - `/loop` alone: self-paced on the chat's current task (`LOOP_AUTONOMOUS_PROMPT`).
 *
 * Loops end after `LOOP_EXPIRY_MS`. The parser is shared: the composer shows what it read, the
 * server reads the text again and is the one that decides.
 */

export const LOOP_EXPIRY_MS = 30 * 86_400_000;
/** A self-paced loop's next run is 60 s – 1 h away; an agent that names none gets 20 min. */
export const LOOP_SELF_MIN_S = 60;
export const LOOP_SELF_MAX_S = 3_600;
export const LOOP_SELF_DEFAULT_S = 1_200;
export const LOOP_USAGE = "/loop [interval] <prompt> — e.g. /loop 10m check the board, /loop every 2 hours /review, /loop check the deploy (self-paced), /loop alone (keep at this thread's task)";
/** What a bare `/loop` runs each time. */
export const LOOP_AUTONOMOUS_PROMPT =
  "Continue this thread's current task on your own: check what has changed since your last look and act on it. If nothing needs doing, say so in one line.";
/** The tool server every loop turn gets (`mcp__aftermath-loop__board_loop_next`). */
export const LOOP_SERVER_NAME = "aftermath-loop";
export const LOOP_NEXT_TOOL = "board_loop_next";
export const LOOP_STOP_TOOL = "board_loop_stop";
/** The heading of a loop's chat notices (the transcript collapses consecutive "no change" ones). */
export const LOOP_NOTICE_PREFIX = "Loop";
export const LOOP_NO_CHANGE_MARK = "no change";

export type LoopCommand =
  | { readonly kind: "interval"; readonly cron: string; readonly words: string; readonly scheduleText: string; readonly prompt: string }
  | { readonly kind: "self"; readonly prompt: string | null }
  | { readonly kind: "invalid"; readonly error: string };

const usage = (): LoopCommand => ({ kind: "invalid", error: `Write what to run: ${LOOP_USAGE}` });

/** `10m`, `2h`, `1d`, `45s` as a cron, or why it cannot be one. */
export const intervalCron = (token: string): { readonly ok: true; readonly cron: string } | { readonly ok: false; readonly error: string } | null => {
  const m = /^(\d+)([smhd])$/i.exec(token);
  if (m === null) return null;
  const n = Number(m[1]);
  const unit = (m[2] as string).toLowerCase();
  if (n < 1) return { ok: false, error: "The interval must be at least 1." };
  let minutes = unit === "s" ? Math.ceil(n / 60) : unit === "m" ? n : unit === "h" ? n * 60 : n * 1440;
  if (minutes < 1) minutes = 1;
  if (minutes < 60) return { ok: true, cron: `*/${minutes} * * * *` };
  if (minutes % 1440 === 0) {
    const days = minutes / 1440;
    if (days > 31) return { ok: false, error: "At most 31 days." };
    return { ok: true, cron: days === 1 ? "0 0 * * *" : `0 0 */${days} * *` };
  }
  if (minutes % 60 !== 0) return { ok: false, error: `${token} is not whole hours; use minutes under 60, or whole hours.` };
  const hours = minutes / 60;
  if (hours > 23) return { ok: false, error: `${token} is not whole days; use 1–23 hours or whole days.` };
  return { ok: true, cron: `0 */${hours} * * *` };
};

/** Words that make a run of words a schedule, not part of the prompt ("check every PR" is not one). */
const SCHEDULE_CUE = /(?:^|\s)(?:every|each|her|hourly|daily|weekly|dakikada|saatte|weekdays?)(?=\s|$)/i;
const WORDS_MAX = 8;

/** A schedule's first word (so "bak her 10 dakikada bir" is the prompt "bak" + a schedule, never one schedule). */
const SCHEDULE_START = /^(?:every|each|her|hourly|daily|weekly|weekdays?|weekends?|hafta|\d+)$/i;

const scheduleOf = (words: ReadonlyArray<string>): { readonly cron: string; readonly words: string } | null => {
  const text = words.join(" ");
  if (!SCHEDULE_START.test(words[0] ?? "") || !SCHEDULE_CUE.test(text)) return null;
  const parsed = parseSchedule(text);
  return parsed.ok ? { cron: parsed.cron, words: parsed.words } : null;
};

/** The text a composer sends: a `/loop` command (null: it is not one). */
export const parseLoopCommand = (text: string): LoopCommand | null => {
  const trimmed = text.trim();
  const head = /^\/loop(?=\s|$)/i.exec(trimmed);
  if (head === null) return null;
  const rest = trimmed.slice(head[0].length).trim();
  if (rest === "") return { kind: "self", prompt: null };
  const words = rest.split(/\s+/);
  // 1. A leading `10m`.
  const token = intervalCron(words[0] as string);
  if (token !== null) {
    if (!token.ok) return { kind: "invalid", error: token.error };
    const prompt = words.slice(1).join(" ").trim();
    if (prompt === "") return usage();
    const spec = parseCron(token.cron);
    return { kind: "interval", cron: token.cron, words: spec.ok ? describeCron(spec.spec) : token.cron, scheduleText: words[0] as string, prompt };
  }
  // 2. Plain words before the prompt ("every 15 minutes check the board"), longest first.
  for (let k = Math.min(WORDS_MAX, words.length); k >= 1; k--) {
    const found = scheduleOf(words.slice(0, k));
    if (found === null) continue;
    const prompt = words.slice(k).join(" ").trim();
    if (prompt === "") return usage();
    return { kind: "interval", ...found, scheduleText: words.slice(0, k).join(" "), prompt };
  }
  // 3. Plain words after it ("check the deploy every 20 minutes", "panoya bak her 10 dakikada bir").
  for (let k = Math.min(WORDS_MAX, words.length - 1); k >= 1; k--) {
    const found = scheduleOf(words.slice(words.length - k));
    if (found === null) continue;
    const prompt = words.slice(0, words.length - k).join(" ").trim();
    if (prompt === "") return usage();
    return { kind: "interval", ...found, scheduleText: words.slice(words.length - k).join(" "), prompt };
  }
  // 4. No schedule: self-paced.
  return { kind: "self", prompt: rest };
};

/** A self-paced delay clamped to 60 s – 1 h (a missing or unreadable one: the default). */
export const clampLoopDelay = (seconds: unknown): number => {
  const n = typeof seconds === "number" ? seconds : typeof seconds === "string" ? Number(seconds) : Number.NaN;
  if (!Number.isFinite(n)) return LOOP_SELF_DEFAULT_S;
  return Math.min(LOOP_SELF_MAX_S, Math.max(LOOP_SELF_MIN_S, Math.round(n)));
};
