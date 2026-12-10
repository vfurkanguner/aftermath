import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarClockIcon, MoonIcon, PlayIcon, PlusIcon } from "lucide-react";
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
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { CollapsibleSection } from "@/components/ui/section";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { StatusBadge } from "@/components/ui/status";
import { Switch } from "@/components/ui/switch";
import { useAccounts } from "@/data/accounts";
import { call } from "@/data/connection";
import { useAgents, useWorkspace } from "@/data/store";
import { openThread } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { openCardTarget } from "@/spotlight/openers";
import { useScheduledLists } from "./global-lists";
import { inLabel, runStatusLabel, runStatusTone, runStatusWord, whenLine } from "./global-list-words";

/*
 * Scheduled tasks (spec 2026-12-06-scheduled-tasks-design.md §1): a project's saved prompts run
 * on a schedule, once, or by hand. UI 1: one Scheduled entry in the sidebar (under Usage) opens
 * this dock panel, every project's tasks in a collapsible section each. The form reads plain words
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

/** Re-renders every 30 s, so "in 5 min" stays true. */
const useNow = (): number => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
};


interface ProjectRef {
  readonly id: string;
  readonly name: string;
}

/**
 * "New task": straight to the form with one project, else a menu that asks which project.
 * 2026-12-10: the same for "Nightly e2e" (the owner's nightly whole-suite run on main).
 */
