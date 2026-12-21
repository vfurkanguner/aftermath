import type { ScheduledTask } from "@aftermath/contracts";
import { memo, useEffect, useMemo, useState } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { inLabel } from "@/shell/global-list-words";
import { useScheduledLists } from "@/shell/global-lists";

const TICK_MS = 15_000;

/** Short status line for a chat header loop chip (interval or self-paced, next run, runs so far). */
export const loopChipSummary = (task: ScheduledTask, now: number): string => {
  const loop = task.loop;
  if (loop === undefined) return task.words;
  const pace = loop.mode === "self-paced" ? "Self-paced" : task.words;
  const runs = `${loop.runs} ${loop.runs === 1 ? "run" : "runs"}`;
  const next = !task.enabled
    ? "Paused"
    : task.activeRun?.status === "running"
      ? "Running"
      : task.activeRun?.status === "waiting" && task.activeRun.waitingFor === "turn"
        ? "Waiting for turn"
        : task.nextRunAt !== null
          ? `next ${inLabel(task.nextRunAt, now)}`
          : null;
  return [pace, runs, next].filter(Boolean).join(" · ");
};

/**
 * AFT-586: the chat header's `/loop` chip. Shown while this chat has an active (non-ended) loop;
 * opens controls to Pause / Resume, Run now, or Stop the loop.
 */
export const ChatLoopChip = memo(function ChatLoopChip({
  projectId,
  threadId,
}: {
  readonly projectId: string;
  readonly threadId: string;
}) {
  const projectIds = useMemo(() => [projectId], [projectId]);
  const lists = useScheduledLists(projectIds, true);
  const task = useMemo(() => {
    const items = lists.get(projectId)?.items ?? [];
    return (
      items.find((t) => t.loop?.threadId === threadId && t.loop.endedReason === null) ?? null
    );
  }, [lists, projectId, threadId]);

  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (task === null) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, [task?.id, task?.nextRunAt, task?.enabled]);

  if (task === null || task.loop === undefined) return null;
  const loop = task.loop;
  const summary = loopChipSummary(task, now);

  const toggle = async () => {
    setBusy(true);
    await call((c) => c.SetScheduledTaskEnabled({ taskId: task.id, enabled: !task.enabled }));
    setBusy(false);
  };
  const runNow = async () => {
    setBusy(true);
    await call((c) => c.RunScheduledTaskNow({ taskId: task.id }));
    setBusy(false);
  };
  const stop = async () => {
    setBusy(true);
    await call((c) => c.DeleteScheduledTask({ taskId: task.id }));
    setBusy(false);
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="chat-loop-chip"
          data-loop-mode={loop.mode}
          data-loop-enabled={task.enabled ? "true" : "false"}
          data-loop-runs={String(loop.runs)}
          title={`${task.title} — ${summary}`}
          className={cn(
            "inline-flex h-7 max-w-64 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-ui-xs font-medium shadow-hairline transition-colors",
            task.enabled
              ? "bg-s3-fill text-text hover:bg-s3-fill-2"
              : "bg-surface text-text-muted hover:bg-s3-fill",
          )}
        >
          <Icon
            name="refresh"
            size="auto"
            className={cn("size-3 shrink-0", task.activeRun?.status === "running" && "animate-spin")}
            aria-hidden="true"
          />
          <span className="truncate">{`Loop · ${summary}`}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64" data-testid="chat-loop-menu">
        <div className="flex flex-col gap-0.5 px-2.5 py-1.5">
          <div className="truncate text-ui-sm font-medium text-text">{task.title}</div>
          <div className="text-ui-xs text-text-muted">{summary}</div>
          {loop.reason !== null ? (
            <div className="line-clamp-2 text-ui-xs text-text-muted">{loop.reason}</div>
          ) : null}
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          data-testid="chat-loop-run-now"
          disabled={busy || task.activeRun !== null}
          onSelect={() => void runNow()}
        >
          <Icon name="play" size="auto" className="size-3.5" aria-hidden="true" />
          Run now
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="chat-loop-toggle"
          disabled={busy}
          onSelect={() => void toggle()}
        >
          <Icon name={task.enabled ? "pause" : "play"} size="auto" className="size-3.5" aria-hidden="true" />
          {task.enabled ? "Pause loop" : "Resume loop"}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          data-testid="chat-loop-stop"
          disabled={busy}
          className="text-danger focus:text-danger"
          onSelect={() => void stop()}
        >
          <Icon name="stop" size="auto" className="size-3.5" aria-hidden="true" />
          Stop loop
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
});
