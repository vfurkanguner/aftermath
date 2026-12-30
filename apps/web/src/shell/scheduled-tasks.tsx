import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  accountLabel,
  instantToLocalDateTime,
  localDateTimeToInstant,
  MAIN_E2E_TASK_PROMPT,
  MAIN_E2E_TASK_SCHEDULE,
  MAIN_E2E_TASK_TITLE,
  minIntervalMinutes,
  nextRuns,
  type PermissionMode,
  parseSchedule,
  SCHEDULE_DAILY_CAP_DEFAULT,
  SCHEDULE_PRESETS,
  type ScheduleCardColumn,
  type ScheduledRun,
  type ScheduledTask,
  type ScheduledTaskInput,
  type ScheduleTarget,
  type ScheduleTrigger,
  SHORT_INTERVAL_MINUTES,
} from "@aftermath/contracts";
import { answerArrivals, countWords, useWaitingArrivals } from "@/automations/arrivals-store";
import { type EventDraft, draftOf, eventOf } from "@/automations/event-draft";
import { connectSlack, eventFoot, EventPicker, GITHUB_ACCESS_URL, openWeb, useEventSources } from "@/automations/event-picker";
import { StatusGlyph } from "@/components/run-lamp";
import { Button } from "@/components/ui/button";
import { Combobox } from "@/components/ui/combobox";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { PageBody, PageEmpty, PageHeader } from "@/components/ui/page";
import { SectionGroup } from "@/components/ui/section";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useAccounts } from "@/data/accounts";
import { call } from "@/data/connection";
import { useAgents, useWorkspace } from "@/data/store";
import { openThread } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { useNow } from "@/lib/use-now";
import { openCardTarget } from "@/spotlight/openers";
import { openSettingsTab } from "@/settings/settings-store";
import { agentName, longAgo } from "./sidebar-details";
import { useScheduledLists } from "./global-lists";
import { problemWords, runStatusLabel, runStatusWord, whenLine } from "./global-list-words";
import { SCHEDULED_KIND_ICON, scheduledTaskKind } from "./scheduled-task-kind";

/*
 * Scheduled tasks (spec 2026-12-06-scheduled-tasks-design.md §1): a project's saved prompts run
 * on a schedule, once, or by hand. One Automations entry (the sidebar) opens this dock panel, every
 * project's tasks in a collapsible group each. UI v3 (design `ScheduledSlack`): the 56 px page head
 * (Scheduled, Nightly e2e and New task), a project's rows on one grouped surface, and the neutral
 * empty drawing. The sheet (`ScheduledTaskSheetSlack`) asks for the project ("In"), reads plain words
 * (EN/TR) or cron and shows the next 3 runs as you type, with the same maths the server uses; the
 * run's agent settings fold under More options.
 */

const MINUTE_MS = 60_000;

const tagOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "_tag" in error ? String((error as { _tag: unknown })._tag) : "Error";

/** The owner's time zone: tasks keep it, so "09:00" stays 09:00 here. */
export const localTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** "Mon 7 Dec, 09:00". */
export const whenLabel = (ms: number, tz: string): string =>
  new Date(ms).toLocaleString("en-GB", {
    timeZone: tz,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

const TRIGGER_COPY: Record<ScheduledRun["trigger"], string> = {
  schedule: "Scheduled",
  "catch-up": "Catch-up after sleep",
  manual: "Run now",
  event: "Something happened",
};

const statusTone = (run: ScheduledRun): string =>
  run.status === "failed"
    ? "text-danger"
    : run.status === "done"
      ? "text-ok"
      : run.status === "running" || run.status === "claimed"
        ? "text-text"
        : "text-text-muted";

interface ProjectRef {
  readonly id: string;
  readonly name: string;
}

/** A project's letter tile (the design's 18 px tile): its initial on the pressed fill. */
function ProjectLetter({ name, small = false }: { readonly name: string; readonly small?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center rounded-sm bg-s3-fill-2 text-ui-xs leading-none font-bold text-text",
        small ? "size-3.5" : "size-4.5",
      )}
    >
      {name.slice(0, 1).toLowerCase()}
    </span>
  );
}

/**
 * The last or live run as a quiet label (`.s3-lbl`): a glyph whose shape says the state, then the
 * word. Failed and running read in the text colour; the rest stay muted. The title carries the detail.
 */
function RunPill({ run }: { readonly run: ScheduledRun }) {
  const loud = run.status === "failed" || run.status === "running" || run.status === "claimed" || run.status === "waiting";
  const glyph =
    run.status === "done" ? (
      <Icon name="check" size="auto" className="size-3" />
    ) : run.status === "missed" ? (
      <Icon name="clock" size="auto" className="size-3" />
    ) : run.status === "failed" ? (
      <StatusGlyph state="failed" aria-hidden="true" />
    ) : run.status === "running" || run.status === "claimed" ? (
      <StatusGlyph state="running" aria-hidden="true" />
    ) : run.status === "waiting" ? (
      <StatusGlyph state="needs-you" aria-hidden="true" />
    ) : (
      <StatusGlyph state="idle" aria-hidden="true" />
    );
  return (
    <span
      data-testid="scheduled-row-status"
      data-status={run.status}
      title={runStatusLabel(run)}
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-sm bg-s3-fill px-1.75 text-ui-xs font-medium whitespace-nowrap",
        loud ? "text-text" : "text-s3-muted",
      )}
    >
      {glyph}
      <span>{runStatusWord(run)}</span>
    </span>
  );
}

