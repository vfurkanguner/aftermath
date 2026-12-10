import { type CardActivity, type CardRunKind, type CardRunState, type CardRunSummary, CARD_RUNS_SHOWN } from "@aftermath/contracts";
import { useMemo, useState } from "react";
import { Icon, type IconName } from "@/components/ui/icon";
import { CollapsibleSection } from "@/components/ui/section";
import { StatusBadge, type StatusTone } from "@/components/ui/status";
import { DrawerSection } from "./drawer-section";
import { RUN_STATE_LABEL } from "./drawer-status";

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

/** The full date on hover. */
const fullTime = (iso: string | null): string | undefined => {
  if (iso === null) return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toLocaleString() : undefined;
};

/** An activity line's mark, read from its first words (the server's wording). */
const ACTIVITY_ICONS: ReadonlyArray<readonly [RegExp, IconName]> = [
  [/^Created\b/, "add"],
  [/^Moved to Done\b/, "done"],
  [/^Moved to Merge\b/, "merge"],
  [/^Moved to Test\b/, "test"],
  [/^Moved to Review\b/, "review"],
  [/^Moved to In progress\b/, "inProgress"],
  [/^Moved to To do\b/, "todo"],
  [/^Moved to Backlog\b/, "backlog"],
  [/^Moved\b/, "move"],
  [/^Started\b/, "play"],
  [/^Resumed\b/, "play"],
  [/^Stopped\b/, "stop"],
  [/^Tests?\b/, "test"],
  [/^Review approved\b/, "approve"],
  [/^Review\b/, "review"],
  [/^Merged\b/, "merge"],
  [/^Merge\b/, "merge"],
  [/^Dependenc/, "dependency"],
  [/^Archived\b|^Cancelled\b/, "archive"],
  [/^Restored\b/, "undo"],
  [/^Title\b|^Description\b|^Edited\b/, "edit"],
  [/\bfailed\b|\berror\b/i, "error"],
];

export const activityIcon = (text: string): IconName => ACTIVITY_ICONS.find(([re]) => re.test(text))?.[1] ?? "history";

export interface ActivitySectionProps {
  readonly activity: readonly CardActivity[];
}

/**
 * What agents did to the card with the board tools, and what remote accounts did to it (remote-access
 * Task 11), oldest first, as a timeline: a mark per kind of event, the line (it wraps), when.
 */
export function ActivitySection({ activity }: ActivitySectionProps) {
  const now = useMemo(() => Date.now(), [activity]);
  if (activity.length === 0) return null;
  return (
    <DrawerSection icon="history" title="Activity" hint={String(activity.length)} data-testid="drawer-activity">
      <ol className="flex flex-col">
        {activity.map((line, i) => (
          <li key={`${line.at}-${i}`} className="relative flex gap-3 pb-4 last:pb-0">
            {i < activity.length - 1 ? (
              <span aria-hidden="true" className="absolute top-7 bottom-0 left-3.5 w-px -translate-x-1/2 bg-border" />
            ) : null}
            <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-surface-2 text-text-muted">
              <Icon name={activityIcon(line.text)} size="sm" aria-hidden="true" />
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5 pt-1">
              <span
                data-testid="drawer-activity-line"
                data-actor-account={line.actor?.accountId}
                className="max-w-[72ch] text-ui-base break-words text-text"
              >
                {line.text}
              </span>
              <time dateTime={line.at} title={fullTime(line.at)} className="text-ui-sm text-text-muted tabular-nums">
                {relativeTime(line.at, now)}
              </time>
            </div>
          </li>
        ))}
      </ol>
    </DrawerSection>
  );
}

export interface ProgressSectionProps {
  readonly progress: string | null;
}

const PROGRESS_TITLE = "Progress note";

/** C1 unattended §7: the note the card's runs keep (`board_set_progress`), foldable; nothing when none. */
export function ProgressSection({ progress }: ProgressSectionProps) {
  const [open, setOpen] = useState(true);
  if (progress === null || progress.trim() === "") return null;
  return (
    <CollapsibleSection title={PROGRESS_TITLE} open={open} onOpenChange={setOpen} grouped={false} data-testid="drawer-progress">
      <p
        data-testid="drawer-progress-text"
        className="max-w-[72ch] rounded-xl border border-border bg-surface-2 px-3 py-2.5 text-ui-base leading-relaxed break-words whitespace-pre-wrap text-text"
      >
        {progress}
      </p>
    </CollapsibleSection>
  );
}

const RUN_KIND: Readonly<Record<CardRunKind, { readonly label: string; readonly icon: IconName }>> = {
  first: { label: "First run", icon: "play" },
  continue: { label: "Continue", icon: "play" },
  resume: { label: "Resume", icon: "play" },
  reply: { label: "Reply", icon: "chat" },
  test: { label: "Tests", icon: "test" },
  setup: { label: "E2E set-up", icon: "settings" },
  review: { label: "Review", icon: "review" },
  fix: { label: "Fix", icon: "edit" },
};

const RUN_STATE_TONE: Readonly<Record<CardRunState, StatusTone>> = {
  pending: "neutral",
  queued: "neutral",
  running: "running",
  completed: "success",
  failed: "danger",
  interrupted: "warning",
  stopped: "neutral",
  cancelled: "neutral",
};

export interface RunsSectionProps {
  readonly runs: readonly CardRunSummary[];
}

/** The card's newest runs: what kind, how it ended, when. */
export function RunsSection({ runs }: RunsSectionProps) {
  // Relative times as of the latest read: every snapshot change re-reads the card.
  const now = useMemo(() => Date.now(), [runs]);
  if (runs.length === 0) return null;
  return (
    <DrawerSection icon="runs" title="Runs" data-testid="drawer-runs">
      <ol className="flex flex-col divide-y divide-border rounded-xl border border-border">
        {runs.slice(0, CARD_RUNS_SHOWN).map((run) => {
          const kind = RUN_KIND[run.kind] ?? { label: run.kind, icon: "runs" };
          const at = run.endedAt ?? run.startedAt ?? run.requestedAt;
          return (
            <li
              key={run.id}
              data-testid="drawer-run"
              data-kind={run.kind}
              data-state={run.state}
              className="flex min-h-10 items-center gap-2.5 px-3 py-2 text-ui-base text-text"
            >
              <Icon name={kind.icon} size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{kind.label}</span>
              <StatusBadge tone={RUN_STATE_TONE[run.state] ?? "neutral"}>{RUN_STATE_LABEL[run.state] ?? run.state}</StatusBadge>
              <time dateTime={at} title={fullTime(at)} className="w-20 shrink-0 text-right text-ui-sm text-text-muted tabular-nums">
                {relativeTime(at, now)}
              </time>
            </li>
          );
        })}
      </ol>
    </DrawerSection>
  );
}
