import { wallIn } from "@aftermath/contracts";

/*
 * Scheduled tasks §2: a task prompt's placeholders, replaced textually (no eval, no other syntax):
 * `{{date}}` (YYYY-MM-DD), `{{time}}` (HH:MM), `{{lastRunAt}}` (the previous run's start, or
 * "never") and `{{project}}` (the project's name). Times are on the task's zone's wall clock.
 */

const pad = (n: number) => String(n).padStart(2, "0");

export const dateIn = (ms: number, tz: string): string => {
  const w = wallIn(ms, tz);
  return `${w.y}-${pad(w.mo)}-${pad(w.d)}`;
};

export const timeIn = (ms: number, tz: string): string => {
  const w = wallIn(ms, tz);
  return `${pad(w.h)}:${pad(w.mi)}`;
};

export const renderPrompt = (
  prompt: string,
  p: { readonly nowMs: number; readonly timezone: string; readonly lastRunAt: number | null; readonly project: string },
): string => {
  const values: Readonly<Record<string, string>> = {
    date: dateIn(p.nowMs, p.timezone),
    time: timeIn(p.nowMs, p.timezone),
    lastRunAt: p.lastRunAt === null ? "never" : `${dateIn(p.lastRunAt, p.timezone)} ${timeIn(p.lastRunAt, p.timezone)}`,
    project: p.project,
  };
  return prompt.replace(/\{\{\s*(date|time|lastRunAt|project)\s*\}\}/g, (_, key: string) => values[key] ?? "");
};
