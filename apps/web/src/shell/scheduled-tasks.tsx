import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { StatusGlyph } from "@/components/run-lamp";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { CollapsibleSection } from "@/components/ui/section";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { useAccounts } from "@/data/accounts";
import { call } from "@/data/connection";
import { useAgents, useWorkspace } from "@/data/store";
import { openThread } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { useNow } from "@/lib/use-now";
import { openCardTarget } from "@/spotlight/openers";
import { useScheduledLists } from "./global-lists";
import { runStatusLabel, runStatusWord, whenLine } from "./global-list-words";
import { SCHEDULED_KIND_ICON, scheduledTaskKind } from "./scheduled-task-kind";

/*
 * Scheduled tasks (spec 2026-12-06-scheduled-tasks-design.md §1): a project's saved prompts run
 * on a schedule, once, or by hand. One Scheduled entry (the rail) opens this dock panel, every
 * project's tasks in a collapsible section each. UI v2 (docs/design/ui-v2/Scheduled.dc.html,
 * ScheduledTaskDialog.dc.html): a 20 px title and its line, Nightly e2e and New task on the right;
 * a project's rows on one rounded surface. The form asks for the project ("In"), reads plain words
 * (EN/TR) or cron and shows the next 3 runs as you type, with the same maths the server uses.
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

/** A project's letter tile (the design's `.tile`): its initial on the raised fill. */
function ProjectLetter({ name, small = false }: { readonly name: string; readonly small?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center bg-surface-2 font-semibold text-text",
        small ? "size-3.5 rounded-sm text-ui-xs leading-none" : "size-4.5 rounded-sm text-ui-xs leading-none",
      )}
    >
      {name.slice(0, 1).toLowerCase()}
    </span>
  );
}

/**
 * The last or live run as a quiet pill: a glyph whose shape says the state, then the word. Failed,
 * running and waiting read in the text colour; the rest stay muted. The title carries the detail.
 */
function RunPill({ run }: { readonly run: ScheduledRun }) {
  const loud = run.status === "failed" || run.status === "running" || run.status === "claimed" || run.status === "waiting";
  const glyph =
    run.status === "done" ? (
      <Icon name="check" size="sm" />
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
        "inline-flex h-5.5 shrink-0 items-center gap-1.5 rounded-md bg-surface-2 px-2 text-ui-xs whitespace-nowrap",
        loud ? "text-text" : "text-text-muted",
      )}
    >
      {glyph}
      <span>{runStatusWord(run)}</span>
    </span>
  );
}

/**
 * What the task does, at a glance (design sync 2026-12-14): a 32 px tile, 9 px corners, the
 * canvas's hover wash (`--sb-hover`) with the glyph in the muted text colour, in every theme.
 */
function TaskKindTile({ task }: { readonly task: ScheduledTask }) {
  const kind = scheduledTaskKind(task);
  return (
    <span
      aria-hidden="true"
      data-testid="scheduled-row-kind"
      data-kind={kind}
      className="inline-flex size-8 shrink-0 items-center justify-center rounded-tile bg-sidebar-hover text-text-muted"
    >
      <Icon name={SCHEDULED_KIND_ICON[kind]} size="md" />
    </span>
  );
}

