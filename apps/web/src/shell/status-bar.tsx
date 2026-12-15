import type { Machine, McpServersList } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { Icon, type IconName } from "@/components/ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useAppSettings } from "@/data/accounts";
import { call, onConnected } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { checkPlanUsage } from "@/data/usage";
import { openUsage } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { isRemoteWindow } from "@/remote/remote-config";
import { KEEP_AWAKE_MODE_LABEL } from "@/settings/power-section";
import { openSettingsTab } from "@/settings/settings-store";
import { SPOTLIGHT_PREFIXES } from "@/spotlight/constants";
import { openSpotlight } from "@/spotlight/spotlight-host";
import { useFiveHourWindow } from "@/usage/five-hour";
import { updateTile } from "./rail-update";
import { ResourcesItem } from "./resources/resources-item";
import { StatusPorts } from "./status-ports";
import {
  REFRESH_HINT,
  SHORTCUTS_HINT,
  USAGE_HINT,
  busyMachines,
  connectedMcpServers,
  keepAwakeHint,
  machinesHint,
  mcpHint,
  sandboxHint,
  sandboxWarnings,
  terminalsHint,
  usedPercent,
} from "./status-bar-words";

/*
 * The status bar (UI v2; design docs/design/ui-v2/StatusBar.dc.html; spec
 * docs/superpowers/specs/2026-12-13-ui-v2-board-cards.md, Goal 1 item 6). 30 px, muted 12 px text,
 * the full window width under the sidebar and the content. Left: "Used", the Claude mark and the
 * 5-hour window's share (Usage), the sandbox's warnings, refresh. Right: keep this Mac awake
 * (Settings › General › Power), keyboard shortcuts (the Spotlight's commands, each with its
 * shortcut), Resources (memory and CPU of the app, agents, terminals and tests), terminal sessions,
 * the ports listening in the workspaces (`status-ports.tsx`, with its popover), connected MCP
 * servers, busy machines, and the update chip (the
 * rail's update tile: same state, same action). Every item reads a source the app already has
 * and does what its own screen does; nothing here is stored or decided anew.
 */

/** How often the counts without a live stream (terminals, MCP servers) are asked again. */
const POLL_MS = 30_000;

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/60";
/** Every item: 24 px high (the hit-target floor) in the 30 px bar, the design's 6 px sides. */
const ITEM = "inline-flex h-6 min-w-6 shrink-0 items-center justify-center gap-1.5 rounded-md px-1.5";
const BUTTON = cn(ITEM, "cursor-pointer text-text-muted hover:bg-surface hover:text-text disabled:cursor-default", FOCUS);
const COUNT = "font-mono text-ui-xs tabular-nums";

function Hint({ text, children }: { readonly text: string; readonly children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="top">{text}</TooltipContent>
    </Tooltip>
  );
}

/** A right-side item: an icon, its count when it has one, the tooltip's words as its name. */
function BarButton({
  testId,
  icon,
  hint,
  count,
  onClick,
  className,
  ...rest
}: {
  readonly testId: string;
  readonly icon: IconName;
  readonly hint: string;
  readonly count?: number;
  readonly onClick?: () => void;
  readonly className?: string;
  readonly "data-awake"?: string;
}) {
  return (
    <Hint text={hint}>
      <button type="button" data-testid={testId} aria-label={hint} onClick={onClick} className={cn(BUTTON, className)} {...rest}>
        <Icon name={icon} size="sm" />
        {count === undefined ? null : (
          <span data-testid={`${testId}-count`} className={COUNT}>
            {count}
          </span>
        )}
      </button>
    </Hint>
  );
}

/** The live terminals (`ListTerminals`, the server's own list), asked on connect, on refresh and every 30 s. */
function useTerminalCount(tick: number, connectedAt: number): number | null {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    const ask = (): void => {
      void call((c) => c.ListTerminals({})).then((r) => {
        if (live) setCount(r.ok ? r.value.length : null);
      });
    };
    ask();
    const id = setInterval(ask, POLL_MS);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [tick, connectedAt]);
  return count;
}

/** Settings › MCP servers' lists, every project's, asked on connect, on refresh, per workspace and every 30 s. */
function useMcpCount(tick: number, connectedAt: number): number | null {
  const workspace = useWorkspace();
  const ids = (workspace?.projects ?? []).map((e) => e.project.id).join("\n");
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    const projectIds = ids === "" ? [] : ids.split("\n");
    const ask = (): void => {
      void Promise.all(projectIds.map((projectId) => call((c) => c.ListMcpServers({ projectId })))).then((rs) => {
        if (!live) return;
        const lists: McpServersList[] = [];
        for (const r of rs) if (r.ok) lists.push(r.value);
        // A host's window may not list them (host only): the item then stays away.
        setCount(projectIds.length > 0 && lists.length === 0 ? null : connectedMcpServers(lists));
      });
    };
    ask();
    const id = setInterval(ask, POLL_MS);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [ids, tick, connectedAt]);
  return count;
}

/** The machines list (`WatchMachines`, as Settings › Machines reads it): live. */
function useMachines(): ReadonlyArray<Machine> | null {
  const [machines, setMachines] = useState<ReadonlyArray<Machine> | null>(null);
  useEffect(
    () => onConnected((client) => Stream.runForEach(client.WatchMachines({}), (list) => Effect.sync(() => setMachines(list))).pipe(Effect.ignore)),
    [],
  );
  return machines;
}

