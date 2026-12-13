import type { ReactNode } from "react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Icon } from "@/components/ui/icon";
import { useProjectGit } from "@/data/project-git";
import { openBoard, openDraft, openScm } from "@/dock/dock-store";
import { hasScm } from "./project-git-words";

/*
 * UI 2 (2026-12-08): the project's right-click (and Shift+F10) menu: its board, a new chat and
 * its Source Control. UI v2 puts it on the sidebar panel's project header; Source Control also
 * opens from the footer's Pull requests.
 */

/** The project header's right-click (and Shift+F10) menu: Board, New chat, Source Control. */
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
