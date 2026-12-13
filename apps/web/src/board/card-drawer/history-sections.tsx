import { type CardActivity, type CardRunKind, type CardRunState, type CardRunSummary, CARD_RUNS_SHOWN, durationText } from "@aftermath/contracts";
import { useMemo, useState } from "react";
import { Icon, type IconName } from "@/components/ui/icon";
import { StatusBadge, type StatusTone } from "@/components/ui/status";
import { HUE_TEXT } from "@/components/ui/hue";
import { STEP_TONE_HUE, STEP_TONE_LABEL, StepDot, type StepTone } from "@/components/ui/step-mark";
import { cn } from "@/lib/utils";
import { type ActivityActor, type ActivityEntry, type TimelineItem, burstLabel, newestFirst, timelineItems } from "./activity-kind";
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
 * A timeline step's dot on the rail (UI v2 `CardDrawer` Activity): a 10 px dot in the step's tone,
 * and under it the rail down to the next step (none under the last).
 */
function RailDot({ tone, last }: { readonly tone: StepTone; readonly last: boolean }) {
  return (
    <span aria-hidden="true" className="relative flex w-2.5 shrink-0 justify-center">
      <StepDot tone={tone} className="mt-1.25" />
      {last ? null : <span className="absolute top-4.5 -bottom-2.5 w-px bg-border" />}
    </span>
  );
}

/**
 * One step of the timeline: its dot (how it went, by colour: `step-mark.tsx`), the line
 * (`drawer-activity-line`, the server's words exactly), then when and, for the owner's and the
 * steward's own lines, who. A long line folds to two lines with "Show more".
 */