function TaskRow({ task, now, onEdit }: { readonly task: ScheduledTask; readonly now: number; readonly onEdit: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const run = task.activeRun ?? task.lastRun;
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
      className="flex min-h-15 items-center gap-3 py-2 pr-3 pl-4"
    >
      <TaskKindTile task={task} />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <button
          type="button"
          data-testid="scheduled-row-open"
          onClick={onEdit}
          title={task.prompt}
          className={cn(
            "w-full truncate rounded-sm text-left text-ui-base outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50",
            task.enabled ? "text-text" : "text-text-muted",
          )}
        >
          {task.title}
        </button>
        {error === null ? (
          <span data-testid="scheduled-row-when" className="truncate text-ui-sm text-text-muted">
            {whenLine(task, now)}
          </span>
        ) : (
          <span data-testid="scheduled-row-error" role="alert" className="truncate text-ui-sm text-status-danger">
            {error}
          </span>
        )}
      </span>
      {run === null ? null : <RunPill run={run} />}
      <Button
        data-testid="scheduled-run-now"
        variant="ghost"
        size="sm"
        aria-label={`Run ${task.title} now`}
        disabled={task.activeRun !== null}
        onClick={() => void runNow()}
        className="h-7 gap-1.5 px-2 text-ui-sm font-normal text-text-muted has-[>svg]:px-2"
      >
        <Icon name="play" size="sm" />
        Run now
      </Button>
      <Switch
        data-testid="scheduled-enabled"
        checked={task.enabled}
        aria-label={`${task.title} ${task.enabled ? "on" : "off"}`}
        onCheckedChange={(enabled) => void call((c) => c.SetScheduledTaskEnabled({ taskId: task.id, enabled }))}
      />
    </li>
  );
}

