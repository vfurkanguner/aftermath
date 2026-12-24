import { type Account, type AgentInfo, type AgentModel, type DetectedAgent, effortLabel, isGeneralProject } from "@aftermath/contracts";
import type * as React from "react";
import { useEffect, useRef, useState } from "react";
import { AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboboxOption } from "@/components/ui/combobox";
import { filterOptions } from "@/components/ui/combobox-match";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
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
import { useOverlayRoot } from "@/components/ui/overlay-root";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { useAccounts } from "@/data/accounts";
import { call } from "@/data/connection";
import { useProjectHead } from "@/data/project-head";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import { openSettingsTab } from "@/settings/settings-store";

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
const NO_PROJECT_DESC = "Daily thread · not tied to a git project";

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
          aria-label={isNone ? "No project (daily thread)" : `Project: ${name}${branch === null ? "" : `, branch ${branch}`}`}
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
    return { state: "not-installed", reason: `${agent.label} is not installed on this Mac`, action: "Install…" };
  }
  if (own.length === 0) return { state: "signed-out", reason: `No ${agent.label} account yet`, action: "Sign in…" };
  if (own.every((a) => a.status === "needs-login")) {
    return { state: "signed-out", reason: `${agent.label} is signed out`, action: "Sign in…" };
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

/** This Mac's agents (`DetectAgents`, a file check), asked again each time `asking` turns on. */
function useDetectedAgents(asking: boolean): ReadonlyArray<DetectedAgent> | null {
  const [detected, setDetected] = useState<ReadonlyArray<DetectedAgent> | null>(null);
  useEffect(() => {
    if (!asking) return;
    let live = true;
    void call((c) => c.DetectAgents({})).then((r) => {
      if (live && r.ok) setDetected(r.value);
    });
    return () => {
      live = false;
    };
  }, [asking]);
  return detected;
}

const MARK_CLASS = "size-4 [&_svg]:size-3";
const isTypedKey = (e: React.KeyboardEvent): boolean => e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey && !e.altKey;

/** A provider's models, as the submenu lists them: pinned first, then those that follow the newest. */
function ProviderModels({
  info,
  agent,
  model,
  onChange,
}: {
  readonly info: AgentInfo;
  readonly agent: AgentInfo["id"];
  readonly model: string;
  readonly onChange: (agent: AgentInfo["id"], model: string) => void;
}) {
  const container = useOverlayRoot();
  const { pinned, latest } = groupModels(info.models);
  // A stored id the agent no longer lists (an older thread's) still shows, chosen.
  const stale = info.id === agent && !info.models.some((m) => m.id === model) ? [{ id: model, label: model }] : [];
  const row = (m: AgentModel) => (
    <DropdownMenuRadioItem key={m.id} value={m.id} data-agent={info.id} data-model={m.id}>
      {m.label}
    </DropdownMenuRadioItem>
  );
  // Portaled, as the root menu is: inside the root's surface (scrolling, and transformed while it
  // opens) the submenu would be placed and clipped by it, so a click on a model could miss it.
  return (
    <DropdownMenuPortal container={container}>
      <DropdownMenuSubContent
        data-testid="model-menu"
        data-agent={info.id}
        aria-label={`${info.label} models`}
        sideOffset={6}
        className="max-h-(--radix-dropdown-menu-content-available-height) w-56"
      >
        <DropdownMenuRadioGroup value={info.id === agent ? model : ""} onValueChange={(v) => onChange(info.id, v)}>
          {[...pinned, ...stale].map(row)}
          {latest.length === 0 ? null : (
            <>
              <DropdownMenuLabel>Follows newest</DropdownMenuLabel>
              {latest.map(row)}
            </>
          )}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuPortal>
  );
}

/**
 * AFT-650: the model chip's menu, in two steps (the Radix submenu: it opens on hover, focus or →,
 * and keeps open while the pointer travels to it). Level 1: a search field, a row per provider
 * (its mark, its name, the current model when it is that provider's), then the Effort control.
 * Level 2: the provider's models. Typing replaces the rows with every provider's matching models,
 * flat, each with its provider's mark. A provider that cannot run shows greyed with the reason,
 * and a row that opens Settings › Accounts.
 */
function ModelMenu({
  agents,
  agent,
  model,
  effortControl,
  onChange,
  children,
}: {
  readonly agents: ReadonlyArray<AgentInfo>;
  readonly agent: AgentInfo["id"];
  readonly model: string;
  readonly effortControl: React.ReactNode;
  readonly onChange: (agent: AgentInfo["id"], model: string) => void;
  readonly children: React.ReactElement;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const accounts = useAccounts();
  const detected = useDetectedAgents(open);
  const contentRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const hits = searchModels(agents, query);
  const searching = query.trim() !== "";
  const firstItem = (): HTMLElement | null =>
    contentRef.current?.querySelector<HTMLElement>('[role^="menuitem"]:not([data-disabled])') ?? null;
  /** The root menu's enabled rows (the portaled submenu's are not in it). */
  const rows = (): HTMLElement[] => Array.from(contentRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([data-disabled])') ?? []);
  const effortGroup = (): HTMLElement | null => contentRef.current?.querySelector<HTMLElement>('[data-testid="effort-control"]') ?? null;
  /** The effort segment keyboard focus lands on: the chosen one, else the first. */
  const effortStop = (): HTMLElement | null =>
    effortGroup()?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]') ??
    effortGroup()?.querySelector<HTMLElement>('[role="radio"]') ??
    null;
  /**
   * Tab and Shift+Tab move between the menu's three parts (Radix keeps Tab from leaving a menu, and
   * the arrows rove only its rows): the search field, the rows (the current provider's, else the
   * first), then the Effort segments, whose arrows change the effort.
   */
  const cycleFocus = (from: HTMLElement, back: boolean): void => {
    const current =
      contentRef.current?.querySelector<HTMLElement>('[role^="menuitem"]:not([data-disabled]):is([data-current="true"],[data-checked="true"])') ??
      firstItem();
    const stops = [
      { kind: "search", el: searchRef.current },
      { kind: "rows", el: current },
      { kind: "effort", el: effortStop() },
    ].filter((s): s is { kind: string; el: HTMLElement } => s.el !== null);
    const kind = from === searchRef.current ? "search" : effortGroup()?.contains(from) === true ? "effort" : "rows";
    const at = Math.max(0, stops.findIndex((s) => s.kind === kind));
    stops[(at + (back ? -1 : 1) + stops.length) % stops.length]?.el.focus();
  };
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent
        ref={contentRef}
        side="top"
        align="start"
        data-testid="agent-model-menu"
        aria-label={AGENT_MENU_LABEL}
        className="w-72"
        onKeyDown={(e) => {
          const target = e.target as HTMLElement;
          // Keys from the portaled submenu bubble here through React: Radix handles those.
          const inRoot = contentRef.current?.contains(target) === true;
          if (inRoot && e.key === "Tab") {
            e.preventDefault();
            cycleFocus(target, e.shiftKey);
            return;
          }
          // ↓ on the last row goes on to the Effort segments.
          if (inRoot && e.key === "ArrowDown" && target === rows().at(-1) && effortStop() !== null) {
            e.preventDefault();
            effortStop()?.focus();
            return;
          }
          // Backspace keeps editing the search when focus moved off the field (a hovered result).
          if (e.key === "Backspace" && target !== searchRef.current && query !== "") {
            e.preventDefault();
            setQuery((q) => q.slice(0, -1));
            searchRef.current?.focus();
            return;
          }
          // Typing anywhere in the menu goes to the search (not the menu's own typeahead).
          if (e.defaultPrevented || target === searchRef.current || !isTypedKey(e)) return;
          e.preventDefault();
          setQuery((q) => q + e.key);
          searchRef.current?.focus();
        }}
      >
        <div className="flex h-8 items-center gap-2 px-2 pb-1">
          <Icon name="search" size="sm" className="text-text-muted" aria-hidden="true" />
          <input
            ref={searchRef}
            data-testid="model-search"
            type="text"
            value={query}
            placeholder="Search models…"
            aria-label="Search models"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // Escape closes the menu (its listener is on the document); the rest stays in the field.
              if (e.key === "Escape") return;
              e.stopPropagation();
              if (e.key === "Tab") {
                e.preventDefault();
                cycleFocus(e.currentTarget, e.shiftKey);
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                firstItem()?.focus();
              } else if (e.key === "Enter" && hits[0] !== undefined) {
                e.preventDefault();
                onChange(hits[0].agent.id, hits[0].model.id);
                setOpen(false);
                setQuery("");
              }
            }}
            className="h-full min-w-0 flex-1 bg-transparent text-ui-base text-text outline-hidden placeholder:text-text-muted"
          />
        </div>
        <DropdownMenuSeparator className="mt-0" />
        {searching ? (
          hits.length === 0 ? (
            <div className="flex h-12 items-center justify-center text-ui-sm text-text-muted">No models match</div>
          ) : (
            hits.map(({ agent: a, model: m }) => (
              <DropdownMenuItem
                key={`${a.id}:${m.id}`}
                data-testid="model-search-result"
                data-agent={a.id}
                data-model={m.id}
                data-checked={a.id === agent && m.id === model ? "true" : undefined}
                // The provider's mark says whose model it is; its name is read out with the model's.
                aria-label={`${a.label} ${m.label}`}
                icon={<AgentMark kind={a.id} className={MARK_CLASS} />}
                meta={a.id === agent && m.id === model ? <Icon name="check" size="sm" className="text-text" aria-hidden="true" /> : undefined}
                onSelect={() => onChange(a.id, m.id)}
              >
                {m.label}
              </DropdownMenuItem>
            ))
          )
        ) : (
          agents.map((a) => {
            const availability = agentAvailability(a, accounts, detected);
            const mark = <AgentMark kind={a.id} className={MARK_CLASS} />;
            // The chat's own provider is never greyed out: its draft is already on it.
            if (availability.state !== "ready" && a.id !== agent) {
              return (
                <div key={a.id} role="none">
                  <DropdownMenuItem
                    disabled
                    data-testid="agent-option"
                    data-agent={a.id}
                    data-unavailable={availability.state}
                    title={availability.reason}
                    // Greyed, but still under the pointer so its tooltip shows.
                    className="data-[disabled]:pointer-events-auto"
                    icon={mark}
                    meta={availability.state === "signed-out" ? "Signed out" : "Not installed"}
                  >
                    {a.label}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    data-testid="agent-option-action"
                    data-agent={a.id}
                    className="pl-8.5 text-text-muted"
                    onSelect={() => openSettingsTab("accounts")}
                  >
                    {availability.action}
                  </DropdownMenuItem>
                </div>
              );
            }
            return (
              <DropdownMenuSub key={a.id}>
                <DropdownMenuSubTrigger
                  data-testid="agent-option"
                  data-agent={a.id}
                  data-current={a.id === agent ? "true" : undefined}
                  icon={mark}
                  meta={a.id === agent ? modelLabelOf(a, model) : undefined}
                >
                  {a.label}
                </DropdownMenuSubTrigger>
                <ProviderModels info={a} agent={agent} model={model} onChange={onChange} />
              </DropdownMenuSub>
            );
          })
        )}
        {effortControl === null ? null : (
          <>
            <DropdownMenuSeparator />
            <div className="px-2 pt-1 pb-1.5">{effortControl}</div>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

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
 * it opens the two-step `ModelMenu` (AFT-650: the providers, each one's models beside it), with
 * the Effort control under them; picking a model of another agent switches both. On a thread too
 * (AFT-651): the composer applies the same agent's model at once and holds another agent's for the
 * next message. While a turn runs the chip is fixed: it reads as text, and only its effort opens.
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
  return (
    <ModelMenu agents={agents} agent={agent} model={model} effortControl={effortControl} onChange={onChange}>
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
    </ModelMenu>
  );
}
