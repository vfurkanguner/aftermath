import { modHeld } from "@/lib/os";
import type { SubagentRun, Thread } from "@aftermath/contracts";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { Spinner } from "@/components/ui/spinner";
import { stopSubagent } from "@/data/store";
import { openThread } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { motionAllowed } from "@/motion/reduced";
import { Icon } from "@/components/ui/icon";

/** At most this many subagent lines under a chat; the rest read as "+N more". */
const SUBAGENT_LINES_MAX = 3;
/** A finished subagent keeps its check (or cross) this long, then its line leaves. */
export const SUBAGENT_LINGER_MS = 1500;
/** How long a leaving line takes to fold away (`--motion-slow`, plus a frame of slack). */
const SUBAGENT_LEAVE_MS = 260;

const SUBAGENT_STATE_LABEL = { running: "running", done: "done", failed: "failed" } as const;

type Line = { readonly run: SubagentRun; readonly leaving: boolean };

/**
 * The lines on screen for `runs`: a run that ended stays `SUBAGENT_LINGER_MS`, then leaves; a run
 * gone from `runs` (its turn ended) leaves at once. A leaving line stays mounted while it folds
 * away, and a line that left is not drawn again while its run is still listed.
 */
function useLines(runs: ReadonlyArray<SubagentRun>): Line[] {
  const [lines, setLines] = useState<Line[]>(() => runs.map((run) => ({ run, leaving: false })));
  /** Runs whose line already left (cleared once the run is no longer listed). */
  const left = useRef(new Set<string>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const listed = new Set(runs.map((r) => r.id));
    // A run running again (a subagent resumed after its line left) is drawn again.
    const running = new Set(runs.filter((r) => r.state === "running").map((r) => r.id));
    for (const id of left.current) if (!listed.has(id) || running.has(id)) left.current.delete(id);
    // A finished line about to leave stays when its run is running again.
    for (const id of running) {
      clearTimeout(timers.current.get(`${id}:linger`));
      timers.current.delete(`${id}:linger`);
    }
    setLines((prev) => {
      const next: Line[] = [];
      const kept = new Set<string>();
      for (const line of prev) {
        const live = runs.find((r) => r.id === line.run.id);
        // A leaving line folds away even if its run runs again; it comes back once it has left.
        next.push(live === undefined ? { run: line.run, leaving: true } : { run: live, leaving: line.leaving });
        kept.add(line.run.id);
      }
      for (const run of runs) if (!kept.has(run.id) && !left.current.has(run.id)) next.push({ run, leaving: false });
      return next;
    });
  }, [runs]);

  useEffect(() => {
    const leaveMs = motionAllowed() ? SUBAGENT_LEAVE_MS : 0;
    for (const line of lines) {
      const id = line.run.id;
      if (line.leaving) {
        if (timers.current.has(`${id}:out`)) continue;
        clearTimeout(timers.current.get(`${id}:linger`));
        timers.current.delete(`${id}:linger`);
        timers.current.set(
          `${id}:out`,
          setTimeout(() => {
            timers.current.delete(`${id}:out`);
            left.current.add(id);
            setLines((prev) => prev.filter((l) => l.run.id !== id));
          }, leaveMs),
        );
      } else if (line.run.state !== "running" && !timers.current.has(`${id}:linger`)) {
        timers.current.set(
          `${id}:linger`,
          setTimeout(() => {
            setLines((prev) => prev.map((l) => (l.run.id === id ? { ...l, leaving: true } : l)));
          }, SUBAGENT_LINGER_MS),
        );
      }
    }
  }, [lines]);

  useEffect(() => {
    const all = timers.current;
    return () => {
      for (const t of all.values()) clearTimeout(t);
      all.clear();
    };
  }, []);
  return lines;
}

const NO_RUNS: ReadonlyArray<SubagentRun> = [];

/**
 * The running turn's subagents under its chat: one quiet line each (a spinner while it works, a
 * check or a cross once it ended), which folds away a moment after its subagent ends, or when the
 * turn ends. Not tree items: a click opens the chat, and the row reads them out as its description.
 */