/** What the task does, at a glance: a 32 px tile, 9 px corners, the soft fill, the glyph in the text colour. */
function TaskKindTile({ task }: { readonly task: ScheduledTask }) {
  const kind = scheduledTaskKind(task);
  return (
    <span
      aria-hidden="true"
      data-testid="scheduled-row-kind"
      data-kind={kind}
      className="inline-flex size-8 shrink-0 items-center justify-center rounded-tile bg-s3-fill text-text"
    >
      <Icon name={SCHEDULED_KIND_ICON[kind]} size="sm" />
    </span>
  );
}

function TaskRow({ task, now, onEdit }: { readonly task: ScheduledTask; readonly now: number; readonly onEdit: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const run = task.activeRun ?? task.lastRun;
  const problem = problemWords(task);
  const mend = async () => {
    if (problem?.fix?.does === "slack") setError(await connectSlack());
    else if (problem?.fix?.does === "github") openWeb(GITHUB_ACCESS_URL);
    else if (problem?.fix?.does === "account" || problem?.fix?.does === "git-account") openSettingsTab("accounts");
    else void call((c) => c.SetScheduledTaskEnabled({ taskId: task.id, enabled: true }));
  };
  // What starts by itself shows when it last did; a run that goes or failed says so.
  const quiet = task.event !== undefined && (run === null || (run.status !== "running" && run.status !== "claimed" && run.status !== "waiting" && run.status !== "failed"));
  const runNow = async () => {
    setError(null);
    const r = await call((c) => c.RunScheduledTaskNow({ taskId: task.id }));
    if (!r.ok) setError(tagOf(r.error) === "ScheduledRunRefused" ? "The previous run is still going." : "Could not start the run.");
  };
  return (
    <li
      data-testid="scheduled-row"
      data-task-id={task.id}
      data-project-id={task.projectId}
      className={cn("flex min-h-14.5 items-center gap-3 px-4 py-2", !task.enabled && problem === null && "opacity-60")}
    >
      <TaskKindTile task={task} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <button
          type="button"
          data-testid="scheduled-row-open"
          onClick={onEdit}
          title={task.prompt}
          className="w-full truncate rounded-sm text-left text-ui-base font-medium text-text outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          {task.title}
        </button>
        {error === null ? (
          <span
            data-testid="scheduled-row-when"
            data-problem={task.problem}
            className={cn("truncate text-ui-sm", problem === null ? "text-s3-muted" : problem.tone === "danger" ? "text-status-danger" : "text-status-warning")}
          >
            {problem?.text ?? whenLine(task, now)}
          </span>
        ) : (
          <span data-testid="scheduled-row-error" role="alert" className="truncate text-ui-sm text-status-danger">
            {error}
          </span>
        )}
      </span>
      {task.loop !== undefined ? (
        <span
          data-testid="scheduled-loop-badge"
          className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-ui-xs text-text-muted"
        >
          Loop
        </span>
      ) : null}
      {problem !== null ? null : quiet ? (
        run === null ? null : (
          <span data-testid="scheduled-row-last" className="shrink-0 text-ui-sm text-s3-muted tabular-nums">
            {longAgo(new Date(run.startedAt ?? run.scheduledFor).toISOString(), now)}
          </span>
        )
      ) : run === null ? null : (
        <RunPill run={run} />
      )}
      {problem?.fix == null ? null : (
        <Button data-testid="scheduled-row-fix" variant="secondary" size="row" className="px-3" onClick={() => void mend()}>
          {problem.fix.label}
        </Button>
      )}
      {task.event !== undefined ? null : <Button
        data-testid="scheduled-run-now"
        variant="quiet"
        size="row"
        aria-label={`Run ${task.title} now`}
        disabled={task.activeRun !== null}
        onClick={() => void runNow()}
        className="px-2.5 font-normal has-[>svg]:px-2.5"
      >
        <Icon name="play" size="auto" className="size-3" />
        Run now
      </Button>}
      <Switch
        data-testid="scheduled-enabled"
        checked={task.enabled}
        aria-label={`${task.title} ${task.enabled ? "on" : "off"}`}
        onCheckedChange={(enabled) => void call((c) => c.SetScheduledTaskEnabled({ taskId: task.id, enabled }))}
      />
    </li>
  );
}

/** A project's tasks: the fold toggle (`.s3-sec`: caret, letter tile, name, count), then its rows. */
function ProjectGroup({
  project,
  count,
  open,
  onOpenChange,
  children,
}: {
  readonly project: ProjectRef;
  readonly count: number;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly children: ReactNode;
}) {
  const bodyId = useId();
  return (
    <section
      data-testid="scheduled-group"
      data-project-id={project.id}
      data-state={open ? "open" : "closed"}
      aria-label={project.name}
      className="flex flex-col gap-2"
    >
      <button
        type="button"
        data-slot="section-toggle"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => onOpenChange(!open)}
        className="flex h-7 max-w-full min-w-0 items-center gap-1.5 self-start rounded-md pr-2 pl-0.5 text-ui-base font-medium text-s3-muted outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <Icon name="chevronDown" size="auto" className={cn("size-3 text-s3-muted transition-transform duration-(--motion-fast)", !open && "-rotate-90")} />
        <ProjectLetter name={project.name} />
        <span className="truncate text-text">{project.name}</span>
        <span data-slot="section-count" className="tabular-nums">
          {count}
        </span>
      </button>
      <div id={bodyId} hidden={!open}>
        <SectionGroup className="overflow-hidden">{children}</SectionGroup>
      </div>
    </section>
  );
}

