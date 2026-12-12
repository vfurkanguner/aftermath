import { type CardActivity, type CardRunKind, type CardRunState, type CardRunSummary, CARD_RUNS_SHOWN } from "@aftermath/contracts";
import { useMemo, useState } from "react";
import { Icon, type IconName } from "@/components/ui/icon";
import { CollapsibleSection } from "@/components/ui/section";
import { StatusBadge, type StatusTone } from "@/components/ui/status";
import { HUE_TEXT } from "@/components/ui/hue";
import { STEP_TONE_HUE, STEP_TONE_LABEL, StepMark, type StepTone } from "@/components/ui/step-mark";
import { cn } from "@/lib/utils";
import { type ActivityActor, type ActivityEntry, type TimelineItem, burstLabel, timelineItems } from "./activity-kind";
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

export { activityIcon } from "./activity-kind";

export interface ActivitySectionProps {
  readonly activity: readonly CardActivity[];
}

/** A line longer than this, or with a line break, folds to two lines until asked ("Show more"). */
const LONG_LINE = 160;

const ACTOR_LABEL: Readonly<Record<ActivityActor, string | null>> = {
  owner: "Owner",
  automatic: "Automatic",
  agent: null,
};

const COPY = {
  more: "Show more",
  less: "Show less",
  showBurst: (label: string) => `Show the ${label}`,
  hideBurst: (label: string) => `Hide the ${label}`,
};

/**
 * One step of the timeline: its mark (kind by icon, how it went by colour, `step-mark.tsx`), the
 * line (`drawer-activity-line`, the server's words exactly), then when and, for the owner's and the
 * steward's own lines, who. A failure's row sits on a faint wash of its tone: it stands out
 * without shouting. A long line folds to two lines with "Show more".
 */
function ActivityStepRow({ entry, now, last }: { readonly entry: ActivityEntry; readonly now: number; readonly last: boolean }) {
  const { line, step } = entry;
  const [open, setOpen] = useState(false);
  const long = line.text.length > LONG_LINE || line.text.includes("\n");
  const actor = ACTOR_LABEL[step.actor];
  return (
    <li data-testid="drawer-activity-step" data-kind={step.kind} data-tone={step.tone} className="relative flex gap-3 pb-4 last:pb-0">
      {last ? null : <span aria-hidden="true" className="absolute top-7 bottom-0 left-3.5 w-px -translate-x-1/2 bg-border" />}
      <StepMark name={step.icon} tone={step.tone} />
      <div
        className={cn(
          "flex min-w-0 flex-1 flex-col gap-0.5 rounded-lg pt-1",
          step.tone === "danger" && "-mt-1 bg-status-danger-bg px-2 pt-2 pb-1.5",
        )}
      >
        <span className="sr-only">{STEP_TONE_LABEL[step.tone]}: </span>
        <span
          data-testid="drawer-activity-line"
          data-actor-account={line.actor?.accountId}
          className={cn("max-w-[72ch] text-ui-base break-words text-text", long && (open ? "whitespace-pre-wrap" : "line-clamp-2"))}
        >
          {line.text}
        </span>
        <span className="flex flex-wrap items-center gap-x-2 text-ui-sm text-text-muted">
          <time dateTime={line.at} title={fullTime(line.at)} className="tabular-nums">
            {relativeTime(line.at, now)}
          </time>
          {actor === null ? null : (
            <span data-testid="drawer-activity-actor" className={HUE_TEXT[STEP_TONE_HUE[step.actor === "owner" ? "accent" : "info"]]}>
              {actor}
            </span>
          )}
          {long ? (
            <button
              type="button"
              data-testid="drawer-activity-more"
              aria-expanded={open}
              onClick={() => setOpen((o) => !o)}
              className="inline-flex min-h-6 items-center rounded-sm text-text-muted underline-offset-2 outline-none hover:text-text hover:underline focus-visible:ring-1 focus-visible:ring-ring"
            >
              {open ? COPY.less : COPY.more}
            </button>
          ) : null}
        </span>
      </div>
    </li>
  );
}