export function StatusBar() {
  const remote = isRemoteWindow();
  const settings = useAppSettings();
  const { accountId, view } = useFiveHourWindow();
  // `connectedAt` re-asks the lists after every (re)connect; `tick` after a refresh.
  const [connectedAt, setConnectedAt] = useState(0);
  useEffect(() => onConnected(() => Effect.sync(() => setConnectedAt(Date.now()))), []);
  const [tick, setTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const terminals = useTerminalCount(tick, connectedAt);
  const mcp = useMcpCount(tick, connectedAt);
  const machines = useMachines();
  const workspace = useWorkspace();

  const refresh = useCallback((): void => {
    setTick((t) => t + 1);
    if (accountId === undefined) return;
    // Usage's own "Check now": the plan watchers then carry the new share here and to the sidebar.
    setRefreshing(true);
    void checkPlanUsage(accountId).finally(() => setRefreshing(false));
  }, [accountId]);

  const warnings = sandboxWarnings(settings?.sandboxPathIssues);
  const keepingAwake = settings?.keepingAwake;
  const mode = settings?.power.keepAwake;
  const update = remote ? null : updateTile(settings?.releaseUpdate, Date.now());
  const busy = machines === null ? null : busyMachines(machines);

  return (
    <footer
      data-testid="status-bar"
      aria-label="Status"
      className="flex h-7.5 w-full shrink-0 items-center gap-0.5 pr-2.5 pl-3.5 text-ui-sm text-text-muted"
    >
      {accountId === undefined ? null : (
        <Hint text={USAGE_HINT}>
          <button
            type="button"
            data-testid="status-usage"
            aria-label={`${USAGE_HINT}: ${usedPercent(view?.left)} used`}
            onClick={openUsage}
            className={BUTTON}
          >
            <span>Used</span>
            <AgentLogoMark agent="claude" size="sm" />
            <span data-testid="status-usage-percent" className={cn(COUNT, "text-text")}>
              {usedPercent(view?.left)}
            </span>
          </button>
        </Hint>
      )}
      {warnings === 0 ? null : (
        <BarButton
          testId="status-sandbox"
          icon="warning"
          hint={sandboxHint(warnings)}
          onClick={() => openSettingsTab("sandbox")}
          className="ml-1.5 text-warn hover:text-warn"
        />
      )}
      <Hint text={REFRESH_HINT}>
        <button
          type="button"
          data-testid="status-refresh"
          aria-label={REFRESH_HINT}
          aria-busy={refreshing}
          disabled={refreshing}
          onClick={refresh}
          className={BUTTON}
        >
          <Icon name="refresh" size="sm" className={cn(refreshing && "motion-safe:animate-spin")} />
        </button>
      </Hint>
      <span className="flex-1" />
      {remote ? null : (
        <BarButton
          testId="status-keep-awake"
          icon="keepAwake"
          hint={keepAwakeHint(mode === undefined ? undefined : KEEP_AWAKE_MODE_LABEL[mode], keepingAwake)}
          onClick={() => openSettingsTab("general")}
          className={cn(keepingAwake === true && "text-text")}
          data-awake={keepingAwake === undefined ? undefined : keepingAwake ? "true" : "false"}
        />
      )}
      <BarButton testId="status-shortcuts" icon="keyboard" hint={SHORTCUTS_HINT} onClick={() => openSpotlight(SPOTLIGHT_PREFIXES.commands)} />
      {remote ? null : <ResourcesItem className={BUTTON} tick={tick} connectedAt={connectedAt} />}
      {terminals === null ? null : (
        <Hint text={terminalsHint(terminals)}>
          {/* No screen lists the terminals: a count to read, reachable for its tooltip. */}
          <span data-testid="status-terminals" role="status" tabIndex={0} aria-label={terminalsHint(terminals)} className={cn(ITEM, FOCUS)}>
            <Icon name="terminal" size="sm" />
            <span data-testid="status-terminals-count" className={COUNT}>
              {terminals}
            </span>
          </span>
        </Hint>
      )}
      {remote ? null : (
        <StatusPorts
          tick={tick}
          connectedAt={connectedAt}
          className={BUTTON}
          countClassName={COUNT}
          fallbackProjectId={workspace?.projects[0]?.project.id}
        />
      )}
      {mcp === null ? null : <BarButton testId="status-mcp" icon="mcp" hint={mcpHint(mcp)} count={mcp} onClick={() => openSettingsTab("mcp")} />}
      {remote || busy === null ? null : (
        <BarButton testId="status-machines" icon="server" hint={machinesHint(busy)} count={busy} onClick={() => openSettingsTab("machines")} />
      )}
      {update?.active === true ? (
        <Hint text={update.hint}>
          {/* The rail's update tile's action: "Restart to update". */}
          <button
            type="button"
            data-testid="status-update"
            aria-label={update.label}
            aria-disabled={update.clickable ? undefined : true}
            onClick={update.clickable ? () => void call((c) => c.InstallReleaseUpdate({})) : undefined}
            className={cn(ITEM, update.clickable ? "cursor-pointer" : "cursor-default", "bg-signal-soft px-1.75 text-tint", FOCUS)}
          >
            <Icon name="download" size="sm" />
            <span className={COUNT}>1</span>
          </button>
        </Hint>
      ) : null}
    </footer>
  );
}

