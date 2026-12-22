import { type AgentInfo, type AgentModel, effortLabel, isGeneralProject } from "@aftermath/contracts";
import { AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboboxGroup, type ComboboxOption } from "@/components/ui/combobox";
import { Icon } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { useProjectHead } from "@/data/project-head";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";

/*
 * The composer's controls (UI v3, ComposerSlack.dc.html): inside the message box's bottom row,
 * soft chips: the account, the project (a draft only), the mode, the model (its provider's mark,
 * the model and the effort; AFT-642), the machine chip on a root chat (where it runs, `machine-picker.tsx`), then Worktree (a draft only).
 * Every chip has one style (`.s3-chip`): 28 px tall, the 12 px text role, 8 px round, a soft fill.
 */

/** A chip of the controls row (a ghost `Button`, or a `SelectTrigger` drawn the same). */
export const CHIP_CLASS =
  "h-7 gap-1.5 rounded-md border-0 bg-s3-fill px-2.5 text-ui-sm font-normal text-text shadow-none hover:bg-s3-fill-2 dark:bg-s3-fill dark:hover:bg-s3-fill-2";
/** A chip whose choice is off or at rest (Worktree off, the permission mode): muted until hovered. */
export const CHIP_QUIET_CLASS = "text-text-muted hover:text-text";

/** The project's mark: its first letter on a small tile, as in the rail. */
function ProjectTile({ name, className }: { readonly name: string; readonly className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-letter={name.slice(0, 1)}
      // The letter is drawn from an attribute, so a row's or chip's text stays the project's name.
      className={cn(
        "flex size-3.5 shrink-0 items-center justify-center rounded-sm bg-surface-2 text-ui-xs leading-none font-semibold text-text uppercase before:content-[attr(data-letter)]",
        className,
      )}
    />
  );
}

/** The draft header reads the root head under this same key; this reuses its entry. */
const DRAFT_HEAD_REFRESH_KEY = "draft";
const PROJECT_MENU_LABEL = "Start in";

const NO_PROJECT_VALUE = "\u0000no-project";
const NO_PROJECT_LABEL = "No project";
const NO_PROJECT_DESC = "Daily chat · not tied to a git project";

/**
 * A draft's project chip: the project's tile, its name and the checked-out branch — or "No project"
 * for project-free daily activity chats. Its menu lists "No project" and every real project of the
 * workspace; picking one moves the draft there.
 */
export function ProjectChip({
  projectId,
  disabled = false,
  onChange,
}: {
  readonly projectId: string | null;
  readonly disabled?: boolean;
  readonly onChange: (projectId: string | null) => void;
}) {
  const workspace = useWorkspace();
  const projects = (workspace?.projects.map(({ project }) => project) ?? []).filter((p) => !isGeneralProject(p));
  const selected = projectId === null ? undefined : projects.find((p) => p.id === projectId);
  const isNone = selected === undefined;
  const name = isNone ? NO_PROJECT_LABEL : selected.name;
  const head = useProjectHead(isNone ? null : selected.id, null, DRAFT_HEAD_REFRESH_KEY);
  const branch =
    head?.state === "branch" ? head.name : head?.state === "detached" ? head.sha.slice(0, 7) : null;
  const options: ComboboxOption[] = [
    {
      value: NO_PROJECT_VALUE,
      label: NO_PROJECT_LABEL,
      keywords: ["general", "daily", "scratch", "none"],
      description: NO_PROJECT_DESC,
      icon: "chat",
      testId: "composer-project-none",
    },
    ...projects.map((p) => ({
      value: p.id,
      label: p.name,
      keywords: [p.path],
      description: p.path,
      icon: <ProjectTile name={p.name} className="size-4.5 rounded-sm" />,
      testId: "composer-project-option",
    })),
  ];
  return (
    <Combobox
      aria-label={PROJECT_MENU_LABEL}
      searchPlaceholder="Search projects…"
      emptyText="No projects match"
      options={options}
      value={isNone ? NO_PROJECT_VALUE : selected.id}
      onValueChange={(v) => onChange(v === NO_PROJECT_VALUE ? null : v)}
      disabled={disabled}
      side="top"
      contentClassName="w-72"
      trigger={
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="composer-project"
          aria-label={isNone ? "No project (daily chat)" : `Project: ${name}${branch === null ? "" : `, branch ${branch}`}`}
          title={isNone ? NO_PROJECT_DESC : branch === null ? name : `${name} · ${branch}`}
          className={cn(CHIP_CLASS, isNone && CHIP_QUIET_CLASS, "min-w-0 shrink")}
        >
          {isNone ? <Icon name="chat" size="sm" className="text-text-muted" aria-hidden="true" /> : <ProjectTile name={name} />}
          <span className="min-w-0 truncate">{name}</span>
          {branch === null ? null : (
            <span
              data-testid="composer-project-branch"
              className="min-w-0 truncate font-mono text-ui-xs text-text-muted @max-md/panel:hidden"
            >
              {branch}
            </span>
          )}
          <Icon name="chevronDown" size="sm" className="text-text-muted" aria-hidden="true" />
        </Button>
      }
    />
  );
}

