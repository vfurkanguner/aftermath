import type { AgentInfo, AgentModel, DetectedAgent } from "@aftermath/contracts";
import { type KeyboardEvent, type ReactElement, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { AgentMark } from "@/components/agent-mark";
import { Icon } from "@/components/ui/icon";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useAccounts } from "@/data/accounts";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { openSettingsTab } from "@/settings/settings-store";
import { agentAvailability, groupModels, searchModels } from "./composer-controls";

/*
 * The model chip's panel: a search field, the agents at the left, the chosen agent's models beside
 * them, and the effort under both. Typing replaces the two lists with every agent's matching
 * models. An agent that cannot run yet is muted and says what it needs (Sign in, Install).
 */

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

/**
 * Where the panel stands: the chip as wide as it was when the panel opened. The chip names the
 * effort, so it grows and shrinks as the slider moves, and a panel on its live right edge would
 * slide away under the pointer.
 */
function useSteadyAnchor() {
  const chip = useRef<HTMLButtonElement>(null);
  const width = useRef(0);
  const anchor = useRef({
    getBoundingClientRect: (): DOMRect => {
      const box = chip.current?.getBoundingClientRect() ?? new DOMRect();
      return new DOMRect(box.x, box.y, width.current, box.height);
    },
  });
  const hold = (): void => {
    width.current = chip.current?.getBoundingClientRect().width ?? 0;
  };
  return { chip, anchor, hold };
}

const ROW = "flex h-9.5 w-full shrink-0 items-center gap-2 rounded-lg px-3 text-left text-ui-md outline-none hover:bg-s3-fill focus-visible:bg-s3-fill focus-visible:ring-1 focus-visible:ring-ring";
const MARK = "size-4.5 bg-transparent [&_svg]:size-4.5";
const isTypedKey = (e: KeyboardEvent): boolean => e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey && !e.altKey;

/** What a model's name leaves out: who picks behind "Default", and which ones move with a release. */
const hintOf = (info: AgentInfo, m: AgentModel): string | null =>
  m.id === "default" ? `${info.label} picks` : groupModels([m]).latest.length > 0 ? "Follows newest" : null;

