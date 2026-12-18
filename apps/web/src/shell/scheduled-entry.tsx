import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { openScheduled } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { scheduledCount } from "./global-list-words";
import { useScheduledLists } from "./global-lists";

/*
 * Scheduled, with how many tasks have a next run (every project's). It left the rail in UI v3
 * (RailSlack.dc.html) and moves to the sidebar (P1c): the sidebar mounts this entry, which keeps
 * the `open-scheduled` and `scheduled-count` test ids. The host owner's only (its RPC is
 * owner-only): mount it under `useIsHostOwner()`.
 */
export function ScheduledEntry({ projectIds, className }: { readonly projectIds: ReadonlyArray<string>; readonly className?: string }) {
  const scheduled = scheduledCount(useScheduledLists(projectIds, true));
  const label = scheduled > 0 ? `Scheduled, ${scheduled}` : "Scheduled";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          data-testid="open-scheduled"
          variant="ghost"
          aria-label={label}
          onClick={openScheduled}
          className={cn("relative flex size-9 shrink-0 items-center justify-center rounded-lg p-0 text-text-muted hover:text-text", className)}
        >
          <Icon name="scheduled" size="lg" />
          {scheduled > 0 ? (
            <span
              data-testid="scheduled-count"
              aria-label={`${scheduled} with a next run`}
              className="absolute top-1 right-1 flex h-3.75 min-w-3.75 items-center justify-center rounded-full bg-surface-2 px-1 text-ui-xs font-semibold text-text tabular-nums"
            >
              {scheduled}
            </span>
          ) : null}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="right">{scheduled > 0 ? `Scheduled · ${scheduled} with a next run` : "Scheduled"}</TooltipContent>
    </Tooltip>
  );
}