/** The models that follow a family's newest version (the CLI's aliases) go under their own label. */
const LATEST_SUFFIX = " (latest)";
const AGENT_MENU_LABEL = "Model";
const EFFORT_LABEL = "Effort";

/** An agent's models split into the pinned ones and those that follow the newest version. */
export const groupModels = (
  models: ReadonlyArray<AgentModel>,
): { pinned: ReadonlyArray<AgentModel>; latest: ReadonlyArray<AgentModel> } => ({
  pinned: models.filter((m) => !m.label.endsWith(LATEST_SUFFIX)),
  latest: models.filter((m) => m.label.endsWith(LATEST_SUFFIX)),
});

/** The label a model id shows: the agent's own label for it, else the id itself (an older id). */
export const modelLabelOf = (agent: AgentInfo | undefined, model: string): string =>
  agent?.models.find((m) => m.id === model)?.label ?? model;

/**
 * AFT-642: the effort the chip shows: the chosen one when the model takes it, else the model's
 * default; null when the model takes no effort (no effort text, no control).
 */
export const shownEffort = (model: AgentModel | undefined, chosen: string | null | undefined): string | null => {
  const efforts = model?.efforts;
  if (efforts === undefined || efforts.length === 0) return null;
  if (chosen !== null && chosen !== undefined && efforts.includes(chosen)) return chosen;
  return model?.defaultEffort ?? null;
};

/** AFT-642: the chip's accessible name: "Model: Claude Opus 5.5, effort High". */
export const modelChipLabel = (agentLabel: string, modelLabel: string, effort: string | null): string =>
  `Model: ${agentLabel} ${modelLabel}${effort === null ? "" : `, effort ${effortLabel(effort)}`}`;

/** A combobox value for an agent's model: both ids, so one list holds every agent's models. */
const SEP = "\u0001";
const modelValue = (agent: string, model: string): string => `${agent}${SEP}${model}`;

/**
 * AFT-642: the Effort control under the model list: the levels the model takes, lowest first, as
 * segments (the arrows move between them); the model's default is marked.
 */
export function EffortControl({
  model,
  effort,
  onChange,
}: {
  readonly model: AgentModel;
  readonly effort: string | null;
  readonly onChange: (effort: string) => void;
}) {
  const efforts = model.efforts ?? [];
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-ui-xs text-text-muted">
        {EFFORT_LABEL}
        <span className="text-text-muted"> · applies from the next turn</span>
      </span>
      <SegmentedControl
        size="sm"
        aria-label={EFFORT_LABEL}
        data-testid="effort-control"
        value={effort ?? ""}
        onValueChange={onChange}
        className="w-full"
      >
        {efforts.map((e) => (
          <SegmentedControlItem
            key={e}
            value={e}
            data-testid="effort-option"
            data-effort={e}
            data-default={e === model.defaultEffort ? "true" : undefined}
            title={e === model.defaultEffort ? `${effortLabel(e)} (default)` : effortLabel(e)}
          >
            {effortLabel(e)}
            {e === model.defaultEffort ? <span aria-hidden="true" className="size-1 shrink-0 rounded-full bg-current opacity-60" /> : null}
          </SegmentedControlItem>
        ))}
      </SegmentedControl>
    </div>
  );
}

const CHIP_FACE_CLASS = "min-w-0 shrink";

/**
 * The chip's face: the provider's mark (always shown), the model, then the effort. A narrow panel
 * drops the effort text first, then the model's; the mark stays.
 */
function ChipFace({
  agent,
  modelLabel,
  fixed,
}: {
  readonly agent: AgentInfo["id"];
  readonly modelLabel: string;
  readonly fixed: boolean;
}) {
  return (
    <>
      <AgentMark kind={agent} className="size-4 [&_svg]:size-3" />
      <span
        data-testid="model-picker"
        data-fixed={fixed ? "true" : undefined}
        className="min-w-0 truncate @max-sm/panel:hidden"
      >
        {modelLabel}
      </span>
    </>
  );
}

function EffortText({ effort }: { readonly effort: string }) {
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-text-muted @max-md/panel:hidden">
      <span aria-hidden="true">·</span>
      <span data-testid="effort-label">{effortLabel(effort)}</span>
    </span>
  );
}

/**
 * AFT-642: the model chip, `[mark] Opus 5.5 · High ⌄`, its own chip beside the mode. On a draft
 * it opens one searchable list of every agent's models, grouped under the agent's mark and name,
 * with the Effort control under it; picking a model of another agent switches both. A thread's
 * agent and model are fixed: the chip reads as text, and only its effort opens.
 */
