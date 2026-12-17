import type { BackgroundJob } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { stopBackgroundJob } from "@/data/store";

/*
 * AFT-571: the thread's background jobs still running, one small row each above the composer:
 * what runs and since when. A board job (`board_run_job`, the server's own) can be stopped here;
 * a background shell or subagent dies with the agent's session, and the chat says so if it is cut.
 */

const KIND_COPY: Readonly<Record<BackgroundJob["kind"], string>> = {
  shell: "Running in background",
  subagent: "Subagent in background",
  board: "Job running",
};

const since = (startedAt: string): string => {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 60_000));
  if (minutes < 1) return "just started";
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

export function BackgroundJobs({ threadId, jobs }: { threadId: string; jobs: ReadonlyArray<BackgroundJob> }) {
  if (jobs.length === 0) return null;
  return (
    <section
      data-testid="background-jobs"
      aria-label="Background jobs"
      className="mx-3 flex flex-col overflow-hidden rounded-t-2xl border border-b-0 border-border bg-surface/60"
    >
      {jobs.map((job) => (
        <div
          key={job.id}
          data-testid="background-job"
          data-kind={job.kind}
          className="flex h-8 shrink-0 items-center gap-2 pr-1.5 pl-4 text-[12px]"
        >
          <span aria-hidden="true" className="size-1.5 shrink-0 animate-pulse rounded-full bg-link" />
          <span className="shrink-0 font-medium text-text">{KIND_COPY[job.kind]}</span>
          <code className="min-w-0 flex-1 truncate text-text-muted" title={job.command}>
            {job.command}
          </code>
          <span className="shrink-0 tabular-nums text-text-muted">{since(job.startedAt)}</span>
          {job.kind === "board" ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="background-job-stop"
              className="h-6 shrink-0 px-2 text-[12px] text-text"
              onClick={() => void stopBackgroundJob(threadId, job.id)}
            >
              Stop
            </Button>
          ) : null}
        </div>
      ))}
    </section>
  );
}
