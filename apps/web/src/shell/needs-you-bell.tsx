import { isGeneralProject, type Project, type Thread } from "@aftermath/contracts";
import { useState } from "react";
import { useWorkspaceSelector } from "@/data/store";
import { openThread } from "@/dock/dock-store";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { StatusGlyph } from "@/components/run-lamp";
import { cn } from "@/lib/utils";
import { needsYouChats, shortAgo } from "./sidebar-details";
import { SidebarIconButton } from "./sidebar-panel";

/*
 * The needs-you bell in the sidebar's header (SidebarSlack.dc.html): a count while chats wait, in
 * every workspace; its popover lists them, a row opens its chat. While the sidebar is hidden the
 * top bar shows the same bell beside the sidebar toggle, only when a chat waits.
 */

type WaitingChat = Thread & { readonly projectName: string };

const selectWaitingChats = (
  workspace: { readonly projects: ReadonlyArray<{ readonly project: Project; readonly threads: ReadonlyArray<Thread> }> } | null,
): ReadonlyArray<WaitingChat> =>
  (workspace?.projects ?? []).flatMap(({ project, threads }) =>
    needsYouChats([{ threads }]).map((t) => ({
      ...t,
      projectName: isGeneralProject(project) ? "Daily thread" : project.name,
    })),
  );

export function NeedsYouBell({ place = "sidebar" }: { readonly place?: "sidebar" | "top-bar" }) {
  const topBar = place === "top-bar";
  const waiting = useWorkspaceSelector(selectWaitingChats);
  const [open, setOpen] = useState(false);
  const n = waiting.length;
  const now = Date.now();
  if (topBar && n === 0 && !open) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <SidebarIconButton
              testId={`${place}-needs-you`}
              data-count={n}
              label={n === 0 ? "Needs you: nothing waiting" : `Needs you, ${n}`}
              icon="notifications"
              className={cn(topBar && "size-7 rounded-md", open && "bg-s3-fill-2 text-text")}
            >
              {n === 0 ? null : (
                <span
                  data-testid={`${place}-needs-you-count`}
                  aria-hidden="true"
                  className={cn(
                    "absolute top-0 -right-px flex h-3.75 min-w-3.75 items-center justify-center rounded-full bg-text px-1 text-ui-xs font-semibold text-bg tabular-nums ring-2",
                    topBar ? "ring-shell-chrome" : "ring-sidebar",
                  )}
                >
                  {n}
                </span>
              )}
            </SidebarIconButton>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">Needs you</TooltipContent>
      </Tooltip>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={6}
        data-testid="sidebar-needs-you-popover"
        aria-label="Needs you"
        className="flex w-80 flex-col gap-0.5 rounded-xl p-1.5"
      >
        <div className="flex h-7.5 items-center px-2 text-ui-sm font-semibold text-s3-muted">Needs you</div>
        {n === 0 ? (
          <div data-testid="sidebar-needs-you-empty" className="px-2 pb-2 text-ui-sm text-text-muted">
            Nothing is waiting for you.
          </div>
        ) : (
          <div className="flex max-h-96 flex-col gap-0.5 overflow-y-auto">
            {waiting.map((t) => (
              <button
                key={t.id}
                type="button"
                data-testid="sidebar-needs-you-row"
                data-thread-id={t.id}
                onClick={() => {
                  setOpen(false);
                  openThread(t.id, t.projectId);
                }}
                className="flex w-full items-start gap-2.5 rounded-md px-2 py-2.25 text-left outline-none hover:bg-s3-fill focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset"
              >
                <StatusGlyph state="needs-you" aria-hidden="true" className="mt-0.75" />
                <span className="flex min-w-0 flex-1 flex-col gap-0.75">
                  <span className="truncate text-ui-base font-medium text-text">{t.title}</span>
                  <span className="truncate text-ui-sm text-text-muted">{`${t.projectName} · Waiting for approval`}</span>
                </span>
                <span className="shrink-0 text-ui-xs text-text-muted tabular-nums">{shortAgo(t.updatedAt, now)}</span>
              </button>
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
