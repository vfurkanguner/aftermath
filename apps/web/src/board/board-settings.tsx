import { MAX_RUNNING_MAX, MAX_RUNNING_MIN } from "@aftermath/contracts";
import { Minus, Plus } from "lucide-react";
import { useState } from "react";
import { setMaxRunning } from "@/data/board";

const STEP_CLASS =
  "flex size-6 items-center justify-center rounded text-text-muted hover:bg-surface-2 hover:text-text disabled:pointer-events-none disabled:opacity-40";

/**
 * The max running stepper (`board-settings`): agents allowed at once across every project.
 * Lowering it never stops anything; it only holds later starts in the queue.
 */
export function BoardSettings({ projectId, maxRunning }: { projectId: string; maxRunning: number }) {
  const [busy, setBusy] = useState(false);
  const change = (next: number): void => {
    if (busy || next < MAX_RUNNING_MIN || next > MAX_RUNNING_MAX) return;
    setBusy(true);
    void setMaxRunning(projectId, next).finally(() => setBusy(false));
  };
  return (
    <div
      data-testid="board-settings"
      role="group"
      aria-label="Agents running at once"
      title="Agents running at once, across every project"
      className="flex items-center gap-1 rounded-md border border-border px-1"
    >
      <span className="pl-1 text-[12px] text-text-muted">Max</span>
      <button
        type="button"
        data-testid="board-settings-dec"
        aria-label="Fewer agents at once"
        disabled={busy || maxRunning <= MAX_RUNNING_MIN}
        onClick={() => change(maxRunning - 1)}
        className={STEP_CLASS}
      >
        <Minus className="size-3.5" aria-hidden="true" />
      </button>
      <span
        data-testid="board-settings-value"
        aria-live="polite"
        className="min-w-4 text-center text-[12px] text-text tabular-nums"
      >
        {maxRunning}
      </span>
      <button
        type="button"
        data-testid="board-settings-inc"
        aria-label="More agents at once"
        disabled={busy || maxRunning >= MAX_RUNNING_MAX}
        onClick={() => change(maxRunning + 1)}
        className={STEP_CLASS}
      >
        <Plus className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}
