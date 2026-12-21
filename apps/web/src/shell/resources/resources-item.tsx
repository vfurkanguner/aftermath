import type { ResourceSnapshot } from "@aftermath/contracts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/segmented-control";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { MemorySummary } from "./memory-summary";
import { PtysList } from "./ptys-list";
import { ResourcesFooter } from "./resources-footer";
import { footprint, formatBytes, resourcesHint, terminalGroups } from "./resources-model";
import { ResourcesTable } from "./resources-table";

/*
 * The status bar's Resources item (2026-12-15): a memory icon and Aftermath's whole footprint (the app, its
 * agents, terminals and tests). The server samples only when asked: once a minute for the bar (and
 * on connect and refresh), every 2 s while the popover is open. Hidden where `ps` cannot run.
 */

const BAR_SAMPLE_MS = 60_000;
const OPEN_SAMPLE_MS = 2_000;
/** Delay the first background poll on boot so `ps` does not contend with initial chat hydration. */
const BOOT_DEFER_MS = 1_500;

const pageVisible = (): boolean => typeof document === "undefined" || document.visibilityState !== "hidden";

function useResourceSnapshot(open: boolean, tick: number, connectedAt: number) {
  const [snapshot, setSnapshot] = useState<ResourceSnapshot | null>(null);
  const [nudge, setNudge] = useState(0);
  useEffect(() => {
    let live = true;
    const ask = (): void => {
      if (!pageVisible()) return;
      void call((c) => c.SampleResources({})).then((r) => {
        if (live && r.ok) setSnapshot(r.value);
      });
    };
    const onVisibility = (): void => {
      if (pageVisible()) ask();
    };
    let delayId: ReturnType<typeof setTimeout> | null = null;
    if (!open && tick === 0 && nudge === 0) {
      delayId = setTimeout(ask, BOOT_DEFER_MS);
    } else {
      ask();
    }
    const id = setInterval(ask, open ? OPEN_SAMPLE_MS : BAR_SAMPLE_MS);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      live = false;
      if (delayId !== null) clearTimeout(delayId);
      clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [open, tick, connectedAt, nudge]);
  const refresh = useCallback(() => setNudge((n) => n + 1), []);
  return { snapshot, refresh };
}

export function ResourcesItem({ className, tick, connectedAt }: { readonly className: string; readonly tick: number; readonly connectedAt: number }) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState("resources");
  const { snapshot, refresh } = useResourceSnapshot(open, tick, connectedAt);
  const terminals = useMemo(() => (open && snapshot !== null && snapshot.sampled ? terminalGroups(snapshot) : []), [open, snapshot]);
  if (snapshot === null || !snapshot.sampled) return null;
  const hint = resourcesHint(snapshot);
  const copyDiagnostics = (): void => {
    void navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2)).catch(() => undefined);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button type="button" data-testid="status-resources" aria-label={hint} className={className}>
              <Icon name="memory" size="sm" />
              <span data-testid="status-resources-total" className="font-mono text-ui-xs tabular-nums">
                {formatBytes(footprint(snapshot.totals))}
              </span>
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top">{hint}</TooltipContent>
      </Tooltip>
      <PopoverContent
        data-testid="resources-popover"
        side="top"
        align="end"
        sideOffset={8}
        className="flex h-160 w-105 flex-col overflow-hidden p-0"
      >
        <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col gap-0">
          <div className="flex items-center gap-2 px-4 py-2">
            <TabsList aria-label="Resources views">
              <TabsTrigger value="resources" data-testid="resources-tab-resources">
                <Icon name="activity" size="sm" />
                Resources
              </TabsTrigger>
              <TabsTrigger value="ptys" data-testid="resources-tab-ptys">
                <Icon name="terminal" size="sm" />
                PTYs <span className="font-mono tabular-nums">{terminals.length}</span>
              </TabsTrigger>
            </TabsList>
            <span className="flex-1" />
            <Button variant="ghost" size="icon-xs" aria-label="Refresh" data-testid="resources-refresh" onClick={refresh}>
              <Icon name="refresh" size="sm" />
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-xs" aria-label="More" data-testid="resources-more">
                  <Icon name="more" size="sm" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem data-testid="resources-copy-diagnostics" onSelect={copyDiagnostics}>
                  <Icon name="copy" size="sm" />
                  Copy diagnostics
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <TabsContent value="resources" className={cn("flex min-h-0 flex-1 flex-col border-t border-border")}>
            <MemorySummary snapshot={snapshot} />
            <ResourcesTable groups={snapshot.groups} onChanged={refresh} />
          </TabsContent>
          <TabsContent value="ptys" className="flex min-h-0 flex-1 flex-col overflow-y-auto border-t border-border">
            <PtysList terminals={terminals} now={snapshot.sampledAt} onChanged={refresh} />
          </TabsContent>
        </Tabs>
        <ResourcesFooter onNavigate={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}