/** The Scheduled dock panel: every project's tasks, a collapsible section per project. */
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
  const newTask = (
    <Button
      data-testid="scheduled-new"
      variant="primary"
      size="sm"
      disabled={first === undefined}
      onClick={() => first !== undefined && setEditing({ projectId: first.id, task: null })}
      className="h-7.5 gap-1.5 rounded-lg px-3 text-ui-sm has-[>svg]:px-3"
    >
      <Icon name="add" size="sm" />
      New task
    </Button>
  );

  return (
    <div data-testid="scheduled-panel" className="h-full min-h-0 overflow-y-auto bg-bg">
      <div className="mx-auto flex max-w-205 flex-col gap-7 px-8 pt-8 pb-12">
        <header className="flex items-center gap-2">
          <div className="mr-auto flex min-w-0 flex-col gap-1">
            <h2 className="screen-title truncate font-semibold text-text">Scheduled tasks</h2>
            <span className="text-ui-sm text-text-muted">Saved prompts that run on a schedule, once, or when you press Run now</span>
          </div>
          <Button
            data-testid="scheduled-new-nightly"
            variant="ghost"
            size="sm"
            disabled={first === undefined}
            title="Run the whole e2e suite on main every night; a red night opens one card"
            onClick={() => first !== undefined && setEditing({ projectId: first.id, task: null, action: "main-e2e" })}
            className="h-7.5 gap-1.5 rounded-lg px-2.5 text-ui-sm font-normal text-text-muted has-[>svg]:px-2.5"
          >
            <Icon name="alarm" size="sm" />
            Nightly e2e
          </Button>
          {newTask}
        </header>
        {groups.length === 0 ? (
          loading ? (
            <p className="text-ui-sm text-text-muted">Loading…</p>
          ) : (
            <EmptyState
              data-testid="scheduled-empty"
              icon="scheduled"
              title="No scheduled tasks"
              description={projects.length === 0 ? "Add a project first, then run a saved prompt in it on a schedule." : "Run a saved prompt on a schedule, once, or by hand."}
              action={projects.length === 0 ? undefined : newTask}
            />
          )
        ) : (
          groups.map(({ project, list }) => (
            <CollapsibleSection
              key={project.id}
              data-testid="scheduled-group"
              data-project-id={project.id}
              title={project.name}
              leading={<ProjectLetter name={project.name} />}
              count={list?.items?.length ?? 0}
              grouped={false}
              className="gap-2"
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
              <Card className="overflow-hidden rounded-2xl">
                {list?.error != null ? (
                  <p data-testid="scheduled-error" className="px-4 py-3 text-ui-sm text-status-danger">
                    {list.error}
                  </p>
                ) : null}
                <ul className="divide-y divide-border">
                  {(list?.items ?? []).map((task) => (
                    <TaskRow key={task.id} task={task} now={now} onEdit={() => setEditing({ projectId: project.id, task })} />
                  ))}
                </ul>
              </Card>
            </CollapsibleSection>
          ))
        )}
      </div>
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

type FieldErrors = Partial<Record<"title" | "prompt" | "schedule" | "runAt" | "account" | "maxTurns" | "dailyCap" | "form", string>>;

const TRIGGERS: ReadonlyArray<{ readonly id: ScheduleTrigger; readonly label: string }> = [
  { id: "cron", label: "Repeat" },
  { id: "once", label: "Once" },
  { id: "manual", label: "Only by hand" },
];
const TARGETS: ReadonlyArray<{ readonly id: ScheduleTarget; readonly label: string; readonly hint: string }> = [
  { id: "chat", label: "Open a chat", hint: "Each run opens a new chat. It runs unattended (like a card) until you write in it." },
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
    <SegmentedControl aria-label={label} data-testid={testId} value={value} onValueChange={(v) => onChange(v as T)} className="h-7 self-start">
      {options.map((o) => (
        <SegmentedControlItem key={o.id} value={o.id} className="h-6 min-w-0 px-2 text-ui-sm">
          {o.label}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

const inputClass =
  "h-8.5 w-full rounded-lg border border-border bg-bg px-2.5 text-ui-base text-text outline-none placeholder:text-text-muted focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50";
const selectClass = "h-8.5 w-full rounded-lg bg-bg text-ui-base";
const labelClass = "text-ui-sm font-medium text-text";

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
          : "";

  const account = accounts.find((a) => a.id === accountId);

  const save = useCallback(async () => {
    const next: FieldErrors = {};
    if (title.trim() === "") next.title = "Give the task a title.";
    if (prompt.trim() === "") next.prompt = "Write what the agent should do.";
    if (preview.kind === "error") next[trigger === "once" ? "runAt" : "schedule"] = preview.error;
    const turns = maxTurns.trim() === "" ? null : Number(maxTurns);
    if (turns !== null && (!Number.isInteger(turns) || turns < 1)) next.maxTurns = "A whole number, 1 or more.";
    const cap = Number(dailyCap);
    if (!Number.isInteger(cap) || cap < 1) next.dailyCap = "A whole number, 1 or more.";
    setErrors(next);
    if (Object.keys(next).length > 0 || agent === undefined) return;
    const input: ScheduledTaskInput = {
      ...(task === null ? {} : { id: task.id }),
      projectId,
      title,
      prompt,
      trigger,
      ...(trigger === "cron" ? { scheduleText } : {}),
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
    if (r.ok) return onClose();
    const e = r.error as { _tag?: string; field?: string; message?: string };
    if (e._tag === "ScheduleInvalid" && e.field !== undefined) {
      const field = e.field === "timezone" ? "form" : (e.field as keyof FieldErrors);
      setErrors({ [field]: e.message ?? "Not valid." });
    } else {
      setErrors({ form: tagOf(r.error) === "NotFound" ? "That model or project is gone." : "Could not save the task." });
    }
  }, [title, prompt, preview, trigger, maxTurns, dailyCap, agent, task, projectId, scheduleText, tz, target, cardColumn, model, account, mode, nightly, onClose]);

  const remove = async () => {
    if (task === null) return;
    setBusy(true);
    const r = await call((c) => c.DeleteScheduledTask({ taskId: task.id }));
    if (!alive.current) return;
    setBusy(false);
    if (r.ok) onClose();
    else setErrors({ form: "Could not delete the task." });
  };

  return (
    <Dialog open onOpenChange={(o) => (o ? undefined : onClose())}>
      <DialogContent
        data-testid="scheduled-dialog"
        showCloseButton={false}
        className="flex max-h-5/6 flex-col gap-0 overflow-hidden rounded-2xl border-border bg-surface p-0 sm:max-w-150"
      >
        <header className="flex shrink-0 items-start gap-3 pt-5 pr-4 pb-4 pl-6">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <DialogTitle className="text-ui-lg leading-tight font-semibold text-text">
              {task === null ? (nightly ? "New nightly e2e" : "New scheduled task") : "Scheduled task"}
            </DialogTitle>
            <DialogDescription className="text-ui-sm text-text-muted">A saved prompt that runs on a schedule, once, or when you press Run now</DialogDescription>
          </div>
          <DialogClose asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Close" className="text-text-muted">
              <Icon name="close" />
            </Button>
          </DialogClose>
        </header>

        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-6 pt-1 pb-6">
          <div className="flex items-center gap-2 text-ui-sm text-text-muted">
            <span>In</span>
            {task === null && projects.length > 1 ? (
              <Select value={projectId} onValueChange={setProjectId}>
                <SelectTrigger data-testid="scheduled-project" aria-label="Project" size="sm" className="h-6 gap-1.5 rounded-md px-2 text-ui-sm text-text">
                  <ProjectLetter name={project?.name ?? "?"} small />
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {projects.map((p) => (
                    <SelectItem key={p.id} value={p.id} data-testid="scheduled-project-item" data-project-id={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <span data-testid="scheduled-project" className="inline-flex h-6 items-center gap-1.5 rounded-md border border-border px-2 text-text">
                <ProjectLetter name={project?.name ?? "?"} small />
                {project?.name ?? "Project"}
              </span>
            )}
          </div>

          <label className="flex flex-col gap-1.5">
            <span className={labelClass}>Title</span>
            <input data-testid="scheduled-title" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} className={inputClass} placeholder="Daily report" />
            <FieldError text={errors.title} testId="scheduled-title-error" />
          </label>
          {isAction ? (
            // 2026-12-08: a harness action (the weekly follow-ups batch): no prompt, no agent turn.
            <p data-testid="scheduled-action" className="rounded-lg bg-surface-2 px-3.5 py-3 text-ui-sm text-text-muted">
              {task?.prompt ?? prompt}
            </p>
          ) : (
            <label className="flex flex-col gap-1.5">
              <span className={labelClass}>Prompt</span>
              <textarea
                data-testid="scheduled-prompt"
                value={prompt}
                rows={5}
                onChange={(e) => setPrompt(e.target.value)}
                className={cn(inputClass, "h-auto resize-none py-2.5 leading-5")}
                placeholder="Summarise yesterday's commits on {{date}}…"
              />
              <span className="text-ui-sm text-text-muted">
                Placeholders: <span className="font-mono">{"{{date}}, {{time}}, {{lastRunAt}}, {{project}}"}</span>
              </span>
              <FieldError text={errors.prompt} testId="scheduled-prompt-error" />
            </label>
          )}

          <Separator />

          <div className="flex flex-col gap-2.5">
            <span className={labelClass}>When</span>
            <Segmented value={trigger} options={TRIGGERS} onChange={setTrigger} testId="scheduled-trigger" label="When" />
            {trigger === "cron" ? (
              <>
                <input
                  data-testid="scheduled-schedule"
                  aria-label="Schedule"
                  value={scheduleText}
                  onChange={(e) => setScheduleText(e.target.value)}
                  className={inputClass}
                  placeholder="every weekday at 9:00 · hafta içi her gün 09:00 · 0 9 * * 1-5"
                />
                <div className="flex flex-wrap gap-1.5">
                  {SCHEDULE_PRESETS.map((p) => {
                    const on = scheduleText.trim().toLowerCase() === p.text;
                    return (
                      <button
                        key={p.label}
                        type="button"
                        data-testid="scheduled-preset"
                        aria-pressed={on}
                        onClick={() => setScheduleText(p.text)}
                        className={cn(
                          "h-6.5 rounded-md border border-border px-2.5 text-ui-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                          on ? "bg-surface-2 text-text" : "text-text-muted hover:bg-surface-2 hover:text-text",
                        )}
                      >
                        {p.label}
                      </button>
                    );
                  })}
                </div>
              </>
            ) : trigger === "once" ? (
              <input
                data-testid="scheduled-run-at"
                aria-label="Run at"
                type="datetime-local"
                value={runAtText}
                onChange={(e) => setRunAtText(e.target.value)}
                className={inputClass}
              />
            ) : null}
            <div data-testid="scheduled-preview" className="flex flex-col gap-2 rounded-lg bg-surface-2 px-3.5 py-3 text-ui-base">
              {preview.kind === "error" ? (
                <span data-testid="scheduled-preview-error" className="text-status-danger">
                  {preview.error}
                </span>
              ) : preview.kind === "manual" ? (
                <span className="text-text-muted">Runs only when you press Run now.</span>
              ) : preview.kind === "once" ? (
                <span className="flex items-center gap-2 text-text">
                  <StatusGlyph state="scheduled" aria-hidden="true" />
                  Once on {whenLabel(preview.at, tz)}
                </span>
              ) : (
                <>
                  <span className="flex items-center gap-2 text-text">
                    <StatusGlyph state="scheduled" aria-hidden="true" />
                    <span data-testid="scheduled-preview-words">{preview.words}</span>
                  </span>
                  <ul data-testid="scheduled-preview-runs" className="flex flex-col gap-1 pl-5 font-mono text-ui-xs text-text-muted">
                    {preview.runs.map((ms) => (
                      <li key={ms}>{whenLabel(ms, tz)}</li>
                    ))}
                  </ul>
                  {preview.short ? (
                    <span data-testid="scheduled-preview-short" className="pl-5 text-ui-sm text-status-warning">
                      Runs more often than every {SHORT_INTERVAL_MINUTES} minutes: each run uses a slot and tokens.
                    </span>
                  ) : null}
                </>
              )}
            </div>
            <FieldError text={errors.schedule ?? errors.runAt} testId="scheduled-schedule-error" />
          </div>

          {isAction ? null : (
            <>
              <Separator />
              <div className="flex flex-col gap-2.5">
                <span className={labelClass}>Each run</span>
                <Segmented value={target} options={TARGETS} onChange={setTarget} testId="scheduled-target" label="Each run" />
                <span className="text-ui-sm text-text-muted">{TARGETS.find((t) => t.id === target)?.hint}</span>
                {target === "card" ? (
                  <div className="flex items-center gap-2.5">
                    <span className="text-ui-sm text-text-muted">Put it in</span>
                    <Segmented value={cardColumn} options={COLUMNS} onChange={setCardColumn} testId="scheduled-card-column" label="Card column" />
                  </div>
                ) : null}
              </div>
            </>
          )}

          <Separator />

          <div className="grid grid-cols-2 gap-x-4 gap-y-3.5">
            {accounts.length > 1 ? (
              <label className="flex flex-col gap-1.5">
                <span className={labelClass}>Account</span>
                <Select value={account?.id ?? "__default"} onValueChange={(v) => setAccountId(v === "__default" ? null : v)}>
                  <SelectTrigger data-testid="scheduled-account" className={selectClass}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__default">Default account</SelectItem>
                    {accounts.map((a) => (
                      <SelectItem key={a.id} value={a.id}>
                        {accountLabel(a)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FieldError text={errors.account} testId="scheduled-account-error" />
              </label>
            ) : null}
            {agent !== undefined && agent.models.length > 1 ? (
              <label className="flex flex-col gap-1.5">
                <span className={labelClass}>Model</span>
                <Select value={model} onValueChange={setModel}>
                  <SelectTrigger data-testid="scheduled-model" className={selectClass}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {agent.models.map((m) => (
                      <SelectItem key={m.id} value={m.id}>
                        {m.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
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
              <span className={labelClass}>Max turns (optional)</span>
              <input data-testid="scheduled-max-turns" inputMode="numeric" value={maxTurns} onChange={(e) => setMaxTurns(e.target.value)} className={inputClass} placeholder="No limit" />
              <FieldError text={errors.maxTurns} testId="scheduled-max-turns-error" />
            </label>
            <label className="flex flex-col gap-1.5">
              <span className={labelClass}>Runs per day at most</span>
              <input data-testid="scheduled-daily-cap" inputMode="numeric" value={dailyCap} onChange={(e) => setDailyCap(e.target.value)} className={inputClass} />
              <FieldError text={errors.dailyCap} testId="scheduled-daily-cap-error" />
            </label>
          </div>
          {errors.form !== undefined ? (
            <p data-testid="scheduled-form-error" role="alert" className="text-ui-sm text-status-danger">
              {errors.form}
            </p>
          ) : null}
          {task !== null ? (
            <>
              <Separator />
              <RunHistory task={task} projectId={projectId} onOpen={onClose} />
            </>
          ) : null}
        </div>

        <footer className="flex shrink-0 items-center gap-2 border-t border-border py-3.5 pr-4 pl-6">
          <span data-testid="scheduled-next-run" className="min-w-0 flex-1 truncate text-ui-sm text-text-muted">
            {nextRun}
          </span>
          {task !== null ? (
            confirmDelete ? (
              <Button data-testid="scheduled-delete-confirm" variant="danger" size="sm" disabled={busy} onClick={() => void remove()}>
                Delete for good
              </Button>
            ) : (
              <Button data-testid="scheduled-delete" variant="ghost" size="sm" disabled={busy} onClick={() => setConfirmDelete(true)} className="text-text-muted">
                Delete
              </Button>
            )
          ) : null}
          <Button variant="outline" size="sm" onClick={onClose} disabled={busy} className="rounded-lg px-3.5">
            Cancel
          </Button>
          <Button data-testid="scheduled-save" variant="primary" size="sm" onClick={() => void save()} disabled={busy || project === undefined} className="rounded-lg px-4">
            {task === null ? "Create" : "Save"}
          </Button>
        </footer>
      </DialogContent>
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
    <div className="flex flex-col gap-2.5">
      <div className="flex items-baseline justify-between">
        <span className={labelClass}>Run history</span>
        {task.totalTokens > 0 ? <span className="text-ui-sm text-text-muted">{task.totalTokens.toLocaleString()} tokens in all</span> : null}
      </div>
      {runs === null ? (
        <p className="text-ui-sm text-text-muted">Loading…</p>
      ) : runs.length === 0 ? (
        <p data-testid="scheduled-history-empty" className="text-ui-sm text-text-muted">
          No runs yet.
        </p>
      ) : (
        <ul data-testid="scheduled-history" className="flex max-h-48 flex-col divide-y divide-border overflow-y-auto rounded-lg border border-border text-ui-sm">
          {runs.map((run) => (
            <li key={run.id} data-testid="scheduled-history-row" data-status={run.status} className="flex items-center gap-2 px-3 py-1.5">
              <span className="w-32 shrink-0 text-text">{whenLabel(run.startedAt ?? run.scheduledFor, task.timezone)}</span>
              <span className="w-28 shrink-0 truncate text-ui-xs text-text-muted">{TRIGGER_COPY[run.trigger]}</span>
              <span className={cn("min-w-0 flex-1 truncate", statusTone(run))} title={run.error ?? undefined}>
                {runStatusLabel(run)}
                {run.error !== null && run.status === "failed" ? `: ${run.error}` : ""}
              </span>
              {run.threadId !== null ? (
                <button
                  type="button"
                  data-testid="scheduled-history-open-chat"
                  onClick={() => {
                    onOpen();
                    openThread(run.threadId as string, projectId);
                  }}
                  className="shrink-0 text-ui-xs text-text underline-offset-2 hover:underline"
                >
                  Open chat
                </button>
              ) : run.cardId !== null ? (
                <button
                  type="button"
                  data-testid="scheduled-history-open-card"
                  onClick={() => {
                    onOpen();
                    openCardTarget(run.cardId as string, projectId);
                  }}
                  className="shrink-0 text-ui-xs text-text underline-offset-2 hover:underline"
                >
                  Open card
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