export function SubagentLines({ thread, nested = false }: { thread: Thread; nested?: boolean }) {
  const runs = thread.subagents ?? NO_RUNS;
  const lines = useLines(runs);
  /** Runs whose line was drawn: only those fold away on screen (one past the cap leaves unseen). */
  const drawnOnce = useRef(new Set<string>());
  if (lines.length === 0) return null;
  // Up to the cap, the working ones first; the lines keep their start order on screen.
  const staying = lines.filter((l) => !l.leaving);
  const picked = new Set(
    [...staying.filter((l) => l.run.state === "running"), ...staying.filter((l) => l.run.state !== "running")]
      .slice(0, SUBAGENT_LINES_MAX)
      .map((l) => l.run.id),
  );
  const drawn = lines.filter((l) => (l.leaving ? drawnOnce.current.has(l.run.id) : picked.has(l.run.id)));
  for (const id of picked) drawnOnce.current.add(id);
  for (const id of drawnOnce.current) if (!lines.some((l) => l.run.id === id)) drawnOnce.current.delete(id);
  const more = staying.length - picked.size;
  const running = runs.filter((r) => r.state === "running").length;
  const open = (e: MouseEvent) => openThread(thread.id, thread.projectId, modHeld(e) ? { split: true } : undefined);
  return (
    <div
      data-testid="thread-subagents"
      data-thread-id={thread.id}
      className={cn("flex flex-col", nested ? "ml-6 w-[calc(100%-1.5rem)]" : "ml-3 w-[calc(100%-0.75rem)]")}
    >
      {runs.length === 0 ? null : (
        <span id={`thread-subagents-${thread.id}-summary`} hidden>
          {`${runs.length} ${runs.length === 1 ? "subagent" : "subagents"}, ${running} running`}
        </span>
      )}
      {drawn.map(({ run, leaving }) => (
        <div key={run.id} className="am-subagent-line" data-leaving={leaving ? "" : undefined}>
          <div className="group/subagent relative">
            <button
              type="button"
              tabIndex={-1}
              aria-hidden="true"
              data-testid="thread-subagent"
              data-state={run.state}
              data-leaving={leaving ? "true" : undefined}
              title={`${run.description} (${SUBAGENT_STATE_LABEL[run.state]})`}
              onClick={open}
              className="mt-0.5 flex h-6 w-full min-w-0 items-center gap-2 rounded-[6px] pr-2 pl-2 text-left text-[12px] text-text-muted hover:bg-surface hover:text-text"
            >
              <span className="flex w-3 shrink-0 justify-center">
                {run.state === "running" ? (
                  <Spinner className="size-3" />
                ) : run.state === "failed" ? (
                  <Icon name="close" aria-hidden className="size-3 text-danger" />
                ) : (
                  <Icon name="check" aria-hidden className="size-3 text-ok" />
                )}
              </span>
              <span className={cn("truncate", run.state !== "running" && "opacity-70")}>{run.description}</span>
            </button>
            {run.state === "running" && !leaving ? (
              // A background subagent outlives the turn's Stop: this stops it alone.
              <button
                type="button"
                data-testid="thread-subagent-stop"
                aria-label={`Stop subagent: ${run.description}`}
                title="Stop this subagent"
                onClick={() => void stopSubagent(thread.id, run.id)}
                className="absolute top-0.5 right-1 flex size-6 items-center justify-center rounded-[6px] text-text-muted opacity-0 group-hover/subagent:opacity-100 hover:bg-surface hover:text-text focus-visible:opacity-100"
              >
                <Icon name="stop" weight="fill" aria-hidden className="size-2.5" />
              </button>
            ) : null}
          </div>
        </div>
      ))}
      {more > 0 ? (
        <span data-testid="thread-subagents-more" aria-hidden="true" className="pl-7 text-[11px] leading-5 text-text-muted">
          +{more} more
        </span>
      ) : null}
    </div>
  );
}