/** What came in while this Mac slept: nothing of it started by itself. */
function WhileAsleep() {
  const late = useWaitingArrivals().filter((a) => a.late);
  if (late.length === 0) return null;
  const ids = late.map((a) => a.id);
  return (
    <SectionGroup data-testid="automations-late">
      <div className="flex min-h-14.5 items-center gap-3 px-4 py-2">
        <Icon name="sleep" size="md" aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-ui-base font-medium text-text">{late.length} came in while your Mac slept</span>
          <span className="truncate text-ui-sm text-s3-muted">{countWords(late)}</span>
        </span>
        <Button data-testid="automations-late-dismiss" variant="quiet" size="row" className="px-2.5" onClick={() => answerArrivals(ids, false)}>
          Dismiss
        </Button>
        <Button
          variant="secondary"
          size="row"
          className="px-3"
          onClick={() => document.querySelector<HTMLElement>('[data-testid="sidebar-needs-you"], [data-testid="top-bar-needs-you"]')?.click()}
        >
          {ids.length === 1 ? "See it" : "See them"}
        </Button>
        <Button data-testid="automations-late-start" variant="primary" size="row" className="px-3" onClick={() => answerArrivals(ids, true)}>
          {ids.length === 1 ? "Start" : "Start all"}
        </Button>
      </div>
    </SectionGroup>
  );
}

/** The Scheduled dock panel: every project's tasks, a collapsible group per project. */
export function ScheduledPanel() {
  const workspace = useWorkspace();
  const projects = useMemo<ReadonlyArray<ProjectRef>>(
    () => (workspace?.projects ?? []).map(({ project }) => ({ id: project.id, name: project.name })),
    [workspace],
  );
  const lists = useScheduledLists(
    useMemo(() => projects.map((p) => p.id), [projects]),
    true,
  );
  const [editing, setEditing] = useState<{
    readonly projectId: string;
    readonly task: ScheduledTask | null;
    /** A new task of this action (the nightly), else an agent task. */
    readonly action?: "main-e2e";
  } | null>(null);
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const now = useNow();

  const groups = projects
    .map((p) => ({ project: p, list: lists.get(p.id) }))
    .filter(({ list }) => list !== undefined && (list.error !== null || (list.items?.length ?? 0) > 0));
  const loading = projects.some((p) => lists.get(p.id)?.items == null && lists.get(p.id)?.error == null);
  // New task opens the form at once; the form asks which project ("In"), the first by default.
  const first = projects[0];
  const openNew = () => first !== undefined && setEditing({ projectId: first.id, task: null });
  const newTask = (big: boolean) => (
    <Button
      data-testid="scheduled-new"
      variant="primary"
      size="row"
      disabled={first === undefined}
      onClick={openNew}
      className={cn("font-semibold", big ? "h-8 px-3.5 text-ui-base has-[>svg]:px-3.5" : "px-3 has-[>svg]:px-3")}
    >
      <Icon name="add" size="auto" className="size-3" />
      New automation
    </Button>
  );

  return (
    <div data-testid="scheduled-panel" className="flex h-full min-h-0 flex-col bg-bg">
      <PageHeader icon="scheduled" title="Automations">
        <Button
          data-testid="scheduled-new-nightly"
          variant="quiet"
          size="row"
          disabled={first === undefined}
          title="Run the whole e2e suite on main every night; a red night opens one card"
          onClick={() => first !== undefined && setEditing({ projectId: first.id, task: null, action: "main-e2e" })}
          className="px-2.5 font-normal has-[>svg]:px-2.5"
        >
          <Icon name="alarm" size="auto" className="size-3" />
          Nightly e2e
        </Button>
        {newTask(false)}
      </PageHeader>
      {groups.length === 0 ? (
        loading ? (
          <p className="px-6 pt-5.5 text-ui-sm text-s3-muted">Loading…</p>
        ) : (
          <PageEmpty
            data-testid="scheduled-empty"
            icon="scheduled"
            title={projects.length === 0 ? "Add a project first" : "No automations yet"}
            action={projects.length === 0 ? undefined : newTask(true)}
          />
        )
      ) : (
        <PageBody>
          <WhileAsleep />
          {groups.map(({ project, list }) => (
            <ProjectGroup
              key={project.id}
              project={project}
              count={list?.items?.length ?? 0}
              open={!closed.has(project.id)}
              onOpenChange={(open) =>
                setClosed((prev) => {
                  const next = new Set(prev);
                  if (open) next.delete(project.id);
                  else next.add(project.id);
                  return next;
                })
              }
            >
              {list?.error != null ? (
                <p data-testid="scheduled-error" className="px-4 py-3 text-ui-sm text-status-danger">
                  {list.error}
                </p>
              ) : null}
              <ul data-slot="section-group" className="flex flex-col">
                {(list?.items ?? []).map((task) => (
                  <TaskRow key={task.id} task={task} now={now} onEdit={() => setEditing({ projectId: project.id, task })} />
                ))}
              </ul>
            </ProjectGroup>
          ))}
        </PageBody>
      )}
      {editing !== null ? (
        <TaskDialog
          projects={projects}
          projectId={editing.projectId}
          // The live copy, so the run history follows the task's runs while the form is open.
          task={editing.task === null ? null : (lists.get(editing.projectId)?.items?.find((t) => t.id === editing.task?.id) ?? editing.task)}
          {...(editing.action === undefined ? {} : { newAction: editing.action })}
          onClose={() => setEditing(null)}
        />
      ) : null}
    </div>
  );
}