export function ModelMenu({
  agents,
  agent,
  model,
  effortControl,
  handsOverFrom,
  onChange,
  children,
}: {
  readonly agents: ReadonlyArray<AgentInfo>;
  readonly agent: AgentInfo["id"];
  readonly model: string;
  readonly effortControl: ReactNode;
  /** The agent a thread is with now: another one says what it is given. */
  readonly handsOverFrom?: AgentInfo["id"] | undefined;
  readonly onChange: (agent: AgentInfo["id"], model: string) => void;
  /** The chip. */
  readonly children: ReactElement;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [shownId, setShownId] = useState<AgentInfo["id"]>(agent);
  const accounts = useAccounts();
  const detected = useDetectedAgents(open);
  const root = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const listId = useId();
  const { chip, anchor, hold } = useSteadyAnchor();
  const hits = searchModels(agents, query);
  const searching = query.trim() !== "";
  const shown = agents.find((a) => a.id === shownId);
  const handsOver = !searching && shown !== undefined && handsOverFrom !== undefined && shownId !== handsOverFrom;
  // The panel opens upwards: a line that came and went would move the agents under the pointer.
  const lists = handsOverFrom === undefined || handsOver ? "h-61" : "h-71.5";
  const grouped = groupModels(shown?.models ?? []);
  // A stored id the agent no longer lists (an older thread's) still shows, chosen.
  const stale: AgentModel[] = shown?.id === agent && !shown.models.some((m) => m.id === model) ? [{ id: model, label: model }] : [];
  const all = (selector: string): HTMLElement[] => Array.from(root.current?.querySelectorAll<HTMLElement>(selector) ?? []);
  const slider = (): HTMLElement | undefined => all('[role="slider"]')[0];
  const pick = (a: AgentInfo["id"], m: string): void => {
    onChange(a, m);
    setOpen(false);
  };
  const chosen = (list: HTMLElement[]): HTMLElement | undefined => list.find((el) => el.getAttribute("aria-selected") === "true") ?? list[0];
  /** Three stops: the search, the lists, the effort. Caught early: the popover's own loop would move the focus a second time. */
  const onTab = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== "Tab" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    const list = searching ? chosen(all('[role="option"]')) : (all('[role="tab"][data-current="true"]')[0] ?? all('[role="tab"]')[0]);
    const stops = [search.current ?? undefined, list, slider()].filter((el) => el !== undefined);
    const at = e.target === search.current ? 0 : e.target === slider() ? stops.length - 1 : 1;
    stops[(at + (e.shiftKey ? -1 : 1) + stops.length) % stops.length]?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.nativeEvent.isComposing || e.defaultPrevented) return;
    const from = e.target as HTMLElement;
    const inSearch = from === search.current;
    const go = (el: HTMLElement | undefined): void => {
      e.preventDefault();
      el?.focus();
    };
    const [tabs, options] = [all('[role="tab"]'), all('[role="option"]')];
    const rows = tabs.includes(from) ? tabs : options.includes(from) ? options : null;
    if (inSearch) {
      if (e.key === "ArrowDown") return go(searching ? options[0] : chosen(tabs));
      if (e.key === "Enter" && hits[0] !== undefined) {
        e.preventDefault();
        pick(hits[0].agent.id, hits[0].model.id);
      }
      return;
    }
    if (rows !== null) {
      const at = rows.indexOf(from);
      if (e.key === "ArrowDown") return go(rows[at + 1] ?? slider());
      if (e.key === "ArrowUp") return go(rows[at - 1] ?? search.current ?? undefined);
      if (e.key === "ArrowRight" && rows === tabs) return go(chosen(options));
      if (e.key === "ArrowLeft" && rows === options && !searching) return go(chosen(tabs));
    } else if (e.key === "ArrowUp" && from === slider()) return;
    // Typing anywhere goes to the search; Backspace and, once something is typed, Space keep editing
    // it: hovering moves the focus to a result, and Space there would pick it (Enter does).
    if (isTypedKey(e) || (e.key === " " && searching && from !== slider() && !e.metaKey && !e.ctrlKey && !e.altKey) || (e.key === "Backspace" && query !== "")) {
      e.preventDefault();
      setQuery((q) => (e.key === "Backspace" ? q.slice(0, -1) : q + e.key));
      search.current?.focus();
    }
  };
  const option = (info: AgentInfo, m: AgentModel, testId: string, mark: boolean) => {
    const checked = info.id === agent && m.id === model;
    const hint = hintOf(info, m);
    return (
      <button
        key={`${info.id}:${m.id}`}
        type="button"
        role="option"
        aria-selected={checked}
        aria-label={mark ? `${info.label} ${m.label}` : m.label}
        data-testid={testId}
        data-agent={info.id}
        data-model={m.id}
        className={cn(ROW, "text-text", checked && "bg-s3-fill font-medium")}
        // Hovering moves the focus, so the pointer and the arrows never mark two rows.
        onPointerMove={(e) => mark && e.currentTarget.focus()}
        onClick={() => pick(info.id, m.id)}
      >
        {mark ? <AgentMark kind={info.id} className={MARK} /> : null}
        <span className="min-w-0 truncate">{m.label}</span>
        {hint === null ? null : (
          <span data-hint={hint} aria-hidden="true" className="min-w-0 truncate text-ui-base font-normal text-text-muted before:content-[attr(data-hint)]" />
        )}
        {checked ? <Icon name="check" size="sm" aria-hidden className="ml-auto" /> : null}
      </button>
    );
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) hold();
        setOpen(next);
        setQuery("");
        setShownId(agent);
      }}
    >
      <PopoverTrigger ref={chip} asChild>
        {children}
      </PopoverTrigger>
      <PopoverAnchor virtualRef={anchor} />
      <PopoverContent
        ref={root}
        side="top"
        align="end"
        data-testid="agent-model-menu"
        aria-label="Model"
        className="flex w-130 flex-col overflow-hidden rounded-2xl bg-surface p-0"
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          root.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
        }}
        onKeyDownCapture={onTab}
        onKeyDown={onKeyDown}
      >
        <div className="flex h-11 shrink-0 items-center gap-2.5 border-b border-sidebar-line px-4.5">
          <Icon name="search" size="sm" className="text-text-muted" aria-hidden="true" />
          <input
            ref={search}
            data-testid="model-search"
            type="text"
            value={query}
            placeholder="Search models"
            aria-label="Search models"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            className="h-full min-w-0 flex-1 bg-transparent text-ui-md text-text outline-hidden placeholder:text-text-muted"
          />
        </div>
        {searching ? (
          <div role="listbox" aria-label="Models" className={cn("flex min-h-0 flex-col overflow-y-auto [scrollbar-width:none] p-2", lists)}>
            {hits.length === 0 ? <p className="flex h-9.5 items-center px-3 text-ui-md text-text-muted">No models match</p> : hits.map((h) => option(h.agent, h.model, "model-search-result", true))}
          </div>
        ) : (
          <div className={cn("flex min-h-0", lists)}>
            <div role="tablist" aria-orientation="vertical" aria-label="Agent" className="flex w-47.5 shrink-0 flex-col overflow-y-auto [scrollbar-width:none] border-r border-sidebar-line p-2">
              {agents.map((a) => {
                const availability = agentAvailability(a, accounts, detected);
                // The thread's own agent is never muted: its composer is already on it.
                const action = availability.state === "ready" || a.id === agent ? null : availability;
                return (
                  <button
                    key={a.id}
                    type="button"
                    role="tab"
                    aria-selected={a.id === shownId}
                    aria-controls={listId}
                    data-testid="agent-option"
                    data-agent={a.id}
                    data-current={a.id === agent ? "true" : undefined}
                    data-unavailable={action?.state}
                    title={action?.reason}
                    className={cn(ROW, "gap-2.5 px-2.5", action === null ? "text-text" : "text-text-muted", a.id === shownId && "bg-s3-fill font-medium")}
                    onFocus={() => setShownId(a.id)}
                    onPointerEnter={() => setShownId(a.id)}
                    onClick={(e) => {
                      if (action === null) return e.currentTarget.focus();
                      setOpen(false);
                      openSettingsTab("accounts");
                    }}
                  >
                    <AgentMark kind={a.id} className={MARK} />
                    <span className="min-w-0 flex-1 truncate">{a.label}</span>
                    {action === null ? null : (
                      <span data-testid="agent-option-action" className="shrink-0 text-ui-base font-normal text-text">
                        {action.action}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <div id={listId} role="listbox" aria-label={`${shown?.label ?? ""} models`} data-testid="model-menu" data-agent={shownId} className="flex min-w-0 flex-1 flex-col overflow-y-auto [scrollbar-width:none] p-2">
              {shown === undefined ? null : [...grouped.pinned, ...stale, ...grouped.latest].map((m) => option(shown, m, "model-option", false))}
            </div>
          </div>
        )}
        {!handsOver ? null : (
          <p data-testid="model-handover" className="flex h-10.5 shrink-0 items-center gap-2.5 border-t border-sidebar-line px-5 text-ui-base text-text-muted">
            <Icon name="move" size="sm" className="shrink-0" />
            <span className="truncate">{`${shown.label} gets a summary of this thread and its last messages`}</span>
          </p>
        )}
        {effortControl === null ? null : <div className="shrink-0 border-t border-sidebar-line px-5 pt-3.5 pb-4">{effortControl}</div>}
      </PopoverContent>
    </Popover>
  );
}