/**
 * A burst of one kind in a row ("4 moves"): one step with the burst's mark, its span of time, and
 * its lines folded under it, one click away. The lines stay in the page while folded (`hidden`),
 * so find-in-page and the e2e read every line.
 */
function ActivityBurst({ item, now, last }: { readonly item: Extract<TimelineItem, { type: "burst" }>; readonly now: number; readonly last: boolean }) {
  const [open, setOpen] = useState(false);
  const label = burstLabel(item.kind, item.entries.length);
  const first = item.entries[0]!.line.at;
  const latest = item.entries[item.entries.length - 1]!.line.at;
  return (
    <li data-testid="drawer-activity-burst" data-kind={item.kind} data-tone={item.tone} data-state={open ? "open" : "closed"} className="relative flex gap-3 pb-4 last:pb-0">
      {last ? null : <span aria-hidden="true" className="absolute top-7 bottom-0 left-3.5 w-px -translate-x-1/2 bg-border" />}
      <StepMark name={item.icon} tone={item.tone} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 pt-1">
        <button
          type="button"
          data-testid="drawer-activity-burst-toggle"
          aria-expanded={open}
          aria-label={open ? COPY.hideBurst(label) : COPY.showBurst(label)}
          onClick={() => setOpen((o) => !o)}
          className="group/burst -mx-1 flex min-h-6 w-fit items-center gap-1.5 rounded-sm px-1 text-left text-ui-base text-text outline-none hover:bg-surface-2 focus-visible:ring-1 focus-visible:ring-ring"
        >
          <span>{label}</span>
          <Icon
            name="chevronRight"
            size="sm"
            aria-hidden="true"
            className={cn("text-text-muted transition-transform duration-(--motion-fast)", open && "rotate-90")}
          />
        </button>
        <time dateTime={latest} title={`${fullTime(first) ?? ""} – ${fullTime(latest) ?? ""}`} className="text-ui-sm text-text-muted tabular-nums">
          {relativeTime(latest, now)}
        </time>
        <ol hidden={!open} className="mt-3 flex flex-col">
          {item.entries.map((entry, i) => (
            <ActivityStepRow key={`${entry.line.at}-${entry.index}`} entry={entry} now={now} last={i === item.entries.length - 1} />
          ))}
        </ol>
      </div>
    </li>
  );
}

/**
 * What agents did to the card with the board tools, and what remote accounts did to it (remote-access
 * Task 11), oldest first, as a timeline on a rail: a tinted mark per kind of step (UI 15), the line
 * (it wraps; a long one folds), when, and who when it was the owner or the steward. Bursts of one
 * kind fold into one step ("5 moves"); failures and warnings never fold.
 */
export function ActivitySection({ activity }: ActivitySectionProps) {
  const now = useMemo(() => Date.now(), [activity]);
  const items = useMemo(() => timelineItems(activity), [activity]);
  if (activity.length === 0) return null;
  return (
    <DrawerSection icon="history" title="Activity" hint={String(activity.length)} data-testid="drawer-activity">
      <ol className="flex flex-col">
        {items.map((item, i) => {
          const last = i === items.length - 1;
          return item.type === "line" ? (
            <ActivityStepRow key={`${item.entry.line.at}-${item.entry.index}`} entry={item.entry} now={now} last={last} />
          ) : (
            <ActivityBurst key={`burst-${item.entries[0]!.index}`} item={item} now={now} last={last} />
          );
        })}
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

const RUN_STATE_TONE: Readonly<Record<CardRunState, StatusTone & StepTone>> = {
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
              <StepMark name={kind.icon} tone={RUN_STATE_TONE[run.state] ?? "neutral"} size="xs" pulse={run.state === "running"} />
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