export function AgentModelPill({
  agents,
  agent,
  model,
  effort,
  onChange,
  onEffortChange,
}: {
  readonly agents: ReadonlyArray<AgentInfo>;
  readonly agent: AgentInfo["id"];
  readonly model: string;
  /** The chosen effort; absent or null: the model's default. */
  readonly effort?: string | null | undefined;
  /** Absent: the agent and model are fixed (a thread). */
  readonly onChange?: (agent: AgentInfo["id"], model: string) => void;
  /** Absent: the effort is fixed too. */
  readonly onEffortChange?: (effort: string) => void;
}) {
  const info = agents.find((a) => a.id === agent);
  const agentLabel = info?.label ?? agent;
  const modelLabel = modelLabelOf(info, model);
  const modelInfo = info?.models.find((m) => m.id === model);
  const shown = shownEffort(modelInfo, effort);
  const label = modelChipLabel(agentLabel, modelLabel, shown);
  const title = `${agentLabel} · ${modelLabel}${shown === null ? "" : ` · ${effortLabel(shown)}`}`;
  const effortControl =
    shown === null || modelInfo === undefined || onEffortChange === undefined ? null : (
      <EffortControl model={modelInfo} effort={shown} onChange={onEffortChange} />
    );
  if (onChange === undefined) {
    return (
      <span
        data-testid="agent-picker"
        data-fixed="true"
        role="group"
        aria-label={label}
        title={title}
        className={cn(CHIP_CLASS, "inline-flex items-center", CHIP_FACE_CLASS)}
      >
        <ChipFace agent={agent} modelLabel={modelLabel} fixed />
        {shown === null ? null : effortControl === null ? (
          <EffortText effort={shown} />
        ) : (
          <Popover>
            <PopoverTrigger asChild>
              <button
                type="button"
                data-testid="effort-picker"
                aria-label={`Effort: ${effortLabel(shown)}`}
                className="flex shrink-0 items-center gap-1 rounded-sm hover:text-text focus-visible:outline-2 focus-visible:outline-text-muted"
              >
                <EffortText effort={shown} />
                <Icon name="chevronDown" size="sm" className="text-text-muted" aria-hidden="true" />
              </button>
            </PopoverTrigger>
            <PopoverContent side="top" align="start" className="w-64 p-3">
              {effortControl}
            </PopoverContent>
          </Popover>
        )}
      </span>
    );
  }
  // Every agent's models in one searchable list, grouped under the agent (its mark and name);
  // the pinned models first, then those that follow the newest version.
  const options: ComboboxOption[] = [];
  const groups: Record<string, ComboboxGroup> = {};
  for (const a of agents) {
    const { pinned, latest } = groupModels(a.models);
    groups[a.id] = {
      heading: (
        <span data-testid="agent-option" data-agent={a.id} className="flex items-center gap-1.5">
          <AgentMark kind={a.id} className="size-4 [&_svg]:size-3" />
          {a.label}
        </span>
      ),
      testId: "model-menu",
      label: `${a.label} models`,
      data: { "data-agent": a.id },
    };
    const rows = [...pinned, ...latest].map((m): ComboboxOption => ({
      value: modelValue(a.id, m.id),
      label: m.label,
      keywords: [a.label, m.id],
      group: a.id,
      data: { "data-agent": a.id, "data-model": m.id },
    }));
    // A stored id the agent no longer lists (an older thread's) still shows, chosen.
    if (a.id === agent && !a.models.some((m) => m.id === model)) {
      rows.push({ value: modelValue(a.id, model), label: model, keywords: [a.label], group: a.id, data: { "data-agent": a.id, "data-model": model } });
    }
    options.push(...rows);
  }
  return (
    <Combobox
      aria-label={AGENT_MENU_LABEL}
      searchPlaceholder="Search models…"
      emptyText="No models match"
      options={options}
      groups={groups}
      value={modelValue(agent, model)}
      onValueChange={(v) => {
        const at = v.indexOf(SEP);
        onChange(v.slice(0, at) as AgentInfo["id"], v.slice(at + 1));
      }}
      footer={effortControl}
      side="top"
      contentTestId="agent-model-menu"
      contentClassName="w-72"
      trigger={
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="agent-picker"
          aria-label={label}
          title={title}
          className={cn(CHIP_CLASS, CHIP_FACE_CLASS, "data-[state=open]:bg-s3-fill-2")}
        >
          <ChipFace agent={agent} modelLabel={modelLabel} fixed={false} />
          {shown === null ? null : <EffortText effort={shown} />}
          <Icon name="chevronDown" size="sm" className="text-text-muted" aria-hidden="true" />
        </Button>
      }
    />
  );
}
