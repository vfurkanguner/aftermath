import { type ListeningPort, PORTS_POLL_MS, PORTS_POLL_OPEN_MS, type PortsList } from "@aftermath/contracts";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Icon } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { call } from "@/data/connection";
import { getActiveChat, openDraft } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { openInBrowser } from "@/side/browser/browser-store";
import {
  distinctPorts,
  EXTERNAL_KEY,
  PORTS_EMPTY,
  PORTS_TITLE,
  type PortGroup,
  portCounts,
  portGroups,
  portsHeaderCounts,
  portsHint,
  portUrl,
} from "./status-ports-words";

/*
 * The status bar's Ports (2026-12-15): a plug and the number of ports listening in the owner's
 * workspaces; its popover lists every listening port, one group per project or worktree, then the
 * external ones (collapsed). A row opens `http://localhost:<port>` in the browser pane; its context
 * menu copies the address and shows the process's folder in Finder. The list is the server's
 * (`ListPorts`, lsof on the host), asked only while the window is visible: every 30 s, every 5 s
 * while the popover is open.
 */

const FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/60";
const BOOT_DEFER_MS = 1_500;

const visible = (): boolean => document.visibilityState !== "hidden";

/**
 * `ListPorts`: asked on mount (deferred briefly so boot chat hydration runs first), on (re)connect,
 * on refresh, when the popover opens and when the window shows again; then on the popover's or the
 * bar's interval, skipped while the window is hidden or minimised. `null` until the host first
 * answers; then its last good answer.
 */
