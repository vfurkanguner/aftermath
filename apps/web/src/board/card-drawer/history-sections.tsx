import { type CardActivity, type CardRunSummary, CARD_RUNS_SHOWN } from "@aftermath/contracts";
import { History, ListChecks, NotebookPen } from "lucide-react";
import { useMemo } from "react";
import { DrawerSection } from "./drawer-section";

const RELATIVE_UNITS: readonly [number, string][] = [
  [86_400_000, "d"],
  [3_600_000, "h"],
  [60_000, "min"],
];

/** `just now`, `5 min ago`, `2 h ago`, `3 d ago`. */
export const relativeTime = (iso: string | null, now: number): string => {
  if (iso === null) return "";
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 60_000) return "just now";
  for (const [unit, label] of RELATIVE_UNITS) {
    if (ms >= unit) return `${Math.floor(ms / unit)} ${label} ago`;
  }
  return "just now";
};

export interface ActivitySectionProps {
  readonly activity: readonly CardActivity[];
}

/**
 * What agents did to the card with the board tools, and what remote accounts did to it (remote-access
 * Task 11), oldest first; each line names who, as the server wrote it.
 */
export function ActivitySection({ activity }: ActivitySectionProps) {
  const now = useMemo(() => Date.now(), [activity]);
  if (activity.length === 0) return null;
  return (
    <DrawerSection icon={History} title="Activity" data-testid="drawer-activity">
      <ol className="flex flex-col gap-1">
        {activity.map((line, i) => (
          <li key={`${line.at}-${i}`} className="flex gap-2 text-[12px] text-text-muted">
            <span
              data-testid="drawer-activity-line"
              data-actor-account={line.actor?.accountId}
              className="min-w-0 flex-1 break-words text-text"
            >
              {line.text}
            </span>
            <span className="shrink-0 tabular-nums">{relativeTime(line.at, now)}</span>
          </li>
        ))}
      </ol>
    </DrawerSection>
  );
}

export interface ProgressSectionProps {
  readonly progress: string | null;
}

/** C1 unattended §7: the note the card's runs keep (`board_set_progress`); nothing when none. */
export function ProgressSection({ progress }: ProgressSectionProps) {
  if (progress === null || progress.trim() === "") return null;
  return (
    <DrawerSection icon={NotebookPen} title="Progress note" data-testid="drawer-progress">
      <p data-testid="drawer-progress-text" className="text-[12px] leading-relaxed whitespace-pre-wrap text-text">
        {progress}
      </p>
    </DrawerSection>
  );
}

export interface RunsSectionProps {
  readonly runs: readonly CardRunSummary[];
  readonly lastError: string | null;
}

export function RunsSection({ runs, lastError }: RunsSectionProps) {
  // Relative times as of the latest read: every snapshot change re-reads the card.
  const now = useMemo(() => Date.now(), [runs]);
  if (runs.length === 0 && lastError === null) return null;
  return (
    <DrawerSection icon={ListChecks} title="Runs" data-testid="drawer-runs">
      {lastError !== null ? (
        <p data-testid="drawer-last-error" className="text-[12px] whitespace-pre-wrap text-danger">
          {lastError}
        </p>
      ) : null}
      <ol className="flex flex-col gap-0.5">
        {runs.slice(0, CARD_RUNS_SHOWN).map((run) => (
          <li
            key={run.id}
            data-testid="drawer-run"
            data-kind={run.kind}
            data-state={run.state}
            className="text-[12px] text-text-muted"
          >
            {`${run.kind} · ${run.state} · ${relativeTime(run.endedAt ?? run.startedAt ?? run.requestedAt, now)}`}
          </li>
        ))}
      </ol>
    </DrawerSection>
  );
}
