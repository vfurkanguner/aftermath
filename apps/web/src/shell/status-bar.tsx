import { type Account, accountSignedIn, type Machine, type McpServersList } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { Icon, type IconName } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useAccounts, useAppSettings } from "@/data/accounts";
import { call, onConnected } from "@/data/connection";
import { useFirstProjectId, useProjectIdsKey } from "@/data/store";
import { checkPlanUsage, useMinuteNow, usePlanLimits } from "@/data/usage";
import { openUsage } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { isRemoteWindow } from "@/remote/remote-config";
import { KEEP_AWAKE_MODE_LABEL } from "@/settings/power-section";
import { openSettingsTab } from "@/settings/settings-store";
import { SPOTLIGHT_PREFIXES } from "@/spotlight/constants";
import { openSpotlight } from "@/spotlight/spotlight-host";
import { nextReset } from "@/usage/plan-math";
import { AUTO_CHECK_EVERY_MS, NO_PLAN_RECHECK_MS, checkableAccounts, dueChecks } from "@/usage/auto-check";
import { updateTile } from "./rail-update";
import { useUpdatePutOff } from "./update-toast";
import { releaseNotesUrl } from "./update-toast-words";
import { KeyboardShortcutsDialog } from "./keyboard-shortcuts-dialog";
import { closeKeyboardShortcuts, openKeyboardShortcuts, useKeyboardShortcutsOpen } from "./keyboard-shortcuts-open";
import { shortAgo } from "./sidebar-details";
import { ResourcesItem } from "./resources/resources-item";
import { StatusPorts } from "./status-ports";
import {
  REFRESH_HINT,
  SHORTCUTS_HINT,
  type UsageAccount,
  type UsageChipItem,
  busyMachines,
  connectedMcpServers,
  keepAwakeHint,
  leftText,
  machinesHint,
  mcpHint,
  NO_READING,
  sandboxHint,
  sandboxWarnings,
  terminalsHint,
  usageAccounts,
  USAGE_EMPTY_HINT,
  usageChipItems,
  usageHint,
  usageUpdatedAt,
} from "./status-bar-words";
import { noPlanCopy, reportsNoPlan } from "@/usage/plan-left";

/*
 * The status bar (UI v3, StatusBarSlack.dc.html): 32 px of muted 12 px Inter on the window's
 * chrome, under the rounded panel and aligned to its edges. Left: the usage chip (each agent's
 * logo and its 5-hour share left), which opens the usage popover (every account's 5-hour and
 * weekly windows, then Usage), the sandbox's warnings, refresh. Right, evenly spaced quiet icons:
 * keep this Mac awake (Settings › General › Power), keyboard shortcuts (the Spotlight's commands),
 * Resources (memory and CPU), terminal sessions, the ports listening in the workspaces
 * (`status-ports.tsx`), connected MCP servers, busy machines; then, only while a newer release is
 * available, the update pill ("Restart to update"). Every item reads a source the app already has
 * and does what its own screen does; nothing here is stored or decided anew.
 */

/** How often the counts without a live stream (terminals, MCP servers) are asked again. */
const POLL_MS = 30_000;
/** Cap usage-reset timer so macOS sleep/App Nap cannot leave expired percentages frozen. */
const RESET_WAKE_CAP_MS = 60_000;

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/60";
/** Every item: 24 px high (the hit-target floor) in the 32 px bar, the design's 7 px sides. */
const ITEM = "inline-flex h-6 min-w-6 shrink-0 items-center justify-center gap-1.25 rounded-md px-1.75";
const BUTTON = cn(ITEM, "cursor-pointer text-text-muted hover:bg-sidebar-hover hover:text-text disabled:cursor-default", FOCUS);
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

/** Delay the initial background status polls so boot chat hydration runs without RPC contention. */
const BOOT_POLL_DEFER_MS = 1_500;

const pageVisible = (): boolean => typeof document === "undefined" || document.visibilityState !== "hidden";

/** The live terminals (`ListTerminals`, the server's own list), asked on connect, on refresh and every 30 s. */
function useTerminalCount(tick: number, connectedAt: number): number | null {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    const ask = (): void => {
      if (!pageVisible()) return;
      void call((c) => c.ListTerminals({})).then((r) => {
        if (live) setCount(r.ok ? r.value.length : null);
      });
    };
    const onVisibility = (): void => {
      if (pageVisible()) ask();
    };
    let delayId: ReturnType<typeof setTimeout> | null = null;
    if (tick === 0) {
      delayId = setTimeout(ask, BOOT_POLL_DEFER_MS);
    } else {
      ask();
    }
    const id = setInterval(ask, POLL_MS);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      live = false;
      if (delayId !== null) clearTimeout(delayId);
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [tick, connectedAt]);
  return count;
}