type FieldErrors = Partial<Record<"title" | "prompt" | "schedule" | "runAt" | "account" | "maxTurns" | "dailyCap" | "event" | "form", string>>;

/** How it starts. `cron` holds a one-time run too (its "Once" choice). */
const STARTS: ReadonlyArray<{ readonly id: Exclude<ScheduleTrigger, "once">; readonly label: string }> = [
  { id: "cron", label: "On a schedule" },
  { id: "event", label: "When something happens" },
  { id: "manual", label: "Only by hand" },
];
const TARGETS: ReadonlyArray<{ readonly id: ScheduleTarget; readonly label: string; readonly hint: string }> = [
  { id: "chat", label: "Open a thread", hint: "Each run opens a new thread. It runs unattended (like a card) until you write in it." },
  { id: "card", label: "Create a card", hint: "Each run becomes a card the board can pick up" },
];
const COLUMNS: ReadonlyArray<{ readonly id: ScheduleCardColumn; readonly label: string }> = [
  { id: "todo", label: "To do" },
  { id: "backlog", label: "Backlog" },
];
const MODES: ReadonlyArray<{ readonly id: PermissionMode; readonly label: string }> = [
  { id: "auto", label: "Auto" },
  { id: "ask", label: "Ask" },
  { id: "plan", label: "Plan" },
];

