import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlarmClockIcon, ChevronRightIcon, PlayIcon, PlusIcon } from "lucide-react";
import {
  accountLabel,
  instantToLocalDateTime,
  localDateTimeToInstant,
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
import { Cause, Effect, Exit, Stream } from "effect";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAccounts } from "@/data/accounts";
import { call, onConnected } from "@/data/connection";
import { useAgents } from "@/data/store";
import { openThread } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { openCardTarget } from "@/spotlight/openers";

/*
 * Scheduled tasks (spec 2026-12-06-scheduled-tasks-design.md §1): a project's saved prompts run
 * on a schedule, once, or by hand. Collapsed by default under the project's chats; while open it
 * holds the project's `WatchScheduledTasks`. The form reads plain words (EN/TR) or cron and shows
 * the next 3 runs as you type, with the same maths the server uses.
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

/** "in 5 min", "in 3 h", "in 2 d" ("now" once due). */
export const inLabel = (ms: number, now: number): string => {
  const minutes = Math.round((ms - now) / MINUTE_MS);
  if (minutes <= 0) return "now";
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in ${hours} h`;
  return `in ${Math.round(hours / 24)} d`;
};

const WAITING_COPY: Record<NonNullable<ScheduledRun["waitingFor"]>, string> = {
  slot: "Waiting for a free run slot",
  "rate-limit": "Waiting: the account is rate limited",
  "account-login": "Waiting: the account needs login",
  hold: "Waiting: Aftermath is updating",
};

export const runStatusLabel = (run: ScheduledRun): string => {
  switch (run.status) {
    case "claimed":
      return "Starting";
    case "waiting":
      return run.waitingFor === null ? "Waiting" : WAITING_COPY[run.waitingFor];
    case "running":
      return "Running";
    case "done":
      return "Done";
    case "failed":
      return "Failed";
    case "skipped-overlap":
      return "Skipped: the previous run was still going";
    case "skipped-cap":
      return "Skipped: daily cap reached";
    case "missed":
      return "Missed: the Mac was off or asleep";
  }
};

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

/** The project's tasks while `enabled` (null until the first list). */
const useScheduledTasks = (projectId: string, enabled: boolean): { tasks: ReadonlyArray<ScheduledTask> | null; error: boolean } => {
  const [tasks, setTasks] = useState<ReadonlyArray<ScheduledTask> | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const stop = onConnected((client) =>
      Stream.runForEach(client.WatchScheduledTasks({ projectId }), (list) =>
        Effect.sync(() => {
          if (!live) return;
          setTasks(list);
          setError(false);
        }),
      ).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (live && Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) setError(true);
          }),
        ),
      ),
    );
    return () => {
      live = false;
      stop();
    };
  }, [projectId, enabled]);
  return { tasks, error };
};

/** Re-renders every 30 s, so "in 5 min" stays true. */
const useNow = (): number => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
};

export function ScheduledTasks({ projectId }: { readonly projectId: string }) {
  const [open, setOpen] = useState(false);
  const { tasks, error } = useScheduledTasks(projectId, open);
  const [editing, setEditing] = useState<ScheduledTask | "new" | null>(null);
  const [rowError, setRowError] = useState<{ id: string; text: string } | null>(null);
  const now = useNow();

  const runNow = async (task: ScheduledTask) => {
    setRowError(null);
    const r = await call((c) => c.RunScheduledTaskNow({ taskId: task.id }));
    if (!r.ok) {
      setRowError({
        id: task.id,
        text: tagOf(r.error) === "ScheduledRunRefused" ? "The previous run is still going." : "Could not start the run.",
      });
    }
  };
  const toggle = async (task: ScheduledTask) => {
    await call((c) => c.SetScheduledTaskEnabled({ taskId: task.id, enabled: !task.enabled }));
  };

  return (
    <div data-testid="scheduled-tasks" data-project-id={projectId} className="mt-0.5">
      <div className="flex items-center">
        <button
          type="button"
          data-testid="scheduled-toggle"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-[7px] pl-2 text-left text-[12px] text-text-muted hover:bg-surface hover:text-text"
        >
          <ChevronRightIcon aria-hidden="true" className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} />
          <AlarmClockIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span>Scheduled</span>
          {open && tasks !== null && tasks.length > 0 ? <span className="text-[11px]">{tasks.length}</span> : null}
        </button>
        <button
          type="button"
          data-testid="scheduled-new"
          aria-label="New scheduled task"
          title="New scheduled task"
          onClick={() => {
            setOpen(true);
            setEditing("new");
          }}
          className="flex size-6 shrink-0 items-center justify-center rounded text-text-muted hover:bg-surface hover:text-text"
        >
          <PlusIcon aria-hidden="true" className="size-3.5" />
        </button>
      </div>
      {open ? (
        <div data-testid="scheduled-list" className="flex flex-col">
          {error ? (
            <p data-testid="scheduled-error" className="px-6 py-1 text-[12px] text-danger">
              Could not load scheduled tasks.
            </p>
          ) : tasks === null ? (
            <p className="px-6 py-1 text-[12px] text-text-muted">Loading…</p>
          ) : tasks.length === 0 ? (
            <p data-testid="scheduled-empty" className="px-6 py-1 text-[12px] text-text-muted">
              No scheduled tasks. Use + to run a prompt on a schedule.
            </p>
          ) : (
            tasks.map((task) => (
              <div
                key={task.id}
                data-testid="scheduled-row"
                data-task-id={task.id}
                className="group flex min-h-8 w-full items-center gap-1 rounded-[7px] py-1 pr-1 pl-6 hover:bg-surface"
              >
                <button type="button" onClick={() => setEditing(task)} className="flex min-w-0 flex-1 flex-col text-left" title={task.prompt}>
                  <span className={cn("truncate text-[13px]", task.enabled ? "text-text" : "text-text-muted")}>{task.title}</span>
                  <span data-testid="scheduled-row-when" className="truncate text-[11px] text-text-muted">
                    {[
                      task.words,
                      task.nextRunAt !== null ? `next ${inLabel(task.nextRunAt, now)}` : task.enabled ? null : "off",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  {task.activeRun !== null || task.lastRun !== null ? (
                    <span data-testid="scheduled-row-status" className={cn("truncate text-[11px]", statusTone(task.activeRun ?? (task.lastRun as ScheduledRun)))}>
                      {runStatusLabel(task.activeRun ?? (task.lastRun as ScheduledRun))}
                    </span>
                  ) : null}
                  {rowError?.id === task.id ? (
                    <span data-testid="scheduled-row-error" role="alert" className="text-[11px] whitespace-normal text-danger">
                      {rowError.text}
                    </span>
                  ) : null}
                </button>
                <button
                  type="button"
                  data-testid="scheduled-run-now"
                  aria-label={`Run ${task.title} now`}
                  title="Run now"
                  disabled={task.activeRun !== null}
                  onClick={() => void runNow(task)}
                  className="flex size-6 shrink-0 items-center justify-center rounded text-text-muted hover:bg-surface-2 hover:text-text disabled:opacity-40"
                >
                  <PlayIcon aria-hidden="true" className="size-3.5" />
                </button>
                <button
                  type="button"
                  role="switch"
                  data-testid="scheduled-enabled"
                  aria-checked={task.enabled}
                  aria-label={`${task.title} ${task.enabled ? "on" : "off"}`}
                  onClick={() => void toggle(task)}
                  className={cn("relative h-4 w-7 shrink-0 rounded-full transition-colors", task.enabled ? "bg-ok" : "bg-surface-2")}
                >
                  <span className={cn("absolute top-0.5 size-3 rounded-full bg-white transition-all", task.enabled ? "left-3.5" : "left-0.5")} />
                </button>
              </div>
            ))
          )}
        </div>
      ) : null}
      {editing !== null ? (
        <TaskDialog projectId={projectId} task={editing === "new" ? null : editing} onClose={() => setEditing(null)} />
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
          className={cn("rounded px-2.5 py-1 text-[12px]", value === o.id ? "bg-surface text-text shadow-sm" : "text-text-muted hover:text-text")}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

const inputClass =
  "w-full rounded-md border border-border bg-surface-2 px-2 py-1.5 text-[13px] text-text outline-none placeholder:text-text-muted focus:border-text-muted";

function FieldError({ text, testId }: { readonly text: string | undefined; readonly testId: string }) {
  return text === undefined ? null : (
    <p data-testid={testId} role="alert" className="mt-1 text-[11px] text-danger">
      {text}
    </p>
  );
}

function TaskDialog({ projectId, task, onClose }: { readonly projectId: string; readonly task: ScheduledTask | null; readonly onClose: () => void }) {
  const tz = task?.timezone ?? localTimeZone();
  const agents = useAgents();
  const agent = agents.find((a) => a.id === task?.agent) ?? agents[0];
  const accounts = (useAccounts() ?? []).filter((a) => a.kind === agent?.id);
  const [title, setTitle] = useState(task?.title ?? "");
  const [prompt, setPrompt] = useState(task?.prompt ?? "");
  /** 2026-12-08: a harness action task: its prompt is a description, its target fixed. */
  const isAction = task?.action !== undefined;
  const [trigger, setTrigger] = useState<ScheduleTrigger>(task?.trigger ?? "cron");
  const [scheduleText, setScheduleText] = useState(task?.scheduleText ?? task?.cron ?? "every weekday at 9:00");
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
  }, [title, prompt, preview, trigger, maxTurns, dailyCap, agent, task, projectId, scheduleText, tz, target, cardColumn, model, account, mode, onClose]);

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
      <DialogContent data-testid="scheduled-dialog" className="max-h-[90vh] overflow-y-auto sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle>{task === null ? "New scheduled task" : "Scheduled task"}</DialogTitle>
          <DialogDescription>A saved prompt that runs on a schedule, once, or when you press Run now.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1 text-[12px] text-text-muted">
            Title
            <input data-testid="scheduled-title" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} className={inputClass} placeholder="Daily report" />
            <FieldError text={errors.title} testId="scheduled-title-error" />
          </label>
          {isAction ? (
            // 2026-12-08: a harness action (the weekly follow-ups batch): no prompt, no agent turn.
            <p data-testid="scheduled-action" className="rounded-md bg-surface-2 px-2 py-1.5 text-[12px] text-text-muted">
              {task?.prompt}
            </p>
          ) : (
            <label className="flex flex-col gap-1 text-[12px] text-text-muted">
              Prompt
              <textarea
                data-testid="scheduled-prompt"
                value={prompt}
                rows={4}
                onChange={(e) => setPrompt(e.target.value)}
                className={cn(inputClass, "resize-y")}
                placeholder="Summarise yesterday's commits on {{date}}…"
              />
              <span className="text-[11px]">
                Placeholders: {"{{date}}"}, {"{{time}}"}, {"{{lastRunAt}}"}, {"{{project}}"}.
              </span>
              <FieldError text={errors.prompt} testId="scheduled-prompt-error" />
            </label>
          )}

          <div className="flex flex-col gap-1.5 text-[12px] text-text-muted">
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
                      className="rounded-full border border-border px-2 py-0.5 text-[11px] text-text-muted hover:bg-surface-2 hover:text-text"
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
            <div data-testid="scheduled-preview" className="rounded-md bg-surface-2 px-2 py-1.5 text-[12px]">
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
            <div className="flex flex-col gap-1.5 text-[12px] text-text-muted">
              Each run
              <Segmented value={target} options={TARGETS} onChange={setTarget} testId="scheduled-target" label="Each run" />
              <span className="text-[11px]">{TARGETS.find((t) => t.id === target)?.hint}</span>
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
              <label className="flex flex-col gap-1 text-[12px] text-text-muted">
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
              <label className="flex flex-col gap-1 text-[12px] text-text-muted">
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
            <label className="flex flex-col gap-1 text-[12px] text-text-muted">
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
            <label className="flex flex-col gap-1 text-[12px] text-text-muted">
              Max turns (optional)
              <input data-testid="scheduled-max-turns" inputMode="numeric" value={maxTurns} onChange={(e) => setMaxTurns(e.target.value)} className={inputClass} placeholder="No limit" />
              <FieldError text={errors.maxTurns} testId="scheduled-max-turns-error" />
            </label>
            <label className="flex flex-col gap-1 text-[12px] text-text-muted">
              Runs per day at most
              <input data-testid="scheduled-daily-cap" inputMode="numeric" value={dailyCap} onChange={(e) => setDailyCap(e.target.value)} className={inputClass} />
              <FieldError text={errors.dailyCap} testId="scheduled-daily-cap-error" />
            </label>
          </div>
          {errors.form !== undefined ? (
            <p data-testid="scheduled-form-error" role="alert" className="text-[12px] text-danger">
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
    <div className="flex flex-col gap-1 text-[12px] text-text-muted">
      <div className="flex items-baseline justify-between">
        <span>Run history</span>
        {task.totalTokens > 0 ? <span className="text-[11px]">{task.totalTokens.toLocaleString()} tokens in all</span> : null}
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
              <span className="w-28 shrink-0 truncate text-[11px]">{TRIGGER_COPY[run.trigger]}</span>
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
                  className="shrink-0 text-[11px] text-text underline-offset-2 hover:underline"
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
                  className="shrink-0 text-[11px] text-text underline-offset-2 hover:underline"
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
