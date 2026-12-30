import type { BackgroundJob, EndedJob } from "@aftermath/contracts";
import type { PartView, TurnView } from "@/data/thread-view";
import { jobTitle } from "./job-text";
import { pageOfTurn } from "./page-of-turn";

type Turn = Pick<TurnView, "turnId" | "state" | "parts" | "userText">;

/** The page server a thread's end is about, for its card. */
export interface ThreadServer {
  readonly state: "stopped" | "starting" | "running" | "failed";
  readonly port: number | null;
  /** Its running job. */
  readonly jobId: string | null;
  /** What starts it again, sent to the agent. */
  readonly start: string;
}

const START = "Start the page server again in the background: ";
export const FIND_OUT = "Find out why the page server did not start.";

const startWords = (job: Pick<EndedJob, "title" | "command">): string => `${START}${job.command.endsWith("…") ? jobTitle(job) : job.command}`;

/** One that ended so soon after it was asked for never ran. */
const RIGHT_AWAY_MS = 10_000;
/** A server that stopped is offered in the turn it stopped in and the one after: then the talk has moved on. */
const TURNS_BACK = 2;

const endedJobs = (parts: ReadonlyArray<PartView>): EndedJob[] =>
  parts.flatMap((p) => (p.kind === "notice" && p.job !== undefined && p.job.kind !== "subagent" && p.job.state !== "done" ? [p.job] : []));
const isServer = (job: EndedJob): boolean => job.port !== undefined;

/**
 * From what the thread already says: its running jobs that listen on a port, and the lines of those
 * that ended. Null: no server, or the turn is about something else.
 */
export const threadServer = (turns: ReadonlyArray<Turn>, jobs: ReadonlyArray<BackgroundJob>): ThreadServer | null => {
  const last = turns.at(-1);
  if (last === undefined) return null;
  const asked = last.userText.startsWith(START);
  const working = last.state === "running";
  if (working && !asked) return null;

  const begun = jobs.filter((j) => j.kind !== "subagent" && j.turnId === last.turnId);
  const serving = jobs.filter((j) => j.port !== undefined);
  // Asked for, and it was up already: that one.
  const up = begun.findLast((j) => j.port !== undefined) ?? (asked && !working ? (begun.at(-1) ?? serving.at(-1)) : undefined);
  if (up !== undefined) {
    // The page's own card shows it already, and opens it.
    const page = asked ? null : pageOfTurn(last.parts as PartView[], false);
    if (page !== null && up.port !== undefined && page.failed === null && portOf(page.url) === up.port) return null;
    return { state: "running", port: up.port ?? null, jobId: up.id, start: asked ? last.userText : startWords(up) };
  }
  if (working) return { state: "starting", port: null, jobId: null, start: last.userText };
  const here = endedJobs(last.parts).findLast((j) => asked || isServer(j));
  if (here !== undefined) {
    const never = asked && (here.state === "failed" || here.state === "died") && here.ranMs < RIGHT_AWAY_MS;
    return { state: never ? "failed" : "stopped", port: here.port ?? null, jobId: null, start: startWords(here) };
  }
  // No job to go by: how the turn ended, or the agent's own words.
  if (asked) return last.state === "completed" ? null : { state: last.state === "interrupted" ? "stopped" : "failed", port: null, jobId: null, start: last.userText };
  const before = turns.slice(-TURNS_BACK, -1).flatMap((t) => endedJobs(t.parts).filter(isServer)).at(-1);
  if (before === undefined || serving.length > 0) return null;
  return { state: "stopped", port: before.port ?? null, jobId: null, start: startWords(before) };
};

const portOf = (url: string): number | null => {
  if (!URL.canParse(url)) return null;
  const { port, protocol } = new URL(url);
  return port === "" ? (protocol === "https:" ? 443 : 80) : Number(port);
};