/** The shared segmented control at the design's small size (28 px track, 12 px labels). */
function Segmented<T extends string>({
  value,
  options,
  onChange,
  testId,
  label,
}: {
  readonly value: T;
  readonly options: ReadonlyArray<{ readonly id: T; readonly label: string }>;
  readonly onChange: (v: T) => void;
  readonly testId: string;
  readonly label: string;
}) {
  return (
    <SegmentedControl size="sm" aria-label={label} data-testid={testId} value={value} onValueChange={(v) => onChange(v as T)} className="h-7.5 self-start">
      {options.map((o) => (
        <SegmentedControlItem key={o.id} value={o.id} className="h-6.5 flex-none px-2.5">
          {o.label}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

/** A choice that reads as a chip (`.s3-chip`): the "In" project. */
const chipClass = "inline-flex h-7 w-auto items-center gap-1.5 rounded-md border-0 bg-s3-fill px-2.5 text-ui-sm text-text shadow-none";
const selectClass = "w-full text-ui-base";
const labelClass = "text-ui-sm font-semibold text-text";

function FieldError({ text, testId }: { readonly text: string | undefined; readonly testId: string }) {
  return text === undefined ? null : (
    <p data-testid={testId} role="alert" className="text-ui-sm text-status-danger">
      {text}
    </p>
  );
}

function TaskDialog({
  projects,
  projectId: initialProjectId,
  task,
  newAction,
  onClose,
}: {
  readonly projects: ReadonlyArray<ProjectRef>;
  readonly projectId: string;
  readonly task: ScheduledTask | null;
  /** 2026-12-10: a new task of this action (the nightly e2e on main). */
  readonly newAction?: "main-e2e";
  readonly onClose: () => void;
}) {
  const tz = task?.timezone ?? localTimeZone();
  const agents = useAgents();
  const agent = agents.find((a) => a.id === task?.agent) ?? agents[0];
  const accounts = (useAccounts() ?? []).filter((a) => a.kind === agent?.id);
  const nightly = task === null && newAction === "main-e2e";
  /** A new task's project is picked in the form; a saved task stays in its own. */
  const [projectId, setProjectId] = useState(task?.projectId ?? initialProjectId);
  const project = projects.find((p) => p.id === projectId);
  const [title, setTitle] = useState(task?.title ?? (nightly ? MAIN_E2E_TASK_TITLE : ""));
  const [prompt, setPrompt] = useState(task?.prompt ?? (nightly ? MAIN_E2E_TASK_PROMPT : ""));
  /** 2026-12-08: a harness action task: its prompt is a description, its target fixed. */
  const isAction = task?.action !== undefined || nightly;
  const [trigger, setTrigger] = useState<ScheduleTrigger>(task?.trigger ?? "cron");
  const [scheduleText, setScheduleText] = useState(
    task?.scheduleText ?? task?.cron ?? (nightly ? MAIN_E2E_TASK_SCHEDULE : "every weekday at 9:00"),
  );
  const [runAtText, setRunAtText] = useState(() =>
    instantToLocalDateTime(task?.runAt ?? Math.ceil((Date.now() + 60 * MINUTE_MS) / (15 * MINUTE_MS)) * 15 * MINUTE_MS, tz),
  );
  const [target, setTarget] = useState<ScheduleTarget>(task?.target ?? "chat");
  const [cardColumn, setCardColumn] = useState<ScheduleCardColumn>(task?.cardColumn ?? "todo");
  const [accountId, setAccountId] = useState<string | null>(task?.accountId ?? null);
  const [model, setModel] = useState(task?.model ?? agent?.models.find((m) => m.id === "default")?.id ?? agent?.models[0]?.id ?? "default");
  const [mode, setMode] = useState<PermissionMode>(task?.permissionMode ?? "auto");
  const [maxTurns, setMaxTurns] = useState(task?.maxTurns === null || task === null ? "" : String(task.maxTurns));
  const [dailyCap, setDailyCap] = useState(String(task?.dailyCap ?? SCHEDULE_DAILY_CAP_DEFAULT));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const saved = task?.event;
  const [draft, setDraft] = useState<EventDraft>(() => draftOf(saved));
  const change = useCallback((next: Partial<EventDraft>) => setDraft((was) => ({ ...was, ...next })), []);
  /** The browser was sent to Slack: looked at again until a channel is there. */
  const [connecting, setConnecting] = useState(false);
  const [reached, setReached] = useState(false);
  const sources = useEventSources(projectId, trigger === "event", draft.kind === "slack" && !reached && (connecting || saved === undefined));
  useEffect(() => setReached((sources?.slack.channels.length ?? 0) > 0), [sources]);
  const event = trigger === "event" ? eventOf(draft, sources, saved) : null;
  // An address made here that no automation was made with ends with the form.
  const close = useCallback(() => {
    const made = draft.webhook;
    if (made !== null && !(saved?.kind === "webhook" && saved.hookId === made.hookId)) void call((c) => c.DropWebhook({ hookId: made.hookId }));
    onClose();
  }, [draft.webhook, saved, onClose]);
  /** The run's agent settings fold away (the design shows the essentials only); an error opens them. */
  const [more, setMore] = useState(false);
  const moreShown = more || errors.account !== undefined || errors.maxTurns !== undefined || errors.dailyCap !== undefined;
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // What the schedule says, as the owner types (the server reads it again on save).
  const preview = useMemo(() => {
    if (trigger === "manual") return { kind: "manual" as const };
    if (trigger === "event") return { kind: "event" as const };
    if (trigger === "once") {
      const at = localDateTimeToInstant(runAtText, tz);
      return at === null ? { kind: "error" as const, error: "Pick a date and time." } : { kind: "once" as const, at };
    }
    const parsed = parseSchedule(scheduleText);
    if (!parsed.ok) return { kind: "error" as const, error: parsed.error };
    const now = Date.now();
    return {
      kind: "cron" as const,
      words: parsed.words,
      runs: nextRuns(parsed.spec, tz, now, 3),
      short: (minIntervalMinutes(parsed.spec, tz, now) ?? Number.POSITIVE_INFINITY) < SHORT_INTERVAL_MINUTES,
    };
  }, [trigger, scheduleText, runAtText, tz]);

  const nextRun =
    preview.kind === "cron" && preview.runs[0] !== undefined
      ? `Next run: ${whenLabel(preview.runs[0], tz)}`
      : preview.kind === "once"
        ? `Runs once: ${whenLabel(preview.at, tz)}`
        : preview.kind === "manual"
          ? "Runs only when you press Run now"
          : preview.kind === "event" && task?.lastRun != null
            ? `Last run ${longAgo(new Date(task.lastRun.startedAt ?? task.lastRun.scheduledFor).toISOString(), Date.now())}`
            : preview.kind === "event" && draft.kind !== null
              ? eventFoot(draft.kind, agent === undefined ? "Claude" : agentName(agent.id))
              : "";

  const account = accounts.find((a) => a.id === accountId);

  const save = useCallback(async () => {
    const next: FieldErrors = {};
    if (title.trim() === "") next.title = "Give it a title.";
    if (prompt.trim() === "") next.prompt = "Write what the agent should do.";
    if (preview.kind === "error") next[trigger === "once" ? "runAt" : "schedule"] = preview.error;
    const turns = maxTurns.trim() === "" ? null : Number(maxTurns);
    if (turns !== null && (!Number.isInteger(turns) || turns < 1)) next.maxTurns = "A whole number, 1 or more.";
    const cap = Number(dailyCap);
    if (!Number.isInteger(cap) || cap < 1) next.dailyCap = "A whole number, 1 or more.";
    if (trigger === "event" && event === null) next.event = "Pick what starts it.";
    setErrors(next);
    if (Object.keys(next).length > 0 || agent === undefined) return;
    const input: ScheduledTaskInput = {
      ...(task === null ? {} : { id: task.id }),
      projectId,
      title,
      prompt,
      trigger,
      ...(trigger === "cron" ? { scheduleText } : {}),
      ...(event === null ? {} : { event }),
      ...(trigger === "once" && preview.kind === "once" ? { runAt: preview.at } : {}),
      timezone: tz,
      target,
      cardColumn,
      agent: agent.id,
      model,
      accountId: account?.id ?? null,
      permissionMode: mode,
      maxTurns: turns,
      dailyCap: cap,
      ...(nightly ? { action: "main-e2e" as const } : {}),
    };
    setBusy(true);
    const r = await call((c) => c.SaveScheduledTask({ task: input }));
    if (!alive.current) return;
    setBusy(false);
    if (r.ok) return close();
    const e = r.error as { _tag?: string; field?: string; message?: string };
    if (e._tag === "ScheduleInvalid" && e.field !== undefined) {
      const field = e.field === "timezone" ? "form" : (e.field as keyof FieldErrors);
      setErrors({ [field]: e.message ?? "Not valid." });
    } else {
      setErrors({ form: tagOf(r.error) === "NotFound" ? "That model or project is gone." : "Could not save it." });
    }
  }, [title, prompt, preview, trigger, maxTurns, dailyCap, agent, task, projectId, scheduleText, tz, target, cardColumn, model, account, mode, nightly, event, close]);

  const remove = async () => {
    if (task === null) return;
    setBusy(true);
    const r = await call((c) => c.DeleteScheduledTask({ taskId: task.id }));
    if (!alive.current) return;
    setBusy(false);
    if (r.ok) return close();
    setConfirmDelete(false);
    setErrors({ form: "Could not delete it." });
  };

  return (
    <Dialog open onOpenChange={(o) => (o ? undefined : close())}>
      <DialogContent
        data-testid="scheduled-dialog"
        showCloseButton={false}
        aria-describedby={undefined}
        className="flex max-h-5/6 flex-col gap-0 overflow-hidden rounded-dialog border-sidebar-line bg-bg p-0 sm:max-w-140"
      >
        <header className="flex shrink-0 items-start gap-3 pt-4.5 pr-3.5 pb-3.5 pl-6">
          <DialogTitle className="min-w-0 flex-1 text-ui-headline font-bold text-text">
            {task === null ? (nightly ? "New nightly e2e" : "New automation") : task.title}
          </DialogTitle>
          <DialogClose asChild>
            <Button variant="quiet" size="icon-compact" aria-label="Close">
              <Icon name="close" />
            </Button>
          </DialogClose>
        </header>

        <div className="flex min-h-0 flex-1 flex-col gap-4.5 overflow-y-auto px-6 pt-1 pb-5.5">
          <div className="flex items-center gap-2 text-ui-sm text-s3-muted">
            <span>In</span>
            {task === null && projects.length > 1 ? (
              <Combobox
                data-testid="scheduled-project"
                aria-label="Project"
                size="sm"
                icon="folder"
                className={chipClass}
                searchPlaceholder="Search projects…"
                emptyText="No projects match"
                options={projects.map((p) => ({ value: p.id, label: p.name, icon: "folder" as const, testId: "scheduled-project-item", data: { "data-project-id": p.id } }))}
                value={projectId}
                onValueChange={setProjectId}
              />
            ) : (
              <span data-testid="scheduled-project" className={chipClass}>
                <Icon name="folder" size="auto" className="size-3 text-s3-muted" />
                {project?.name ?? "Project"}
              </span>
            )}
          </div>

          <label className="flex flex-col gap-1.5">
            <span className={labelClass}>Title</span>
            <Input data-testid="scheduled-title" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} className="text-ui-base" placeholder="Daily report" />
            <FieldError text={errors.title} testId="scheduled-title-error" />
          </label>
          {isAction ? (
            // 2026-12-08: a harness action (the weekly follow-ups batch): no prompt, no agent turn.
            <p data-testid="scheduled-action" className="rounded-field bg-s3-fill px-3 py-2.5 text-ui-sm text-s3-muted">
              {task?.prompt ?? prompt}
            </p>
          ) : (
            <label className="flex flex-col gap-1.5">
              <span className={labelClass}>What {agent === undefined ? "Claude" : agentName(agent.id)} should do</span>
              <Textarea
                data-testid="scheduled-prompt"
                value={prompt}
                rows={4}
                onChange={(e) => setPrompt(e.target.value)}
                className="min-h-21 resize-none py-2.5 text-ui-base leading-5"
                placeholder="Summarise yesterday's commits on {{date}}…"
              />
              {trigger === "event" ? null : (
                <span className="text-ui-sm text-s3-muted">
                  Placeholders: <span className="font-mono text-ui-xs">date · time · lastRunAt · project</span>
                </span>
              )}
              <FieldError text={errors.prompt} testId="scheduled-prompt-error" />
            </label>
          )}

          <div className="flex flex-col gap-2">
            <span className={labelClass}>Starts</span>
            <Segmented
              value={trigger === "once" ? "cron" : trigger}
              options={isAction ? STARTS.filter((s) => s.id !== "event") : STARTS}
              onChange={setTrigger}
              testId="scheduled-trigger"
              label="Starts"
            />
            {trigger === "event" ? <EventPicker draft={draft} sources={sources} saved={saved} connecting={connecting} onConnecting={() => setConnecting(true)} onChange={change} /> : null}
            {trigger === "cron" || trigger === "once" ? (
              <>
                {trigger === "cron" ? (
                  <Input
                    data-testid="scheduled-schedule"
                    aria-label="Schedule"
                    value={scheduleText}
                    onChange={(e) => setScheduleText(e.target.value)}
                    className="text-ui-base"
                    placeholder="every weekday at 9:00 · hafta içi her gün 09:00 · 0 9 * * 1-5"
                  />
                ) : (
                  <Input
                    data-testid="scheduled-run-at"
                    aria-label="Run at"
                    type="datetime-local"
                    value={runAtText}
                    onChange={(e) => setRunAtText(e.target.value)}
                    className="text-ui-base"
                  />
                )}
                <div className="flex flex-wrap gap-1.5">
                  {SCHEDULE_PRESETS.map((p) => {
                    const on = trigger === "cron" && scheduleText.trim().toLowerCase() === p.text;
                    return (
                      <button
                        key={p.label}
                        type="button"
                        data-testid="scheduled-preset"
                        aria-pressed={on}
                        onClick={() => {
                          setTrigger("cron");
                          setScheduleText(p.text);
                        }}
                        className={cn(
                          "h-7 rounded-md px-2.5 text-ui-sm text-text outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                          on ? "bg-s3-fill" : "shadow-hairline hover:bg-s3-fill",
                        )}
                      >
                        {p.label}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    data-testid="scheduled-once"
                    aria-pressed={trigger === "once"}
                    onClick={() => setTrigger(trigger === "once" ? "cron" : "once")}
                    className={cn(
                      "h-7 rounded-md px-2.5 text-ui-sm text-text outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                      trigger === "once" ? "bg-s3-fill" : "shadow-hairline hover:bg-s3-fill",
                    )}
                  >
                    Once
                  </button>
                </div>
              </>
            ) : null}
            <div data-testid="scheduled-preview" className="flex flex-col gap-1 text-ui-sm text-s3-muted">
              {preview.kind === "error" ? (
                <span data-testid="scheduled-preview-error" className="text-status-danger">
                  {preview.error}
                </span>
              ) : preview.kind === "manual" || preview.kind === "event" ? null : preview.kind === "once" ? (
                <span className="flex items-center gap-1.5">
                  <StatusGlyph state="scheduled" aria-hidden="true" />
                  Once on {whenLabel(preview.at, tz)}
                </span>
              ) : (
                <>
                  <span className="flex min-w-0 items-center gap-1.5">
                    <StatusGlyph state="scheduled" aria-hidden="true" />
                    <span data-testid="scheduled-preview-words" className="shrink-0 text-text">
                      {preview.words}
                    </span>
                    <ul data-testid="scheduled-preview-runs" className="flex min-w-0 truncate font-mono text-ui-xs">
                      {preview.runs.map((ms) => (
                        <li key={ms} className="whitespace-nowrap">
                          <span aria-hidden="true" className="px-1.5">
                            ·
                          </span>
                          {whenLabel(ms, tz)}
                        </li>
                      ))}
                    </ul>
                  </span>
                  {preview.short ? (
                    <span data-testid="scheduled-preview-short" className="text-status-warning">
                      Runs more often than every {SHORT_INTERVAL_MINUTES} minutes: each run uses a slot and tokens.
                    </span>
                  ) : null}
                </>
              )}
            </div>
            <FieldError text={errors.schedule ?? errors.runAt ?? errors.event} testId="scheduled-schedule-error" />
          </div>

          {isAction || (trigger === "event" && target === "chat" && !moreShown) ? null : (
            <div className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-3">
                <span className={labelClass}>Each run</span>
                <Segmented value={target} options={TARGETS} onChange={setTarget} testId="scheduled-target" label="Each run" />
              </div>
              {target === "card" ? (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-ui-sm text-s3-muted">Put it in</span>
                  <Segmented value={cardColumn} options={COLUMNS} onChange={setCardColumn} testId="scheduled-card-column" label="Card column" />
                </div>
              ) : null}
            </div>
          )}

          <div className="flex flex-col gap-3">
            <button
              type="button"
              data-testid="scheduled-more"
              aria-expanded={moreShown}
              onClick={() => setMore(!moreShown)}
              className="flex h-7 items-center gap-1.5 self-start rounded-md pr-2 pl-0.5 text-ui-sm font-medium text-s3-muted outline-none hover:bg-s3-fill hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <Icon name="chevronDown" size="auto" className={cn("size-3 transition-transform duration-(--motion-fast)", !moreShown && "-rotate-90")} />
              More options
            </button>
            {moreShown ? (
              <div className="grid grid-cols-2 gap-x-4 gap-y-3.5">
                {accounts.length > 1 ? (
                  <label className="flex flex-col gap-1.5">
                    <span className={labelClass}>Account</span>
                    <Combobox
                      data-testid="scheduled-account"
                      aria-label="Account"
                      className={selectClass}
                      searchPlaceholder="Search accounts…"
                      emptyText="No accounts match"
                      options={[
                        { value: "__default", label: "Default account", icon: "account" as const },
                        ...accounts.map((a) => ({ value: a.id, label: accountLabel(a), description: a.identity?.email, keywords: a.identity?.email ? [a.identity.email] : [], icon: "account" as const })),
                      ]}
                      value={account?.id ?? "__default"}
                      onValueChange={(v) => setAccountId(v === "__default" ? null : v)}
                    />
                    <FieldError text={errors.account} testId="scheduled-account-error" />
                  </label>
                ) : null}
                {agent !== undefined && agent.models.length > 1 ? (
                  <label className="flex flex-col gap-1.5">
                    <span className={labelClass}>Model</span>
                    <Combobox
                      data-testid="scheduled-model"
                      aria-label="Model"
                      className={selectClass}
                      icon="model"
                      searchPlaceholder="Search models…"
                      emptyText="No models match"
                      options={agent.models.map((m) => ({ value: m.id, label: m.label, keywords: [m.id] }))}
                      value={model}
                      onValueChange={setModel}
                    />
                  </label>
                ) : null}
                <label className="flex flex-col gap-1.5">
                  <span className={labelClass}>Permission mode</span>
                  <Select value={mode} onValueChange={(v) => setMode(v as PermissionMode)}>
                    <SelectTrigger data-testid="scheduled-mode" className={selectClass}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {MODES.map((m) => (
                        <SelectItem key={m.id} value={m.id}>
                          {m.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
                <label className="flex flex-col gap-1.5">
                  <span className={labelClass}>Max turns</span>
                  <Input data-testid="scheduled-max-turns" inputMode="numeric" value={maxTurns} onChange={(e) => setMaxTurns(e.target.value)} className="text-ui-base" placeholder="No limit" />
                  <FieldError text={errors.maxTurns} testId="scheduled-max-turns-error" />
                </label>
                <label className="flex flex-col gap-1.5">
                  <span className={labelClass}>Runs per day at most</span>
                  <Input data-testid="scheduled-daily-cap" inputMode="numeric" value={dailyCap} onChange={(e) => setDailyCap(e.target.value)} className="text-ui-base" />
                  <FieldError text={errors.dailyCap} testId="scheduled-daily-cap-error" />
                </label>
              </div>
            ) : null}
          </div>
          {errors.form !== undefined ? (
            <p data-testid="scheduled-form-error" role="alert" className="text-ui-sm text-status-danger">
              {errors.form}
            </p>
          ) : null}
          {task !== null ? <RunHistory task={task} projectId={projectId} onOpen={close} /> : null}
        </div>

        <footer className="flex shrink-0 items-center gap-2 border-t border-sidebar-line px-5 py-3.5">
          <span data-testid="scheduled-next-run" className="min-w-0 flex-1 truncate text-ui-sm text-s3-muted">
            {nextRun}
          </span>
          {task !== null ? (
            <Button data-testid="scheduled-delete" variant="quiet" size="row" disabled={busy} onClick={() => setConfirmDelete(true)} className="px-3">
              Delete
            </Button>
          ) : null}
          <Button variant="outline" size="row" onClick={close} disabled={busy} className="px-3 font-semibold">
            Cancel
          </Button>
          <Button data-testid="scheduled-save" variant="primary" size="row" onClick={() => void save()} disabled={busy || project === undefined || (trigger === "event" && event === null)} className="px-3 font-semibold">
            {task === null ? "Create" : "Save"}
          </Button>
        </footer>
      </DialogContent>
      {confirmDelete && task !== null ? (
        <Dialog open onOpenChange={setConfirmDelete}>
          <DialogContent showCloseButton={false} className="gap-0 rounded-dialog border-sidebar-line p-6 sm:max-w-105">
            <DialogTitle className="leading-6">Delete “{task.title}”?</DialogTitle>
            <DialogDescription className="mt-1.5">{task.event?.kind === "webhook" ? "Its address stops working. Threads it started stay." : "Threads it started stay."}</DialogDescription>
            <div className="mt-6 flex justify-end gap-2">
              <Button variant="quiet" size="row" className="px-3" onClick={() => setConfirmDelete(false)}>
                Cancel
              </Button>
              <Button data-testid="scheduled-delete-confirm" variant="destructive" size="row" className="px-3 font-semibold" disabled={busy} onClick={() => void remove()}>
                Delete
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </Dialog>
  );
}

function RunHistory({ task, projectId, onOpen }: { readonly task: ScheduledTask; readonly projectId: string; readonly onOpen: () => void }) {
  const [runs, setRuns] = useState<ReadonlyArray<ScheduledRun> | null>(null);
  // Read again whenever the task's live state moves (a run started or ended).
  const stamp = `${task.lastRun?.id ?? ""}:${task.lastRun?.status ?? ""}:${task.activeRun?.status ?? ""}`;
  useEffect(() => {
    let live = true;
    void call((c) => c.ListScheduledTaskRuns({ taskId: task.id, limit: 30 })).then((r) => {
      if (live && r.ok) setRuns(r.value);
    });
    return () => {
      live = false;
    };
  }, [task.id, stamp]);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between">
        <span className={labelClass}>Runs</span>
        {task.totalTokens > 0 ? <span className="text-ui-sm text-s3-muted">{task.totalTokens.toLocaleString()} tokens in all</span> : null}
      </div>
      {runs === null ? (
        <p className="text-ui-sm text-s3-muted">Loading…</p>
      ) : runs.length === 0 ? (
        <p data-testid="scheduled-history-empty" className="text-ui-sm text-s3-muted">
          No runs yet.
        </p>
      ) : (
        <ul data-testid="scheduled-history" className="flex max-h-48 flex-col overflow-y-auto rounded-card border border-sidebar-line bg-surface text-ui-sm">
          {runs.map((run) => (
            <li
              key={run.id}
              data-testid="scheduled-history-row"
              data-status={run.status}
              className="flex min-h-9 items-center gap-2 px-3 [&+&]:border-t [&+&]:border-sidebar-line"
            >
              <span className={cn("shrink-0 text-text", run.from === undefined ? "w-32" : "w-20")} title={whenLabel(run.startedAt ?? run.scheduledFor, task.timezone)}>
                {run.from === undefined ? whenLabel(run.startedAt ?? run.scheduledFor, task.timezone) : longAgo(new Date(run.startedAt ?? run.scheduledFor).toISOString(), Date.now())}
              </span>
              {run.from === undefined ? (
                <span className="w-28 shrink-0 truncate text-ui-xs text-s3-muted">{TRIGGER_COPY[run.trigger]}</span>
              ) : (
                <span data-testid="scheduled-history-from" title={run.from.title} className="min-w-0 flex-1 truncate text-s3-muted">
                  {run.from.who}, “{run.from.title}”
                </span>
              )}
              <span className={cn("truncate", run.from === undefined ? "min-w-0 flex-1" : "max-w-48 shrink-0", statusTone(run))} title={run.error ?? (run.from === undefined ? undefined : runStatusLabel(run))}>
                {run.from === undefined ? runStatusLabel(run) : runStatusWord(run)}
                {run.error !== null && run.status === "failed" ? `: ${run.error}` : ""}
              </span>
              {run.threadId !== null ? (
                <Button
                  data-testid="scheduled-history-open-chat"
                  variant="quiet"
                  size="xs"
                  onClick={() => {
                    onOpen();
                    openThread(run.threadId as string, projectId);
                  }}
                >
                  Open thread
                </Button>
              ) : run.cardId !== null ? (
                <Button
                  data-testid="scheduled-history-open-card"
                  variant="quiet"
                  size="xs"
                  onClick={() => {
                    onOpen();
                    openCardTarget(run.cardId as string, projectId);
                  }}
                >
                  Open card
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