function NewTaskButton({
  projects,
  onPick,
  nightly = false,
}: {
  readonly projects: ReadonlyArray<ProjectRef>;
  readonly onPick: (projectId: string) => void;
  readonly nightly?: boolean;
}) {
  const only = projects.length === 1 ? projects[0] : undefined;
  const testId = nightly ? "scheduled-new-nightly" : "scheduled-new";
  const label = nightly ? (
    <>
      <Icon icon={MoonIcon} />
      Nightly e2e
    </>
  ) : (
    <>
      <Icon icon={PlusIcon} />
      New task
    </>
  );
  if (projects.length <= 1) {
    return (
      <Button
        data-testid={testId}
        variant={nightly ? "ghost" : "outline"}
        size="sm"
        disabled={only === undefined}
        title={nightly ? "Run the whole e2e suite on main every night; a red night opens one card" : undefined}
        onClick={() => only !== undefined && onPick(only.id)}
      >
        {label}
      </Button>
    );
  }
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button data-testid={testId} variant={nightly ? "ghost" : "outline"} size="sm">
          {label}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>In which project?</DropdownMenuLabel>
        {projects.map((p) => (
          <DropdownMenuItem key={p.id} data-testid="scheduled-new-project" data-project-id={p.id} onSelect={() => onPick(p.id)}>
            {p.name}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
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
    <ListItem
      data-testid="scheduled-row"
      data-task-id={task.id}
      data-project-id={task.projectId}
      title={
        <button
          type="button"
          data-testid="scheduled-row-open"
          onClick={onEdit}
          title={task.prompt}
          className={cn("w-full truncate rounded-sm text-left outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50", !task.enabled && "text-text-muted")}
        >
          {task.title}
        </button>
      }
      meta={
        error === null ? (
          <span data-testid="scheduled-row-when">{whenLine(task, now)}</span>
        ) : (
          <span data-testid="scheduled-row-error" role="alert" className="text-status-danger">
            {error}
          </span>
        )
      }
      trailing={
        <>
          {run === null ? null : (
            <StatusBadge data-testid="scheduled-row-status" tone={runStatusTone(run)} title={runStatusLabel(run)}>
              {runStatusWord(run)}
            </StatusBadge>
          )}
          <Button
            data-testid="scheduled-run-now"
            variant="ghost"
            size="sm"
            aria-label={`Run ${task.title} now`}
            disabled={task.activeRun !== null}
            onClick={() => void runNow()}
          >
            <Icon icon={PlayIcon} />
            Run now
          </Button>
          <Switch
            data-testid="scheduled-enabled"
            checked={task.enabled}
            aria-label={`${task.title} ${task.enabled ? "on" : "off"}`}
            onCheckedChange={(enabled) => void call((c) => c.SetScheduledTaskEnabled({ taskId: task.id, enabled }))}
          />
        </>
      }
    />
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
  const newTask = <NewTaskButton projects={projects} onPick={(projectId) => setEditing({ projectId, task: null })} />;

  return (
    <div data-testid="scheduled-panel" className="h-full min-h-0 overflow-y-auto bg-bg">
      <div className="mx-auto flex max-w-3xl flex-col gap-6 px-6 py-6">
        <header className="flex items-center gap-3">
          <h2 className="min-w-0 flex-1 truncate text-ui-lg font-semibold text-text">Scheduled tasks</h2>
          <NewTaskButton nightly projects={projects} onPick={(projectId) => setEditing({ projectId, task: null, action: "main-e2e" })} />
          {newTask}
        </header>
        {groups.length === 0 ? (
          loading ? (
            <p className="text-ui-sm text-text-muted">Loading…</p>
          ) : (
            <EmptyState
              data-testid="scheduled-empty"
              icon={CalendarClockIcon}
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
                <p data-testid="scheduled-error" className="px-3 py-2 text-ui-sm text-status-danger">
                  {list.error}
                </p>
              ) : null}
              {(list?.items ?? []).map((task) => (
                <TaskRow key={task.id} task={task} now={now} onEdit={() => setEditing({ projectId: project.id, task })} />
              ))}
            </CollapsibleSection>
          ))
        )}
      </div>
      {editing !== null ? (
        <TaskDialog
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
  { id: "card", label: "Create a card", hint: "Each run creates a card; the board's pipeline takes it from there." },
];
const MODES: ReadonlyArray<{ readonly id: PermissionMode; readonly label: string }> = [
  { id: "auto", label: "Auto" },
  { id: "ask", label: "Ask" },
  { id: "plan", label: "Plan" },
];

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
    <div role="radiogroup" aria-label={label} data-testid={testId} className="inline-flex rounded-md border border-border bg-surface-2 p-0.5">
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={value === o.id}
          data-value={o.id}
          onClick={() => onChange(o.id)}
          className={cn("rounded px-2.5 py-1 text-ui-sm", value === o.id ? "bg-surface text-text shadow-sm" : "text-text-muted hover:text-text")}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

const inputClass =
  "w-full rounded-md border border-border bg-surface-2 px-2 py-1.5 text-ui-base text-text outline-none placeholder:text-text-muted focus:border-text-muted";

function FieldError({ text, testId }: { readonly text: string | undefined; readonly testId: string }) {
  return text === undefined ? null : (
    <p data-testid={testId} role="alert" className="mt-1 text-ui-xs text-danger">
      {text}
    </p>
  );
}

function TaskDialog({
  projectId,
  task,
  newAction,
  onClose,
}: {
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
      <DialogContent data-testid="scheduled-dialog" className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{task === null ? "New scheduled task" : "Scheduled task"}</DialogTitle>
          <DialogDescription>A saved prompt that runs on a schedule, once, or when you press Run now.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-ui-sm text-text-muted">
            Title
            <input data-testid="scheduled-title" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} className={inputClass} placeholder="Daily report" />
            <FieldError text={errors.title} testId="scheduled-title-error" />
          </label>
          {isAction ? (
            // 2026-12-08: a harness action (the weekly follow-ups batch): no prompt, no agent turn.
            <p data-testid="scheduled-action" className="rounded-md bg-surface-2 px-2 py-1.5 text-ui-sm text-text-muted">
              {task?.prompt ?? prompt}
            </p>
          ) : (
            <label className="flex flex-col gap-1 text-ui-sm text-text-muted">
              Prompt
              <textarea
                data-testid="scheduled-prompt"
                value={prompt}
                rows={4}
                onChange={(e) => setPrompt(e.target.value)}
                className={cn(inputClass, "resize-y")}
                placeholder="Summarise yesterday's commits on {{date}}…"
              />
              <span className="text-ui-xs">
                Placeholders: {"{{date}}"}, {"{{time}}"}, {"{{lastRunAt}}"}, {"{{project}}"}.
              </span>
              <FieldError text={errors.prompt} testId="scheduled-prompt-error" />
            </label>
          )}

          <div className="flex flex-col gap-1.5 text-ui-sm text-text-muted">
            When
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
                <div className="flex flex-wrap gap-1">
                  {SCHEDULE_PRESETS.map((p) => (
                    <button
                      key={p.label}
                      type="button"
                      data-testid="scheduled-preset"
                      onClick={() => setScheduleText(p.text)}
                      className="rounded-full border border-border px-2 py-0.5 text-ui-xs text-text-muted hover:bg-surface-2 hover:text-text"
                    >
                      {p.label}
                    </button>
                  ))}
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
            <div data-testid="scheduled-preview" className="rounded-md bg-surface-2 px-2 py-1.5 text-ui-sm">
              {preview.kind === "error" ? (
                <span data-testid="scheduled-preview-error" className="text-danger">
                  {preview.error}
                </span>
              ) : preview.kind === "manual" ? (
                <span className="text-text-muted">Runs only when you press Run now.</span>
              ) : preview.kind === "once" ? (
                <span className="text-text">Once on {whenLabel(preview.at, tz)}</span>
              ) : (
                <>
                  <div data-testid="scheduled-preview-words" className="text-text">
                    {preview.words}
                  </div>
                  <ul data-testid="scheduled-preview-runs" className="mt-0.5 text-text-muted">
                    {preview.runs.map((ms) => (
                      <li key={ms}>{whenLabel(ms, tz)}</li>
                    ))}
                  </ul>
                  {preview.short ? (
                    <div data-testid="scheduled-preview-short" className="mt-0.5 text-warn">
                      Runs more often than every {SHORT_INTERVAL_MINUTES} minutes: each run uses a slot and tokens.
                    </div>
                  ) : null}
                </>
              )}
            </div>
            <FieldError text={errors.schedule ?? errors.runAt} testId="scheduled-schedule-error" />
          </div>

          {isAction ? null : (
            <div className="flex flex-col gap-1.5 text-ui-sm text-text-muted">
              Each run
              <Segmented value={target} options={TARGETS} onChange={setTarget} testId="scheduled-target" label="Each run" />
              <span className="text-ui-xs">{TARGETS.find((t) => t.id === target)?.hint}</span>
              {target === "card" ? (
                <Segmented
                  value={cardColumn}
                  options={[
                    { id: "todo", label: "To do" },
                    { id: "backlog", label: "Backlog" },
                  ]}
                  onChange={setCardColumn}
                  testId="scheduled-card-column"
                  label="Card column"
                />
              ) : null}
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            {accounts.length > 1 ? (
              <label className="flex flex-col gap-1 text-ui-sm text-text-muted">
                Account
                <Select value={account?.id ?? "__default"} onValueChange={(v) => setAccountId(v === "__default" ? null : v)}>
                  <SelectTrigger data-testid="scheduled-account" size="sm" className="w-full">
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
              <label className="flex flex-col gap-1 text-ui-sm text-text-muted">
                Model
                <Select value={model} onValueChange={setModel}>
                  <SelectTrigger data-testid="scheduled-model" size="sm" className="w-full">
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
            <label className="flex flex-col gap-1 text-ui-sm text-text-muted">
              Permission mode
              <Select value={mode} onValueChange={(v) => setMode(v as PermissionMode)}>
                <SelectTrigger data-testid="scheduled-mode" size="sm" className="w-full">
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
            <label className="flex flex-col gap-1 text-ui-sm text-text-muted">
              Max turns (optional)
              <input data-testid="scheduled-max-turns" inputMode="numeric" value={maxTurns} onChange={(e) => setMaxTurns(e.target.value)} className={inputClass} placeholder="No limit" />
              <FieldError text={errors.maxTurns} testId="scheduled-max-turns-error" />
            </label>
            <label className="flex flex-col gap-1 text-ui-sm text-text-muted">
              Runs per day at most
              <input data-testid="scheduled-daily-cap" inputMode="numeric" value={dailyCap} onChange={(e) => setDailyCap(e.target.value)} className={inputClass} />
              <FieldError text={errors.dailyCap} testId="scheduled-daily-cap-error" />
            </label>
          </div>
          {errors.form !== undefined ? (
            <p data-testid="scheduled-form-error" role="alert" className="text-ui-sm text-danger">
              {errors.form}
            </p>
          ) : null}
          {task !== null ? <RunHistory task={task} projectId={projectId} onOpen={onClose} /> : null}
        </div>
        <DialogFooter className="gap-2">
          {task !== null ? (
            confirmDelete ? (
              <Button data-testid="scheduled-delete-confirm" variant="destructive" disabled={busy} onClick={() => void remove()} className="mr-auto">
                Delete for good
              </Button>
            ) : (
              <Button data-testid="scheduled-delete" variant="ghost" disabled={busy} onClick={() => setConfirmDelete(true)} className="mr-auto">
                Delete
              </Button>
            )
          ) : null}
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button data-testid="scheduled-save" onClick={() => void save()} disabled={busy}>
            {task === null ? "Create" : "Save"}
          </Button>
        </DialogFooter>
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
    <div className="flex flex-col gap-1 text-ui-sm text-text-muted">
      <div className="flex items-baseline justify-between">
        <span>Run history</span>
        {task.totalTokens > 0 ? <span className="text-ui-xs">{task.totalTokens.toLocaleString()} tokens in all</span> : null}
      </div>
      {runs === null ? (
        <p>Loading…</p>
      ) : runs.length === 0 ? (
        <p data-testid="scheduled-history-empty">No runs yet.</p>
      ) : (
        <ul data-testid="scheduled-history" className="flex max-h-48 flex-col overflow-y-auto rounded-md border border-border">
          {runs.map((run) => (
            <li key={run.id} data-testid="scheduled-history-row" data-status={run.status} className="flex items-center gap-2 border-b border-border px-2 py-1 last:border-b-0">
              <span className="w-32 shrink-0 text-text">{whenLabel(run.startedAt ?? run.scheduledFor, task.timezone)}</span>
              <span className="w-28 shrink-0 truncate text-ui-xs">{TRIGGER_COPY[run.trigger]}</span>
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
