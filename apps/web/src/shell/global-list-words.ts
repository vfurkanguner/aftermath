import type { OutsideSession, ScheduledRun, ScheduledTask } from "@aftermath/contracts";
import type { StatusTone } from "@/components/ui/status";

/*
 * UI 1: the words and counts of the sidebar's Scheduled / From terminal entries and their panels.
 * Pure (no connection, no DOM), so unit tests read them directly.
 */

const MINUTE_MS = 60_000;

/** One project's list: `items` null until the first answer; `error` the last failure's copy. */
export interface ProjectList<T> {
  readonly items: ReadonlyArray<T> | null;
  readonly error: string | null;
}
export type ProjectLists<T> = ReadonlyMap<string, ProjectList<T>>;

/** "in 5 min", "in 3 h", "in 2 d" ("now" once due). */
export const inLabel = (ms: number, now: number): string => {
  const minutes = Math.round((ms - now) / MINUTE_MS);
  if (minutes <= 0) return "now";
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in ${hours} h`;
  return `in ${Math.round(hours / 24)} d`;
};

const WAITING_COPY: Record<NonNullable<ScheduledRun["waitingFor"]>, string> = {
  slot: "Waiting for a free run slot",
  "rate-limit": "Waiting: the account is rate limited",
  "account-login": "Waiting: the account needs login",
  hold: "Waiting: Aftermath is updating",
  turn: "Waiting: a turn is running in this thread",
};

export const runStatusLabel = (run: ScheduledRun): string => {
  switch (run.status) {
    case "claimed":
      return "Starting";
    case "waiting":
      return run.waitingFor === null ? "Waiting" : WAITING_COPY[run.waitingFor];
    case "running":
      return "Running";
    case "done":
      return "Done";
    case "failed":
      return "Failed";
    case "skipped-overlap":
      return "Skipped: the previous run was still going";
    case "skipped-cap":
      return "Skipped: daily cap reached";
    case "missed":
      return "Missed: the Mac was off or asleep";
    case "skipped-unchanged":
      return "Skipped: main has not changed since its last green run";
    case "declined":
      return "Skipped: you said no";
  }
};

/** The row's badge: one word (the full `runStatusLabel` is its tooltip). */
export const runStatusWord = (run: ScheduledRun): string => {
  switch (run.status) {
    case "claimed":
      return "Starting";
    case "waiting":
      return "Waiting";
    case "running":
      return "Running";
    case "done":
      return "Done";
    case "failed":
      return "Failed";
    case "skipped-overlap":
    case "skipped-cap":
    case "skipped-unchanged":
    case "declined":
      return "Skipped";
    case "missed":
      return "Missed";
  }
};

export const runStatusTone = (run: ScheduledRun): StatusTone => {
  switch (run.status) {
    case "done":
      return "success";
    case "failed":
      return "danger";
    case "running":
    case "claimed":
      return "running";
    case "waiting":
      return "warning";
    default:
      return "neutral";
  }
};

/** Why an automation hears nothing, and the button that mends it (`fix`; none: only words). */
export interface ProblemWords {
  readonly text: string;
  readonly tone: "danger" | "warning";
  readonly fix: { readonly label: string; readonly does: "slack" | "github" | "account" | "git-account" | "turn-on" } | null;
}
export const problemWords = (task: ScheduledTask): ProblemWords | null => {
  const { event, problem } = task;
  if (problem === undefined || event === undefined || (!task.enabled && problem !== "paused")) return null;
  switch (problem) {
    case "slack":
      return { text: "Slack signed you out", tone: "danger", fix: { label: "Connect again", does: "slack" } };
    case "access":
      return { text: `Aftermath can’t see ${"repo" in event ? event.repo : "the repository"} any more`, tone: "danger", fix: { label: "Give access", does: "github" } };
    case "github":
      return { text: "Sign in to GitHub: run gh auth login in a terminal", tone: "danger", fix: null };
    case "place":
      return { text: "Connect the account its repository lives on", tone: "danger", fix: { label: "Connect", does: "git-account" } };
    case "account":
      return { text: "Sign in to Aftermath to go on", tone: "danger", fix: { label: "Sign in", does: "account" } };
    case "paused":
      return { text: "Paused after 60 calls in a minute", tone: "warning", fix: { label: "Turn on", does: "turn-on" } };
    case "gone":
      return { text: "Its address stopped working. Make a new automation", tone: "danger", fix: null };
  }
};

/** The schedule in plain words, then when it runs next ("Every day at 09:00 · next in 3 h"). */
export const whenLine = (task: ScheduledTask, now: number): string => {
  if (task.loop !== undefined) {
    const pace = task.loop.mode === "self-paced" ? "Self-paced" : task.words;
    const runs = `${task.loop.runs} ${task.loop.runs === 1 ? "run" : "runs"}`;
    const state =
      task.loop.endedReason !== null
        ? `ended (${task.loop.endedReason})`
        : task.nextRunAt !== null
          ? `next ${inLabel(task.nextRunAt, now)}`
          : task.enabled
            ? null
            : "paused";
    return [pace, runs, state].filter(Boolean).join(" · ");
  }
  if (task.event !== undefined) return task.enabled ? task.words : `${task.words} · off`;
  return [task.words, task.nextRunAt !== null ? `next ${inLabel(task.nextRunAt, now)}` : task.enabled ? null : "off"]
    .filter(Boolean)
    .join(" · ");
};

/** The sidebar's Scheduled count: tasks with a next run. */
export const scheduledCount = (lists: ProjectLists<ScheduledTask>): number => {
  let n = 0;
  for (const { items } of lists.values()) for (const t of items ?? []) if (t.nextRunAt !== null) n += 1;
  return n;
};

/** The sidebar's From terminal count: the sessions found. */
export const outsideCount = (lists: ProjectLists<OutsideSession>): number => {
  let n = 0;
  for (const { items } of lists.values()) n += items?.length ?? 0;
  return n;
};