/** Settings › MCP servers' lists, every project's, asked on connect, on refresh, per workspace and every 30 s. */
function useMcpCount(tick: number, connectedAt: number): number | null {
  const ids = useProjectIdsKey();
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    const projectIds = ids === "" ? [] : ids.split("\n");
    const ask = (): void => {
      if (!pageVisible()) return;
      void Promise.all(projectIds.map((projectId) => call((c) => c.ListMcpServers({ projectId })))).then((rs) => {
        if (!live) return;
        const lists: McpServersList[] = [];
        for (const r of rs) if (r.ok) lists.push(r.value);
        // A host's window may not list them (host only): the item then stays away.
        setCount(projectIds.length > 0 && lists.length === 0 ? null : connectedMcpServers(lists));
      });
    };
    const onVisibility = (): void => {
      if (pageVisible()) ask();
    };
    let delayId: ReturnType<typeof setTimeout> | null = null;
    if (tick === 0) {
      delayId = setTimeout(ask, BOOT_POLL_DEFER_MS);
    } else {
      ask();
    }
    const id = setInterval(ask, POLL_MS);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      live = false;
      if (delayId !== null) clearTimeout(delayId);
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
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

/** One window's meter in the usage popover: its name, when it resets, the share left and a 3 px bar of it. */
function UsageMeterRow({ meter }: { readonly meter: UsageAccount["meters"][number] }) {
  return (
    <div data-testid="status-usage-meter" data-window={meter.window} className="flex flex-col gap-1.25">
      <div className="flex items-baseline gap-2 text-ui-sm">
        <span className="text-text-muted">{meter.label}</span>
        <span className="min-w-0 flex-1 truncate text-ui-xs text-text-muted">{meter.reset === null ? "" : `· ${meter.reset}`}</span>
        <span className={cn(COUNT, meter.low ? "text-warn" : "text-text")}>{leftText(meter.left)}</span>
      </div>
      <div className="h-0.75 rounded-full bg-sidebar-line">
        {meter.left === null ? null : (
          <div className={cn("h-full rounded-full", meter.low ? "bg-warn" : "bg-text")} style={{ width: `${meter.left}%` }} />
        )}
      </div>
    </div>
  );
}

/** The usage popover (StatusBarSlack `.sb-used-pop`): every account's meters, then Settings and Usage. */
function UsagePopover({
  accounts,
  updatedAt,
  now,
  close,
}: {
  readonly accounts: ReadonlyArray<UsageAccount> | null;
  readonly updatedAt: string | null;
  readonly now: number;
  readonly close: () => void;
}) {
  const ago = updatedAt === null ? "" : shortAgo(updatedAt, now);
  return (
    <>
      <div className="flex h-8 shrink-0 items-center px-3 text-ui-sm">
        <span className="flex-1 font-medium text-text">Usage</span>
        {ago === "" ? null : (
          <span className="text-ui-xs text-text-muted">
            {ago === "now" ? "Updated just now" : /^\d+[mhdw]$/.test(ago) ? `Updated ${ago} ago` : `Updated ${ago}`}
          </span>
        )}
      </div>
      {accounts === null || accounts.length === 0 ? (
        <div data-testid="status-usage-empty" className="px-3 pt-1 pb-3 text-ui-sm text-text-muted">
          {accounts === null ? "No plan usage reported yet." : "No agent is signed in."}
        </div>
      ) : (
        <div data-testid="status-usage-accounts-list" className="min-h-0 max-h-128 overflow-y-auto">
          {accounts.map((a, i) => (
            <div
              key={a.accountId}
              data-testid="status-usage-account"
              data-account-id={a.accountId}
              className={cn("flex flex-col gap-2 px-3 py-2.5", i > 0 && "border-t border-sidebar-line")}
            >
              <div className="flex items-center gap-2.5">
                <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-surface-2">
                  <AgentLogoMark agent={a.kind} size="sm" />
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate text-ui-base font-medium text-text">{a.name}</span>
                  <span className="truncate text-ui-xs text-text-muted">{a.detail}</span>
                </span>
              </div>
              {a.meters.length === 0 ? (
                <div data-testid="status-usage-no-reading" className="text-ui-xs text-text-muted">
                  {reportsNoPlan(a.kind) ? noPlanCopy(a.kind) : "No usage reading yet"}
                </div>
              ) : (
                a.meters.map((m) => <UsageMeterRow key={m.window} meter={m} />)
              )}
            </div>
          ))}
        </div>
      )}
      <div className="flex h-9 shrink-0 items-center gap-2 border-t border-sidebar-line px-1.5 text-ui-sm">
        <button
          type="button"
          data-testid="status-usage-accounts"
          onClick={() => {
            close();
            openSettingsTab("accounts");
          }}
          className={cn("flex-1 rounded-md px-1.5 py-1 text-left text-text-muted hover:text-text", FOCUS)}
        >
          Switch accounts in Settings
        </button>
        <button
          type="button"
          data-testid="open-usage"
          onClick={() => {
            close();
            openUsage();
          }}
          className={cn("inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-text hover:bg-sidebar-hover", FOCUS)}
        >
          Open usage
          <Icon name="arrowRight" size="sm" />
        </button>
      </div>
    </>
  );
}

/**
 * The usage chip (StatusBarSlack `.sb-used`): each agent's logo and its 5-hour share left, "13% left"; a click opens the usage popover above it. Reads the plan windows live (`WatchPlanLimits`)
 * and re-renders when a shown window resets. Without an account it stays, neutral ("Usage —"), so
 * Usage always has its way in: the sidebar has no usage entry (UI v3).
 */
function UsageChip({ items, accounts, updatedAt, now }: {
  readonly items: ReadonlyArray<UsageChipItem>;
  readonly accounts: ReadonlyArray<UsageAccount> | null;
  readonly updatedAt: string | null;
  readonly now: number;
}) {
  const [open, setOpen] = useState(false);
  // "Updated … ago" stays current while the popover is open.
  const tick = useMinuteNow(open);
  const first = items[0];
  const hint = first === undefined ? USAGE_EMPTY_HINT : usageHint(first.kind);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Hint text={hint}>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="status-usage"
            data-open={open ? "true" : "false"}
            aria-label={first === undefined ? hint : `${hint}: ${first.percent}`}
            className={cn(
              "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-md bg-s3-fill px-2.5 text-text-muted hover:bg-sidebar-hover hover:text-text",
              open && "bg-sidebar-hover text-text",
              FOCUS,
            )}
          >
            {first === undefined ? <span>Usage</span> : null}
            {first === undefined ? (
              <span data-testid="usage-five-hour-text" className="inline-flex">
                <span data-testid="status-usage-percent" className={cn(COUNT, "text-text")}>
                  —
                </span>
              </span>
            ) : null}
            {items.map((item, i) => (
              <span
                key={item.accountId}
                className={cn("inline-flex items-center gap-1.5", i > 0 && "ml-1")}
              >
                <span data-testid="status-usage-logo" data-kind={item.kind} className="inline-flex">
                  <AgentLogoMark agent={item.kind} size="sm" />
                </span>
                {/* The selected Claude account's 5-hour share (it leads when there is one). */}
                <span data-testid={i === 0 && item.kind === "claude" ? "usage-five-hour-text" : undefined} className="inline-flex">
                  <span data-testid={i === 0 ? "status-usage-percent" : `status-usage-percent-${item.kind}`} className={cn(COUNT, "text-text")}>
                    {item.percent}
                  </span>
                </span>
                {item.percent === NO_READING ? null : <span>left</span>}
              </span>
            ))}
            <Icon name="chevronUp" size="sm" className="opacity-60" />
          </button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        data-testid="status-usage-popover"
        aria-label="Usage by account"
        className="flex w-85 flex-col rounded-xl p-1"
      >
        <UsagePopover accounts={accounts} updatedAt={updatedAt} now={Math.max(now, tick)} close={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}

/** The plan windows and accounts the chip and its popover read, with a re-render at the next reset or wake. */
function useUsage(): {
  readonly due: ReadonlyArray<Account>;
  readonly items: UsageChipItem[];
  /** `null` until the accounts are known; a host's window never learns them. */
  readonly accounts: UsageAccount[] | null;
  readonly updatedAt: string | null;
  readonly now: number;
} {
  const limits = usePlanLimits();
  const accountList = useAccounts();
  const rateLimits = useMemo(() => limits?.rateLimits ?? [], [limits]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => setNow(Date.now()), [rateLimits]);
  const next = nextReset(rateLimits, now);
  useEffect(() => {
    const wake = (): void => setNow(Date.now());
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    // Cap timeout at RESET_WAKE_CAP_MS so macOS sleep/App Nap cannot leave expired percentages frozen on the chip.
    const delay = next === null ? RESET_WAKE_CAP_MS : Math.min(RESET_WAKE_CAP_MS, Math.max(0, next - Date.now()) + 1000);
    const id = setTimeout(wake, delay);
    return () => {
      clearTimeout(id);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
    };
  }, [next, now]);
  const items = usageChipItems(accountList, rateLimits, now);
  const accounts = usageAccounts(accountList, rateLimits, now);
  const due = limits === null ? [] : dueChecks(accountList, rateLimits, now);
  return { due, items, accounts: accountList === null ? null : accounts, updatedAt: usageUpdatedAt(rateLimits, accounts), now };
}

export function StatusBar() {
  const remote = isRemoteWindow();
  const settings = useAppSettings();
  const usage = useUsage();
  const accountList = useAccounts();
  // `connectedAt` re-asks the lists after every (re)connect; `tick` after a refresh.
  const [connectedAt, setConnectedAt] = useState(0);
  useEffect(() => onConnected(() => Effect.sync(() => setConnectedAt(Date.now()))), []);
  const [tick, setTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const shortcutsOpen = useKeyboardShortcutsOpen();
  const refreshSeq = useRef(0);
  const autoCheckedRef = useRef<Map<string, number>>(new Map());
  const terminals = useTerminalCount(tick, connectedAt);
  const mcp = useMcpCount(tick, connectedAt);
  const machines = useMachines();
  const firstProjectId = useFirstProjectId();

  // Readings that expired or grew old are asked again (`dueChecks`), each account at most once per
  // `AUTO_CHECK_EVERY_MS`; one whose login has no plan limits only after `NO_PLAN_RECHECK_MS`.
  useEffect(() => {
    if (remote || !pageVisible()) return;
    for (const account of usage.due) {
      if (Date.now() - (autoCheckedRef.current.get(account.id) ?? 0) < AUTO_CHECK_EVERY_MS[account.kind]) continue;
      autoCheckedRef.current.set(account.id, Date.now());
      void checkPlanUsage(account.id).then((r) => {
        if (r.ok && !r.value.available) autoCheckedRef.current.set(account.id, Date.now() + NO_PLAN_RECHECK_MS - AUTO_CHECK_EVERY_MS[account.kind]);
      });
    }
  }, [usage.due, remote]);

  const refresh = useCallback((): void => {
    setTick((t) => t + 1);
    if (!remote) void call((c) => c.CheckReleaseUpdate({}));
    const targets = checkableAccounts(accountList);
    if (targets.length === 0) return;
    // Usage's own "Check now": the plan watchers then carry the new shares to the chip.
    const seq = ++refreshSeq.current;
    setRefreshing(true);
    void Promise.all(targets.map((a) => checkPlanUsage(a.id))).finally(() => {
      if (refreshSeq.current === seq) setRefreshing(false);
    });
  }, [accountList, remote]);

  const warnings = sandboxWarnings(settings?.sandboxPathIssues);
  const keepingAwake = settings?.keepingAwake;
  const mode = settings?.power.keepAwake;
  const release = settings?.releaseUpdate;
  // The toast tells it first; the pill holds an update that was put off, or that is installing now.
  const putOff = useUpdatePutOff(release?.version);
  const update = remote || !(putOff || release?.state === "installing") ? null : updateTile(release, Date.now());
  const busy = machines === null ? null : busyMachines(machines);

  return (
    <footer
      data-testid="status-bar"
      aria-label="Status"
      className="mx-2 mb-0.5 flex h-(--status-bar-height) shrink-0 items-center gap-1 px-0.5 font-status text-ui-sm text-text-muted"
    >
      <UsageChip items={usage.items} accounts={usage.accounts} updatedAt={usage.updatedAt} now={usage.now} />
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
      <BarButton testId="status-shortcuts" icon="keyboard" hint={SHORTCUTS_HINT} onClick={() => openKeyboardShortcuts()} />
      <KeyboardShortcutsDialog open={shortcutsOpen} onClose={closeKeyboardShortcuts} />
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
          fallbackProjectId={firstProjectId}
        />
      )}
      {mcp === null ? null : <BarButton testId="status-mcp" icon="mcp" hint={mcpHint(mcp)} count={mcp} onClick={() => openSettingsTab("mcp")} />}
      {remote || busy === null ? null : (
        <BarButton testId="status-machines" icon="server" hint={machinesHint(busy)} count={busy} onClick={() => openSettingsTab("machines")} />
      )}
      {update?.active === true ? (
        <>
          <span aria-hidden="true" className="mx-1.5 h-4 w-px shrink-0 bg-sidebar-line" />
          <Hint text={update.hint}>
            {/* The owner's "Restart to update" (the rail's update tile until UI v3). */}
            <button
              type="button"
              data-testid="status-update"
              aria-label={update.label}
              aria-disabled={update.clickable ? undefined : true}
              onClick={update.clickable ? () => (update.byHand === true && release?.version !== undefined ? void window.open(releaseNotesUrl(release.version)) : void call((c) => c.InstallReleaseUpdate({}))) : undefined}
              className={cn(
                "inline-flex h-5.5 shrink-0 items-center gap-1.25 rounded-full bg-signal-soft px-2.5 text-tint",
                update.clickable ? "cursor-pointer hover:bg-signal-soft/80" : "cursor-default",
                FOCUS,
              )}
            >
              <Icon name="download" size="sm" />
              <span className="text-ui-xs font-medium">{update.badge ?? "Update"}</span>
            </button>
          </Hint>
        </>
      ) : null}
    </footer>
  );
}