function usePorts(open: boolean, tick: number, connectedAt: number): PortsList | null {
  const [list, setList] = useState<PortsList | null>(null);
  useEffect(() => {
    let live = true;
    const ask = (): void => {
      if (!visible()) return;
      void call((c) => c.ListPorts({})).then((r) => {
        // A failed ask (a reconnect, a DB hiccup) keeps the last good list: the plug and an open
        // popover never vanish under the owner for one bad poll.
        if (live && r.ok) setList(r.value);
      });
    };
    const onVisibility = (): void => {
      if (visible()) ask();
    };
    let delayId: ReturnType<typeof setTimeout> | null = null;
    if (!open && tick === 0) {
      delayId = setTimeout(ask, BOOT_DEFER_MS);
    } else {
      ask();
    }
    const id = setInterval(onVisibility, open ? PORTS_POLL_OPEN_MS : PORTS_POLL_MS);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      live = false;
      if (delayId !== null) clearTimeout(delayId);
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [open, tick, connectedAt]);
  return list;
}

/** The active chat's browser pane loads the port; with no chat, a draft of the port's project (or the first one) holds it. */
const openPort = (p: ListeningPort, fallbackProjectId: string | undefined): void => {
  const url = portUrl(p.port);
  const active = getActiveChat();
  if (active !== null) return openInBrowser(active.key, active.projectId, url);
  const projectId = p.workspace?.projectId ?? fallbackProjectId;
  if (projectId === undefined) return;
  const panelId = openDraft(projectId);
  if (panelId !== null) openInBrowser(`draft:${panelId}`, projectId, url);
};

const copyAddress = (address: string): void => {
  void navigator.clipboard.writeText(address).then(
    () => pushNoticeToast("Address copied", "done"),
    () => pushNoticeToast("Could not copy the address"),
  );
};

const revealFolder = (p: ListeningPort): void => {
  void call((c) => c.RevealPortFolder({ pid: p.pid, port: p.port })).then((r) => {
    if (!r.ok) pushNoticeToast(`Port ${p.port} is no longer open`);
  });
};

function PortRow({ port, onOpen }: { readonly port: ListeningPort; readonly onOpen: (p: ListeningPort) => void }) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <button
          type="button"
          data-testid="status-ports-row"
          data-port={port.port}
          title={port.cwd ?? undefined}
          onClick={() => onOpen(port)}
          className={cn("grid w-full grid-cols-[4.5rem_1fr] items-baseline gap-x-3 rounded-md px-2 py-1.5 text-left hover:bg-surface-2", FOCUS)}
        >
          <span className="font-mono text-ui-sm font-semibold text-text tabular-nums">{port.port}</span>
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate text-ui-sm text-text">{port.process}</span>
            <span className="truncate text-ui-xs text-text-muted">{port.address}</span>
          </span>
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent data-testid="status-ports-menu">
        <ContextMenuItem onSelect={() => onOpen(port)}>
          <Icon name="web" />
          Open in browser
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => copyAddress(port.address)}>
          <Icon name="copy" />
          Copy address
        </ContextMenuItem>
        <ContextMenuItem
          disabled={port.cwd === null}
          {...(port.cwd === null ? { disabledReason: "Its folder could not be read" } : {})}
          onSelect={() => revealFolder(port)}
        >
          <Icon name="folderOpen" />
          Reveal folder in Finder
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function Group({ group, onOpen }: { readonly group: PortGroup; readonly onOpen: (p: ListeningPort) => void }) {
  // Workspaces open, External closed: what the owner runs comes first.
  const [open, setOpen] = useState(group.key !== EXTERNAL_KEY);
  return (
    <Collapsible open={open} onOpenChange={setOpen} data-testid="status-ports-group" data-group={group.key}>
      <CollapsibleTrigger
        title={group.workspace?.root}
        className={cn("flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-ui-sm text-text hover:bg-surface-2", FOCUS)}
      >
        <Icon name={open ? "chevronDown" : "chevronRight"} size="sm" className="text-text-muted" />
        <span className="min-w-0 flex-1 truncate font-medium">{group.label}</span>
        <span className="inline-flex items-center gap-1.5 text-text-muted">
          <Icon name={group.workspace === null ? "web" : "folderOpen"} size="sm" />
          <span data-testid="status-ports-group-count" className="font-mono text-ui-xs tabular-nums">
            {group.ports.length}
          </span>
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="flex flex-col pb-1">
          {group.ports.map((p) => (
            <PortRow key={`${p.pid}:${p.address}`} port={p} onOpen={onOpen} />
          ))}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function Hint({ text, children }: { readonly text: string; readonly children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="top">{text}</TooltipContent>
    </Tooltip>
  );
}

/** The bar's item and its popover; nothing while the host has not answered (a remote window never asks). */
export function StatusPorts({
  tick,
  connectedAt,
  className,
  countClassName,
  fallbackProjectId,
}: {
  readonly tick: number;
  readonly connectedAt: number;
  /** The bar's item classes (`BUTTON`), so it sits with the other items. */
  readonly className: string;
  readonly countClassName: string;
  readonly fallbackProjectId: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const list = usePorts(open, tick, connectedAt);
  const ports = useMemo(() => (list === null ? [] : distinctPorts(list.ports)), [list]);
  const groups = useMemo(() => (open ? portGroups(ports) : []), [open, ports]);
  if (list === null) return null;
  const counts = portCounts(ports);
  const hint = portsHint(counts);
  const onOpen = (p: ListeningPort): void => {
    setOpen(false);
    openPort(p, fallbackProjectId);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Hint text={hint}>
        <PopoverTrigger asChild>
          <button type="button" data-testid="status-ports" aria-label={hint} className={cn(className, open && "bg-sidebar-hover text-text")}>
            <Icon name="ports" size="sm" />
            <span data-testid="status-ports-count" className={countClassName}>
              {counts.workspace}
            </span>
          </button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={6}
        data-testid="status-ports-popover"
        aria-label={PORTS_TITLE}
        className="flex w-96 flex-col gap-0.5 rounded-xl p-1.5"
      >
        <div className="flex h-8 shrink-0 items-center gap-2 px-2 text-ui-sm text-text">
          <Icon name="ports" size="sm" />
          <span className="flex-1 font-medium">{PORTS_TITLE}</span>
          <span data-testid="status-ports-header-counts" className="text-ui-xs text-text-muted tabular-nums">
            {portsHeaderCounts(counts)}
          </span>
        </div>
        {groups.length === 0 ? (
          <div data-testid="status-ports-empty" className="px-2 pb-2 text-ui-sm text-text-muted">
            {PORTS_EMPTY}
          </div>
        ) : (
          groups.map((g) => <Group key={g.key} group={g} onOpen={onOpen} />)
        )}
      </PopoverContent>
    </Popover>
  );
}
