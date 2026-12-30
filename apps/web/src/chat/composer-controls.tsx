import { ariaShortcut, formatShortcut } from "@/dock/shortcuts";
import { type Account, type AgentInfo, type AgentModel, type DetectedAgent, effortLabel, isGeneralProject } from "@aftermath/contracts";
import { AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { filterOptions } from "@/components/ui/combobox-match";
import { Icon } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useProjectHead } from "@/data/project-head";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import { EffortSlider } from "./effort-slider";
import { ModelMenu } from "./model-menu";
import { ProjectMenu } from "./project-menu";
import type { DraftRepos } from "@/repos/draft-repos";
import { DraftReposMenu } from "@/repos/draft-repos-menu";

/*
 * The composer's controls. Inside the message box stands who answers (the model with its effort),
 * beside attach; the rest is the quiet row under the box (`composer-under.tsx`). Every chip is 28 px
 * tall, 8 px round, with a soft fill only under the pointer.
 */

/** A chip of the controls row (a ghost `Button`, or a `SelectTrigger` drawn the same). */
export const CHIP_CLASS =
  "h-7 gap-1.5 rounded-md border-0 bg-transparent px-2 text-ui-base font-normal text-text shadow-none hover:bg-s3-fill has-[>svg]:px-2 dark:bg-transparent dark:hover:bg-s3-fill";
/** A chip whose choice is off or at rest (Worktree off, the permission mode): muted until hovered. */
export const CHIP_QUIET_CLASS = "text-text-muted hover:text-text";
/** A chip of the row under the box: smaller and muted. */
export const UNDER_CLASS = cn(CHIP_CLASS, CHIP_QUIET_CLASS, "px-1.5 text-ui-sm has-[>svg]:px-1.5");
/** Its words, gone from a chat panel at its narrowest (the icon stays, the name is in its label). */
export const UNDER_NAME_CLASS = "@max-xs/panel:sr-only";
/** Something about it keeps a message from running. */
export const UNDER_PROBLEM_CLASS = "text-warn hover:text-warn";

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
const NO_PROJECT_LABEL = "No project";
const NO_PROJECT_DESC = "A thread without files";

/**
 * A draft's project chip: the project's tile, its name and the checked-out branch — or "No project"
 * for a thread without one. Its menu picks another project, or adds one; the draft moves there.
 */
