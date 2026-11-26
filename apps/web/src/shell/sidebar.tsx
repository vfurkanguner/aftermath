import { FolderIcon, LayoutDashboardIcon, SquarePenIcon } from "lucide-react";
import type { AppInfoState } from "@/rpc/use-app-info";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

const STATUS_DOT: Record<AppInfoState["status"], string> = {
  connected: "bg-ok",
  connecting: "bg-text-muted",
  disconnected: "bg-danger",
};

function statusText({ status, info }: AppInfoState): string {
  if (status === "connected" && info) return `Connected · v${info.version}`;
  if (status === "connecting") return "Connecting…";
  return "Disconnected";
}

export function Sidebar({ app }: { app: AppInfoState }) {
  const { info } = app;
  return (
    <aside
      data-testid="sidebar"
      className="flex h-full w-[260px] shrink-0 flex-col border-r border-border bg-sidebar"
    >
      <div className="drag-region h-7 shrink-0" />
      <div className="no-drag flex flex-col gap-1 px-2 pt-1">
        <Button
          data-testid="new-chat"
          variant="ghost"
          className="h-9 justify-start gap-2 px-3 text-text"
        >
          <SquarePenIcon className="size-4" />
          New chat
        </Button>
        <Button
          data-testid="open-board"
          variant="ghost"
          className="h-9 justify-start gap-2 px-3 text-text"
        >
          <LayoutDashboardIcon className="size-4" />
          Board
        </Button>
      </div>

      <div className="mt-5 flex min-h-0 flex-1 flex-col px-4">
        <div className="text-xs font-medium tracking-wide text-text-muted">Projects</div>
        <div
          data-testid="projects-empty"
          className="mt-3 flex items-center gap-2 text-sm text-text-muted"
        >
          <FolderIcon className="size-4" />
          No projects yet
        </div>
      </div>

      <div className="no-drag border-t border-border p-3">
        <Tooltip>
          <TooltipTrigger asChild>
            <div
              data-testid="server-status"
              className="flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-xs text-text-muted hover:bg-surface"
            >
              <span className={cn("size-2 rounded-full", STATUS_DOT[app.status])} />
              {statusText(app)}
            </div>
          </TooltipTrigger>
          {info ? (
            <TooltipContent side="top" align="start">
              <span data-testid="server-status-details">
                {`${info.dataDir} · pid: ${info.pid} · started ${info.serverStartedAt}`}
              </span>
            </TooltipContent>
          ) : null}
        </Tooltip>
      </div>
    </aside>
  );
}
