import type { AgentInfo, AgentModel } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { useProjectHead } from "@/data/project-head";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";

/*
 * The unified composer's controls row (UI v2, `docs/design/ui-v2/Composer.dc.html`): under the
 * message box, small ghost chips: the project (a draft only), the account, the agent and model
 * pill, then Worktree (a draft only) and the permission mode on the right. The machine chip (where
 * the chat runs) comes from the goal's "Machine picker in the composer" card, after the pill.
 * Every chip has one style: 26 px tall, the 12 px text role, the medium radius.
 */

/** A chip of the controls row (a ghost `Button`, or a `SelectTrigger` drawn the same). */
export const CHIP_CLASS =
  "h-6.5 gap-1.5 rounded-md border-0 bg-transparent px-2 text-ui-sm font-normal text-text shadow-none hover:bg-surface-2 dark:bg-transparent dark:hover:bg-surface-2";
/** A chip whose choice is off or at rest (Worktree off, the permission mode): muted until hovered. */
export const CHIP_QUIET_CLASS = "text-text-muted hover:text-text";

/** The hairline between the project chip and the rest. */
export function ChipDivider() {
  return <span aria-hidden="true" className="mx-1 h-3.5 w-px shrink-0 bg-border" />;
}

/** The project's mark: its first letter on a small tile, as in the rail. */
function ProjectTile({ name }: { readonly name: string }) {
  return (
    <span
      aria-hidden="true"
      className="flex size-3.5 shrink-0 items-center justify-center rounded-sm bg-surface-2 text-ui-xs leading-none font-semibold text-text uppercase"
    >
      {name.slice(0, 1)}
    </span>
  );
}

/** The draft header reads the root head under this same key; this reuses its entry. */
const DRAFT_HEAD_REFRESH_KEY = "draft";
const PROJECT_MENU_LABEL = "Start in";

/**
 * A draft's project chip: the project's tile, its name and the checked-out branch. Its menu lists
 * every project of the workspace; picking one moves the draft there (its first message starts
 * the chat in that project).
 */