export function ProjectChip({
  projectId,
  disabled = false,
  repos,
  onChange,
}: {
  readonly projectId: string | null;
  readonly disabled?: boolean;
  /** Which of its repositories the thread may change (a project of several). */
  readonly repos?: DraftRepos;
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
  return (
    <ProjectMenu projectId={projectId} onChange={onChange} before={repos === undefined || repos.repos.length === 0 ? undefined : (toProjects) => <DraftReposMenu repos={repos} toProjects={toProjects} />}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="composer-project"
        disabled={disabled}
        aria-label={isNone ? "No project" : `Project: ${name}${branch === null ? "" : `, branch ${branch}`}`}
        title={`${isNone ? NO_PROJECT_DESC : branch === null ? name : `${name} · ${branch}`} ${formatShortcut("choose-project")}`}
        aria-keyshortcuts={ariaShortcut("choose-project")}
        // In a tight row the project's name gives way first.
        className={cn(UNDER_CLASS, "max-w-fit min-w-0 shrink data-[state=open]:bg-s3-fill")}
      >
        {isNone ? <Icon name="chat" size="sm" className="text-text-muted" aria-hidden="true" /> : <ProjectTile name={name} />}
        <span className="max-w-48 min-w-0 truncate">{name}</span>
        {branch === null ? null : (
          <span
            data-testid="composer-project-branch"
            // A long name and branch: the branch gives way first, and alone: half a pixel off the
            // name would already cost it two letters.
            className="max-w-40 min-w-0 shrink-[9999] truncate font-mono text-ui-xs text-text-muted @max-md/panel:hidden"
          >
            {branch}
          </span>
        )}
        <Icon name="chevronDown" size="sm" className="text-text-muted" aria-hidden="true" />
      </Button>
    </ProjectMenu>
  );
}

/** The models that follow a family's newest version (the CLI's aliases) go under their own label. */
const LATEST_SUFFIX = " (latest)";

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

/** AFT-650: whether a provider can run a chat now; when not, why and what fixes it. */
export type AgentAvailability =
  | { readonly state: "ready" }
  | { readonly state: "signed-out" | "not-installed"; readonly reason: string; readonly action: string };

const READY: AgentAvailability = { state: "ready" };

/**
 * AFT-650: a provider is ready when one of its accounts is logged in (that proves the CLI is there,
 * whatever the PATH says, as onboarding's `agentState`); not installed when the install check did
 * not find it; signed out when it has no account or every one needs a login. A scripted (E2E)
 * agent, or accounts not loaded yet, never grey a provider out.
 */
export const agentAvailability = (
  agent: AgentInfo,
  accounts: ReadonlyArray<Pick<Account, "kind" | "status">> | null | undefined,
  detected: ReadonlyArray<DetectedAgent> | null | undefined,
): AgentAvailability => {
  if (agent.scripted || accounts === null || accounts === undefined) return READY;
  const own = accounts.filter((a) => a.kind === agent.id);
  if (own.some((a) => a.status === "ok")) return READY;
  if (detected?.find((d) => d.id === agent.id)?.found === false) {
    return { state: "not-installed", reason: `${agent.label} is not installed on this Mac`, action: "Install" };
  }
  if (own.length === 0) return { state: "signed-out", reason: `No ${agent.label} account yet`, action: "Sign in" };
  if (own.every((a) => a.status === "needs-login")) {
    return { state: "signed-out", reason: `${agent.label} is signed out`, action: "Sign in" };
  }
  return READY;
};

/** One model found by the search, with its provider. */
export type ModelHit = { readonly agent: AgentInfo; readonly model: AgentModel };

/**
 * AFT-650: the search across every provider: the models whose label (or provider's name) matches
 * what was typed, best first, in one flat list. An empty query finds nothing (the tree shows).
 */
export const searchModels = (agents: ReadonlyArray<AgentInfo>, query: string): ReadonlyArray<ModelHit> => {
  if (query.trim() === "") return [];
  const all = agents.flatMap((agent) => agent.models.map((model) => ({ agent, model, label: model.label, keywords: [agent.label] })));
  return filterOptions(all, query).map(({ option }) => ({ agent: option.agent, model: option.model }));
};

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
 * it opens the two-step `ModelMenu` (AFT-650: the providers, each one's models beside it), with
 * the Effort control under them; picking a model of another agent switches both. On a thread too
 * (AFT-651): the composer applies the same agent's model at once and holds another agent's for the
 * next message, or any pick made while a turn runs for that turn's end. Without `onChange` the chip
 * is fixed: it reads as text, and only its effort opens.
 */
export function AgentModelPill({
  agents,
  agent,
  model,
  effort,
  handsOverFrom,
  onChange,
  onEffortChange,
}: {
  readonly agents: ReadonlyArray<AgentInfo>;
  readonly agent: AgentInfo["id"];
  readonly model: string;
  /** The chosen effort; absent or null: the model's default. */
  readonly effort?: string | null | undefined;
  /** The agent the thread is with now (`ModelMenu`). */
  readonly handsOverFrom?: AgentInfo["id"] | undefined;
  /** Absent: the agent and model are fixed (a thread whose turn runs). */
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
      <EffortSlider model={modelInfo} effort={shown} onChange={onEffortChange} />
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
                aria-keyshortcuts={ariaShortcut("choose-effort")}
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
  return (
    <ModelMenu agents={agents} agent={agent} model={model} effortControl={effortControl} handsOverFrom={handsOverFrom} onChange={onChange}>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="agent-picker"
        aria-label={label}
        title={`${title} ${formatShortcut("choose-model")}`}
        aria-keyshortcuts={`${ariaShortcut("choose-model")} ${ariaShortcut("choose-effort")}`}
        className={cn(CHIP_CLASS, CHIP_FACE_CLASS, "data-[state=open]:bg-s3-fill")}
      >
        <ChipFace agent={agent} modelLabel={modelLabel} fixed={false} />
        {shown === null ? null : <EffortText effort={shown} />}
        <Icon name="chevronDown" size="sm" className="text-text-muted" aria-hidden="true" />
      </Button>
    </ModelMenu>
  );
}
