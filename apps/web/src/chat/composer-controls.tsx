import { type AgentInfo, type AgentModel, isGeneralProject } from "@aftermath/contracts";
import { AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboboxGroup, type ComboboxOption } from "@/components/ui/combobox";
import { Icon } from "@/components/ui/icon";
import { useProjectHead } from "@/data/project-head";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";

/*
 * The composer's controls (UI v3, ComposerSlack.dc.html): inside the message box's bottom row,
 * soft chips: the account, the project (a draft only), the mode with the agent and model, the
 * machine chip on a root chat (where it runs, `machine-picker.tsx`), then Worktree (a draft only).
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
const AGENT_MENU_LABEL = "Agent and model";
const FIXED_AGENT_PREFIX = "Agent: ";
const FIXED_MODEL_PREFIX = "Model: ";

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

/** A combobox value for an agent's model: both ids, so one list holds every agent's models. */
const SEP = "\u0001";
const modelValue = (agent: string, model: string): string => `${agent}${SEP}${model}`;

const PILL_CLASS = "flex h-7 min-w-0 shrink items-center rounded-md text-ui-sm text-text";

/**
 * The pill's face (UI v3, ComposerSlack "Ask · Opus 5.5"): after the mode, a muted "·" and the
 * model. The agent's name is the control's text for assistive tech; its mark shows for an agent
 * other than Claude, whom the placeholder already names.
 */
function PillFace({
  agent,
  agentLabel,
  modelLabel,
  fixed,
}: {
  agent: AgentInfo["id"];
  agentLabel: string;
  modelLabel: string;
  fixed: boolean;
}) {
  return (
    <>
      <span className="flex shrink-0 items-center gap-1.5 pl-0.5">
        <span aria-hidden="true" className="text-text-muted">·</span>
        {agent === "claude" ? null : <AgentMark kind={agent} className="size-4 [&_svg]:size-3" />}
        <span className="sr-only">
          {fixed ? FIXED_AGENT_PREFIX : null}
          {agentLabel}
        </span>
      </span>
      <span className="flex min-w-0 items-center gap-1.5 pr-2 pl-1.5">
        <span
          data-testid="model-picker"
          data-fixed={fixed ? "true" : undefined}
          className="min-w-0 truncate text-text-muted"
        >
          {fixed ? <span className="sr-only">{FIXED_MODEL_PREFIX}</span> : null}
          {modelLabel}
        </span>
        {fixed ? null : (
          <Icon name="chevronDown" size="sm" className="text-text-muted" aria-hidden="true" />
        )}
      </span>
    </>
  );
}

/**
 * The agent and model pill: "Claude | Opus 5.5". On a draft it opens a nested menu: the agents
 * first, each opening its models (the current agent's open with the menu). Picking a model of
 * another agent switches both. A thread's agent and model are fixed: the pill reads as text.
 */
export function AgentModelPill({
  agents,
  agent,
  model,
  onChange,
}: {
  readonly agents: ReadonlyArray<AgentInfo>;
  readonly agent: AgentInfo["id"];
  readonly model: string;
  /** Absent: the choice is fixed (a thread). */
  readonly onChange?: (agent: AgentInfo["id"], model: string) => void;
}) {
  const info = agents.find((a) => a.id === agent);
  const agentLabel = info?.label ?? agent;
  const modelLabel = modelLabelOf(info, model);
  if (onChange === undefined) {
    return (
      <span
        data-testid="agent-picker"
        data-fixed="true"
        title={`${FIXED_AGENT_PREFIX}${agentLabel} · ${FIXED_MODEL_PREFIX}${modelLabel}`}
        className={PILL_CLASS}
      >
        <PillFace agent={agent} agentLabel={agentLabel} modelLabel={modelLabel} fixed />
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
      side="top"
      contentTestId="agent-model-menu"
      contentClassName="w-64"
      trigger={
        <button
          type="button"
          data-testid="agent-picker"
          aria-label={`Agent and model: ${agentLabel}, ${modelLabel}`}
          title={`${agentLabel} · ${modelLabel}`}
          className={cn(
            PILL_CLASS,
            "cursor-default rounded-l-none hover:bg-s3-fill-2 focus-visible:outline-2 focus-visible:outline-text-muted data-[state=open]:bg-s3-fill-2",
          )}
        >
          <PillFace agent={agent} agentLabel={agentLabel} modelLabel={modelLabel} fixed={false} />
        </button>
      }
    />
  );
}