function ActivityStepRow({ entry, now, last }: { readonly entry: ActivityEntry; readonly now: number; readonly last: boolean }) {
  const { line, step } = entry;
  const [open, setOpen] = useState(false);
  const long = line.text.length > LONG_LINE || line.text.includes("\n");
  const actor = ACTOR_LABEL[step.actor];
  return (
    <li data-testid="drawer-activity-step" data-kind={step.kind} data-tone={step.tone} className="relative flex gap-3 pb-3.5 last:pb-0">
      <RailDot tone={step.tone} last={last} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="sr-only">{STEP_TONE_LABEL[step.tone]}: </span>
        <span
          data-testid="drawer-activity-line"
          data-actor-account={line.actor?.accountId}
          className={cn("max-w-[72ch] text-ui-base break-words text-text", long && (open ? "whitespace-pre-wrap" : "line-clamp-2"))}
        >
          {line.text}
        </span>
        <span className="flex flex-wrap items-center gap-x-1.5 text-ui-sm text-text-muted">
          <time dateTime={line.at} title={fullTime(line.at)} className="tabular-nums">
            {relativeTime(line.at, now)}
          </time>
          {actor === null ? null : (
            <>
              <span aria-hidden="true">·</span>
              <span data-testid="drawer-activity-actor" className={HUE_TEXT[STEP_TONE_HUE[step.actor === "owner" ? "accent" : "info"]]}>
                {actor}
              </span>
            </>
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
  // Newest first, like the timeline: the burst's first entry is its latest.
  const latest = item.entries[0]!.line.at;
  const first = item.entries[item.entries.length - 1]!.line.at;
  return (
    <li data-testid="drawer-activity-burst" data-kind={item.kind} data-tone={item.tone} data-state={open ? "open" : "closed"} className="relative flex gap-3 pb-3.5 last:pb-0">
      <RailDot tone={item.tone} last={last} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <button
          type="button"
          data-testid="drawer-activity-burst-toggle"
          aria-expanded={open}
          aria-label={open ? COPY.hideBurst(label) : COPY.showBurst(label)}
          onClick={() => setOpen((o) => !o)}
          className="group/burst -mx-1 -my-0.5 flex min-h-6 w-fit items-center gap-1.5 rounded-sm px-1 text-left text-ui-base text-text outline-none hover:bg-surface-2 focus-visible:ring-1 focus-visible:ring-ring"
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
        <ol hidden={!open} className="mt-3.5 flex flex-col">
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
 * Task 11), newest first (UI v2 `CardDrawer` Activity), as a timeline on a rail: a dot in the
 * step's tone (UI 15's colours), the line (it wraps; a long one folds), when, and who when it was
 * the owner or the steward. Bursts of one kind fold into one step ("5 moves"); failures and warnings
 * never fold.
 */
export function ActivitySection({ activity }: ActivitySectionProps) {
  const now = useMemo(() => Date.now(), [activity]);
  const items = useMemo(() => newestFirst(timelineItems(activity)), [activity]);
  if (activity.length === 0) return null;
  return (
    <DrawerSection title="Activity" data-testid="drawer-activity">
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

/** C1 unattended §7: the note the card's runs keep (`board_set_progress`); nothing when none. */
export function ProgressSection({ progress }: ProgressSectionProps) {
  if (progress === null || progress.trim() === "") return null;
  return (
    <DrawerSection title={PROGRESS_TITLE} data-testid="drawer-progress">
      <p
        data-testid="drawer-progress-text"
        className="rounded-xl border border-border bg-surface px-4 py-3.5 text-ui-base leading-relaxed break-words whitespace-pre-wrap text-text-muted"
      >
        {progress}
      </p>
    </DrawerSection>
  );
}

/**
 * A run's kind (UI v2 `CardDrawer` Activity): its words, its icon and the icon's colour, the same
 * for every run of the kind: the agent's own runs in the signal, reviews violet, fixes amber,
 * tests teal. `agent`: the card's agent ran it (a review or a test run names no agent).
 */
const RUN_KIND: Readonly<Record<CardRunKind, { readonly label: string; readonly icon: IconName; readonly color: string; readonly agent: boolean }>> = {
  first: { label: "First run", icon: "play", color: "text-status-running", agent: true },
  continue: { label: "Continue", icon: "play", color: "text-status-running", agent: true },
  resume: { label: "Resume", icon: "play", color: "text-status-running", agent: true },
  reply: { label: "Reply", icon: "chat", color: HUE_TEXT.blue, agent: true },
  test: { label: "Tests", icon: "test", color: HUE_TEXT.teal, agent: false },
  setup: { label: "E2E set-up", icon: "settings", color: "text-text-muted", agent: true },
  review: { label: "Review", icon: "review", color: HUE_TEXT.violet, agent: false },
  fix: { label: "Fix", icon: "edit", color: HUE_TEXT.amber, agent: true },
};

/** A run that did not simply end says how it went; a completed one needs no word. */
const RUN_STATE_TONE: Readonly<Record<CardRunState, StatusTone | null>> = {
  pending: "neutral",
  queued: "neutral",
  running: "running",
  completed: null,
  failed: "danger",
  interrupted: "warning",
  stopped: "neutral",
  cancelled: "neutral",
};

/** How long a run took (`18 min`): start to end, or to now while it runs; empty before it started. */
export const runDuration = (run: Pick<CardRunSummary, "state" | "startedAt" | "endedAt">, now: number): string => {
  if (run.startedAt === null) return "";
  const end = run.endedAt !== null ? Date.parse(run.endedAt) : run.state === "running" ? now : Number.NaN;
  const ms = end - Date.parse(run.startedAt);
  return Number.isFinite(ms) ? durationText(ms) : "";
};

export interface RunsSectionProps {
  readonly runs: readonly CardRunSummary[];
  /** The card's agent ("Claude"), named on the runs it made; null: none known. */
  readonly agentName?: string | null;
}

/**
 * The card's runs (UI v2 `CardDrawer` Activity), in the order they ran: one row each with the
 * kind's icon in its colour, what it was, and who ran it and for how long. A run that failed,
 * stopped or is still going says so.
 */
export function RunsSection({ runs, agentName = null }: RunsSectionProps) {
  // Relative times as of the latest read: every snapshot change re-reads the card.
  const now = useMemo(() => Date.now(), [runs]);
  if (runs.length === 0) return null;
  // The server lists the newest first (at most `CARD_RUNS_SHOWN`); the list reads in run order.
  const shown = runs.slice(0, CARD_RUNS_SHOWN).reverse();
  return (
    <DrawerSection title="Runs" data-testid="drawer-runs">
      <ol className="flex flex-col divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
        {shown.map((run) => {
          const kind = RUN_KIND[run.kind] ?? { label: run.kind, icon: "runs", color: "text-text-muted", agent: false };
          const tone = RUN_STATE_TONE[run.state] ?? null;
          const at = run.endedAt ?? run.startedAt ?? run.requestedAt;
          const meta = [kind.agent ? agentName : null, runDuration(run, now)].filter((s): s is string => s !== null && s !== "").join(" · ");
          return (
            <li
              key={run.id}
              data-testid="drawer-run"
              data-kind={run.kind}
              data-state={run.state}
              className="flex min-h-9 items-center gap-2.5 px-3.5 py-1.5 text-ui-base text-text"
            >
              <Icon
                name={kind.icon}
                size="sm"
                aria-hidden="true"
                className={cn("shrink-0", run.state === "failed" ? "text-status-danger" : kind.color)}
              />
              <span className="min-w-0 flex-1 truncate">{kind.label}</span>
              {tone !== null ? <StatusBadge tone={tone}>{RUN_STATE_LABEL[run.state] ?? run.state}</StatusBadge> : null}
              <time
                data-testid="drawer-run-meta"
                dateTime={at}
                title={fullTime(at)}
                className="shrink-0 font-mono text-ui-sm text-text-muted tabular-nums"
              >
                {meta !== "" ? meta : relativeTime(at, now)}
              </time>
            </li>
          );
        })}
      </ol>
    </DrawerSection>
  );
}
