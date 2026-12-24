import type { BackgroundJob, EndedJob } from "@aftermath/contracts";
import type { TurnView } from "@/data/thread-view";

/** What a background job is called: the agent's own few words, else its command. */
export const jobTitle = (job: Pick<BackgroundJob, "title" | "command">): string => job.title ?? job.command;

export const runningLabel = (count: number): string => `${count} running in the background`;

const MINUTE = 60_000;

/** How long it has run: "now", "5m", "2h 20m". */
export const runningFor = (startedAt: string, now: number): string => {
  const minutes = Math.max(0, Math.floor((now - Date.parse(startedAt)) / MINUTE));
  if (minutes < 1) return "now";
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${minutes}m` : `${hours}h ${minutes % 60}m`;
};

/** How long it took: "42s", "4m 28s", "2h 5m". */
export const tookText = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
};

/** "Checkout test finished in 4m 28s": the line a job leaves in its thread. */
export const endedLine = (job: EndedJob): string => {
  const title = jobTitle(job);
  const took = tookText(job.ranMs);
  switch (job.state) {
    case "done":
    case "failed":
      return `${title} finished in ${took}`;
    case "stopped":
      return `${title} was stopped after ${took}`;
    case "cut":
      return `${title} was cut off when ${job.reason ?? "its session ended"}`;
    case "died":
      return `${title} stopped by itself after ${took}`;
  }
};

/** What "Find out why" and "Run it again" ask the agent, in the owner's words. */
export const findOutWhy = (job: EndedJob): string => `Find out why this failed: ${jobTitle(job)}`;
export const runAgain = (job: EndedJob): string => `Run this again in the background: ${jobTitle(job)}`;

const CHECKOUT_LOGS = "/.aftermath/jobs/";
/** A job's log as the Editor opens it: its path in the thread's checkout; null when it is kept elsewhere. */
export const logInCheckout = (logFile: string | undefined): string | null => {
  const at = logFile?.lastIndexOf(CHECKOUT_LOGS) ?? -1;
  return logFile === undefined || at === -1 ? null : logFile.slice(at + 1);
};

const FAILED: ReadonlySet<EndedJob["state"]> = new Set(["failed", "died", "cut"]);

/**
 * The failed job the thread's end is about: the last one to end, in its last turn, or in the one
 * before when the last is the agent's own report on it (no message of the owner's since).
 */
export const jobToFollowUp = (turns: ReadonlyArray<Pick<TurnView, "state" | "parts" | "userText" | "userAttachments">>): EndedJob | null => {
  const last = turns.at(-1);
  if (last === undefined || last.state === "running" || last.state === "failed") return null;
  const jobOf = (turn: typeof last | undefined): EndedJob | null => {
    const part = turn?.parts.findLast((p) => p.kind === "notice" && p.job !== undefined);
    return part?.kind === "notice" ? (part.job ?? null) : null;
  };
  const report = last.userText === "" && last.userAttachments.length === 0;
  const job = jobOf(last) ?? (report ? jobOf(turns.at(-2)) : null);
  return job !== null && FAILED.has(job.state) ? job : null;
};
