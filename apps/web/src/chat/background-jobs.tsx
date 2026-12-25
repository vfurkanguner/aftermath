import type { BackgroundJob } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { stopBackgroundJob } from "@/data/store";
import { cn } from "@/lib/utils";
import { RunningDots } from "./composer-tray";
import { jobTitle, runningFor, runningLabel } from "./job-text";

/*
 * AFT-571: what the thread left running in the background, in the composer's tray
 * (Background-running.dc.html): how many, and opened, each one with what it is doing, how long it
 * has run, and Stop. A dictation shares the tray: then only the count shows, beside its buttons.
 */

/** Re-renders every so often, so the times shown move on. */
const useNow = (everyMs: number): number => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
};

const FOCUS = "outline-none focus-visible:ring-3 focus-visible:ring-ring/50";

export function JobRows({ threadId, jobs }: { threadId: string; jobs: ReadonlyArray<BackgroundJob> }) {
  const now = useNow(5_000);
  /** Asked to stop: the row says so until the server drops it. */
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  return (
    <ul data-testid="background-job-list" className="m-0 max-h-54 list-none overflow-y-auto p-0">
      {jobs.map((job) => (
        <li
          key={job.id}
          data-testid="background-job"
          data-kind={job.kind}
          className="flex h-9 items-center gap-2 pr-0.5 pl-8.5 text-ui-base text-text"
        >
          <span className="min-w-0 truncate" title={job.command}>
            {jobTitle(job)}
          </span>
          {job.note === undefined ? null : (
            <span data-testid="background-job-note" className="min-w-0 truncate text-text-muted">
              {job.note}
            </span>
          )}
          <span className="ml-auto shrink-0 text-ui-sm text-text-muted tabular-nums">{runningFor(job.startedAt, now)}</span>
          <button
            type="button"
            data-testid="background-job-stop"
            aria-label={`Stop ${jobTitle(job)}`}
            disabled={stopping.has(job.id)}
            className={cn("h-7 shrink-0 rounded-md px-2 text-ui-sm font-medium text-text hover:bg-s3-fill-2 disabled:opacity-50", FOCUS)}
            onClick={() => {
              setStopping((s) => new Set(s).add(job.id));
              void stopBackgroundJob(threadId, job.id).then((ok) => {
                if (!ok) setStopping((s) => new Set([...s].filter((id) => id !== job.id)));
              });
            }}
          >
            {stopping.has(job.id) ? "Stopping" : "Stop"}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** The tray's header while jobs run and nobody dictates. */
export function JobsHeader({ threadId, jobs, open, onOpen }: { threadId: string; jobs: ReadonlyArray<BackgroundJob>; open: boolean; onOpen: (open: boolean) => void }) {
  return (
    <section data-testid="background-jobs" aria-label="Background work" className="pb-1.5">
      <button
        type="button"
        data-testid="background-jobs-toggle"
        aria-expanded={open}
        className={cn("flex h-8.5 w-full items-center gap-2.5 rounded-lg pr-2.5 pl-3 text-ui-base text-text", FOCUS)}
        onClick={() => onOpen(!open)}
      >
        <RunningDots />
        <span>{runningLabel(jobs.length)}</span>
        <Icon name={open ? "chevronDown" : "chevronUp"} size="sm" className="ml-auto text-text-muted" aria-hidden="true" />
      </button>
      {open ? <JobRows threadId={threadId} jobs={jobs} /> : null}
    </section>
  );
}

/** Beside a dictation's buttons: how many still run (Background-dictation.dc.html); opens their list. */
export function JobsCount({ count, open, onOpen }: { count: number; open: boolean; onOpen: (open: boolean) => void }) {
  const label = runningLabel(count);
  return (
    <button
      type="button"
      data-testid="background-count"
      aria-label={label}
      aria-expanded={open}
      title={label}
      onMouseDown={(e) => e.preventDefault()}
      className={cn("inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-ui-sm text-text-muted tabular-nums hover:bg-s3-fill-2", FOCUS)}
      onClick={() => onOpen(!open)}
    >
      <RunningDots />
      {count}
    </button>
  );
}