export function ProjectChip({
  projectId,
  disabled = false,
  onChange,
}: {
  readonly projectId: string;
  readonly disabled?: boolean;
  readonly onChange: (projectId: string) => void;
}) {
  const workspace = useWorkspace();
  const projects = workspace?.projects.map(({ project }) => project) ?? [];
  const name = projects.find((p) => p.id === projectId)?.name ?? "";
  const head = useProjectHead(projectId, null, DRAFT_HEAD_REFRESH_KEY);
  const branch =
    head?.state === "branch" ? head.name : head?.state === "detached" ? head.sha.slice(0, 7) : null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="composer-project"
          aria-label={`Project: ${name}${branch === null ? "" : `, branch ${branch}`}`}
          title={branch === null ? name : `${name} · ${branch}`}
          className={cn(CHIP_CLASS, "min-w-0 shrink")}
        >
          <ProjectTile name={name} />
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
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-56">
        <DropdownMenuLabel className="text-ui-xs font-normal text-text-muted">
          {PROJECT_MENU_LABEL}
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup value={projectId} onValueChange={onChange}>
          {projects.map((p) => (
            <DropdownMenuRadioItem
              key={p.id}
              value={p.id}
              data-testid="composer-project-option"
              className="text-ui-sm"
            >
              <ProjectTile name={p.name} />
              <span className="min-w-0 truncate">{p.name}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The models that follow a family's newest version (the CLI's aliases) go under their own label. */
const LATEST_SUFFIX = " (latest)";
const FOLLOW_NEWEST_LABEL = "Follow newest";
const AGENT_MENU_LABEL = "Agent";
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

const MENU_CONTENT_SELECTOR = '[data-slot="dropdown-menu-content"]';
const AGENT_OPTION_SELECTOR = '[data-testid="agent-option"]';

const PILL_CLASS =
  "flex h-6.5 min-w-0 shrink items-center rounded-md text-ui-sm text-text ring-1 ring-border ring-inset";

/** The pill's face: the agent's mark and name, a hairline, the model. */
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
      <span className="flex shrink-0 items-center gap-1.5 pr-2 pl-1.5">
        <AgentMark kind={agent} className="size-4 [&_svg]:size-3" />
        {/* A narrow panel (under 448 px) keeps the agent's mark and the model. */}
        <span className="@max-md/panel:sr-only">
          {fixed ? <span className="sr-only">{FIXED_AGENT_PREFIX}</span> : null}
          {agentLabel}
        </span>
      </span>
      <span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-border" />
      <span className="flex min-w-0 items-center gap-1.5 pr-1.5 pl-2">
        <span
          data-testid="model-picker"
          data-fixed={fixed ? "true" : undefined}
          className="min-w-0 truncate"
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
  const [open, setOpen] = useState(false);
  /** The agent whose models show beside the agent list. */
  const [openAgent, setOpenAgent] = useState<string | null>(null);
  // After the menu's own effects (a sub closes itself as it mounts or loses focus): the current
  // agent's models show beside the list each time the menu opens.
  useEffect(() => {
    if (open) setOpenAgent(agent);
  }, [open, agent]);
  if (onChange === undefined) {
    return (
      <span
        data-testid="agent-picker"
        data-fixed="true"
        title={`${FIXED_AGENT_PREFIX}${agentLabel} · ${FIXED_MODEL_PREFIX}${modelLabel}`}
        className={cn(PILL_CLASS, "text-text-muted")}
      >
        <PillFace agent={agent} agentLabel={agentLabel} modelLabel={modelLabel} fixed />
      </span>
    );
  }
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setOpenAgent(next ? agent : null);
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="agent-picker"
          aria-label={`Agent and model: ${agentLabel}, ${modelLabel}`}
          title={`${agentLabel} · ${modelLabel}`}
          className={cn(
            PILL_CLASS,
            "cursor-default hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-text-muted data-[state=open]:bg-surface-2",
          )}
        >
          <PillFace agent={agent} agentLabel={agentLabel} modelLabel={modelLabel} fixed={false} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-42">
        <DropdownMenuLabel className="text-ui-xs font-normal text-text-muted">
          {AGENT_MENU_LABEL}
        </DropdownMenuLabel>
        {agents.map((a) => {
          const { pinned, latest } = groupModels(a.models);
          const current = a.id === agent;
          // A stored id the agent no longer lists (an older thread's) still shows, chosen.
          const unknown = current && !a.models.some((m) => m.id === model);
          return (
            <DropdownMenuSub
              key={a.id}
              open={openAgent === a.id}
              onOpenChange={(next) =>
                setOpenAgent((was) => (next ? a.id : was === a.id ? null : was))
              }
            >
              <DropdownMenuSubTrigger
                data-testid="agent-option"
                data-agent={a.id}
                className="text-ui-sm"
              >
                <AgentMark kind={a.id} className="size-4 [&_svg]:size-3" />
                <span className="flex-1">{a.label}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuPortal>
                <DropdownMenuSubContent
                  sideOffset={4}
                  data-testid="model-menu"
                  // The root list takes focus as the menu opens: that must not close the models
                  // shown beside it. Only another agent's row taking focus does.
                  onFocusOutside={(event) => {
                    const to = event.target instanceof Element ? event.target : null;
                    if (to?.closest(MENU_CONTENT_SELECTOR) != null && to.closest(AGENT_OPTION_SELECTOR) === null) event.preventDefault();
                  }}
                  aria-label={`${a.label} models`}
                  className="w-46"
                >
                  <DropdownMenuLabel className="text-ui-xs font-normal text-text-muted">
                    {a.label} models
                  </DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    value={current ? model : ""}
                    onValueChange={(m) => onChange(a.id, m)}
                  >
                    {pinned.map((m) => (
                      <DropdownMenuRadioItem key={m.id} value={m.id} className="text-ui-sm">
                        {m.label}
                      </DropdownMenuRadioItem>
                    ))}
                    {unknown ? (
                      <DropdownMenuRadioItem value={model} className="text-ui-sm">
                        {model}
                      </DropdownMenuRadioItem>
                    ) : null}
                  </DropdownMenuRadioGroup>
                  {latest.length === 0 ? null : (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuLabel className="text-ui-xs font-normal text-text-muted">
                        {FOLLOW_NEWEST_LABEL}
                      </DropdownMenuLabel>
                      <DropdownMenuRadioGroup
                        value={current ? model : ""}
                        onValueChange={(m) => onChange(a.id, m)}
                      >
                        {latest.map((m) => (
                          <DropdownMenuRadioItem key={m.id} value={m.id} className="text-ui-sm">
                            {m.label}
                          </DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuRadioGroup>
                    </>
                  )}
                </DropdownMenuSubContent>
              </DropdownMenuPortal>
            </DropdownMenuSub>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
