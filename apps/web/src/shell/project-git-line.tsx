import type { ReactNode } from "react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Icon } from "@/components/ui/icon";
import { StatusDot } from "@/components/ui/status";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useProjectGit } from "@/data/project-git";
import { openBoard, openDraft, openScm } from "@/dock/dock-store";
import { hasScm, sidebarGitView } from "./project-git-words";

/*
 * UI 2 (2026-12-08): Source Control's entry point in the sidebar. Under each project row, a
 * compact git line (branch, ↑ahead ↓behind, a dirty dot) that opens the project's Source Control
 * panel; the row's context menu offers it too, beside the board and a new chat.
 */

/**
 * The git line under a project row; nothing for a folder that is not a git checkout. `open`: the
 * project is unfolded, so its status is read at the fast pace (a folded one every 5 min).
 */
export function ProjectGitLine({
  projectId,
  projectName,
  open,
}: {
  readonly projectId: string;
  readonly projectName: string;
  readonly open: boolean;
}) {
  const view = sidebarGitView(useProjectGit(projectId, open));
  if (view === null) return null;
  return (
    <div className="flex min-w-0 pl-6">
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            data-testid="project-git"
            data-project-id={projectId}
            data-dirty={view.dirty > 0 ? "true" : "false"}
            aria-label={`Source Control for ${projectName}: ${view.label}`}
            onClick={() => openScm(projectId)}
            className="flex h-6 max-w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 text-ui-sm text-text-muted outline-none transition-colors duration-(--motion-fast) ease-(--motion-easing) hover:bg-surface hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <Icon name="branch" size="sm" />
            <span data-testid="project-git-branch" className="min-w-0 truncate font-mono">
              {view.branch}
            </span>
            {view.ahead > 0 ? (
              <span data-testid="project-git-ahead" className="flex shrink-0 items-center tabular-nums">
                <Icon name="arrowUp" size="sm" />
                {view.ahead}
              </span>
            ) : null}
            {view.behind > 0 ? (
              <span data-testid="project-git-behind" className="flex shrink-0 items-center tabular-nums">
                <Icon name="arrowDown" size="sm" />
                {view.behind}
              </span>
            ) : null}
            {view.dirty > 0 ? <StatusDot data-testid="project-git-dirty" tone="warning" /> : null}
          </button>
        </TooltipTrigger>
        <TooltipContent side="right">{view.label}</TooltipContent>
      </Tooltip>
    </div>
  );
}

/** The project row's right-click (and Shift+F10) menu: Board, New chat, Source Control. */
export function ProjectContextMenu({ projectId, children }: { readonly projectId: string; readonly children: ReactNode }) {
  const scm = hasScm(useProjectGit(projectId));
  return (
    <ContextMenu modal={false}>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent data-testid="project-menu" data-project-id={projectId}>
        <ContextMenuItem data-testid="project-menu-board" onSelect={() => openBoard(projectId)}>
          <Icon name="board" />
          Board
        </ContextMenuItem>
        <ContextMenuItem data-testid="project-menu-new-chat" onSelect={() => openDraft(projectId, { focusComposer: true })}>
          <Icon name="add" />
          New chat
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem data-testid="project-menu-scm" disabled={!scm} onSelect={() => openScm(projectId)}>
          <Icon name="sourceControl" />
          Source Control
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
