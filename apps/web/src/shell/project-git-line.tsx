import { BOARD_COLUMNS, canLeaveProject, type Project } from "@aftermath/contracts";
import { type ReactNode, useMemo, useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { requestBoardDialog } from "@/board/board-dialog-request";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { useBoard, useBoardSelect } from "@/data/board";
import { removeProject } from "@/data/board-admin";
import { call } from "@/data/connection";
import { useProjectGit } from "@/data/project-git";
import { reportSidebarError, useWorkspace } from "@/data/store";
import { closeProjectPanels, closeThreadPanels, openBoard, openDraft, openScm } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { isRemoteWindow, useIsHostOwner } from "@/remote/remote-config";
import { hasScm } from "./project-git-words";
import { useScheduledLists } from "./global-lists";
import { removedTasksLine, removeProjectLines } from "./project-remove-words";

/*
 * A project's right-click (and Shift+F10) menu on its heading in the sidebar (Project-menu.dc.html):
 * a new thread, its board, Git and folder, its settings, and taking it out of Aftermath.
 */

export function ProjectContextMenu({ project, children }: { readonly project: Project; readonly children: ReactNode }) {
  const projectId = project.id;
  const scm = hasScm(useProjectGit(projectId));
  const owner = useIsHostOwner();
  const [removing, setRemoving] = useState(false);
  const showInFinder = async (): Promise<void> => {
    const r = await call((c) => c.EditorReveal({ projectId, target: { kind: "project" }, path: "" }));
    if (!r.ok) reportSidebarError("Could not show the project's folder.");
  };
  return (
    <>
      <ContextMenu modal={false}>
        <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
        <ContextMenuContent data-testid="project-menu" data-project-id={projectId}>
          <ContextMenuItem data-testid="project-menu-new-chat" onSelect={() => openDraft(projectId, { focusComposer: true })}>
            <Icon name="add" />
            New thread
          </ContextMenuItem>
          <ContextMenuItem data-testid="project-menu-board" onSelect={() => openBoard(projectId)}>
            <Icon name="board" />
            Open board
          </ContextMenuItem>
          <ContextMenuItem data-testid="project-menu-scm" disabled={!scm} onSelect={() => openScm(projectId)}>
            <Icon name="sourceControl" />
            Open Git
          </ContextMenuItem>
          {/* The folder is on the host Mac: only its own window can show it. */}
          {owner && !isRemoteWindow() ? (
            <ContextMenuItem data-testid="project-menu-finder" onSelect={() => void showInFinder()}>
              <Icon name="folderOpen" />
              Show in Finder
            </ContextMenuItem>
          ) : null}
          {owner ? (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem
                data-testid="project-menu-settings"
                onSelect={() => {
                  openBoard(projectId);
                  requestBoardDialog(projectId, "settings");
                }}
              >
                <Icon name="settings" />
                Project settings
              </ContextMenuItem>
              <ContextMenuItem data-testid="project-menu-remove" variant="destructive" onSelect={() => setRemoving(true)}>
                <Icon name="close" />
                Remove from Aftermath…
              </ContextMenuItem>
            </>
          ) : null}
        </ContextMenuContent>
      </ContextMenu>
      {removing ? <RemoveProjectDialog project={project} onClose={() => setRemoving(false)} /> : null}
    </>
  );
}

/** What stays and what goes, then the choice to keep the threads (Project-remove.dc.html). */
function RemoveProjectDialog({ project, onClose }: { readonly project: Project; readonly onClose: () => void }) {
  const [keep, setKeep] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const workspace = useWorkspace();
  const threads = useMemo(() => workspace?.projects.find((p) => p.project.id === project.id)?.threads ?? [], [workspace, project.id]);
  const parents = new Set(threads.map((t) => t.parentThreadId));
  const shown = threads.filter((t) => !t.hidden || t.archivedAt !== undefined);
  // The board's own count, live while the dialog is open.
  const meta = useBoard(project.id, true);
  const listed = useBoardSelect(project.id, (lists) => BOARD_COLUMNS.reduce((n, column) => n + lists[column].length, 0));
  const cards = meta.state === "ready" ? listed + meta.followUps.length : null;
  const lines = removeProjectLines({ cards, threads: shown.length, movable: threads.filter((t) => canLeaveProject(t, parents.has(t.id))).length, keep });

  const projectIds = useMemo(() => [project.id], [project.id]);
  const tasks = removedTasksLine(useScheduledLists(projectIds, true).get(project.id)?.items?.length ?? 0);

  const remove = async (): Promise<void> => {
    setBusy(true);
    const ids = threads.map((t) => t.id);
    const r = await removeProject(project.id, keep);
    if (!r.ok) {
      setBusy(false);
      setError(r.error);
      return;
    }
    closeProjectPanels(project.id);
    for (const id of ids) closeThreadPanels(id);
    onClose();
  };

  return (
    <ConfirmDialog
      open
      title={`Remove ${project.name} from Aftermath?`}
      confirmLabel="Remove project"
      danger
      busy={busy}
      testId="project-remove"
      onConfirm={() => void remove()}
      onCancel={() => (busy ? undefined : onClose())}
    >
      <ul className="flex flex-col gap-2.25 text-ui-row text-text">
        <Line icon="check">The folder and its code stay on this Mac</Line>
        {lines.kept === null ? null : <Line icon="check">{lines.kept}</Line>}
        {lines.deleted === null ? null : (
          <Line icon="close" testId="project-remove-deleted">
            {lines.deleted}
          </Line>
        )}
        {tasks === null ? null : <Line icon="close">{tasks}</Line>}
      </ul>
      {lines.canKeep ? (
        <label className="flex items-center gap-2.5 text-ui-base text-text">
          <Checkbox data-testid="project-remove-keep" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
          Keep the threads
        </label>
      ) : null}
      {error === null ? null : (
        <p role="alert" data-testid="project-remove-error" className="text-ui-sm text-status-danger">
          {error}
        </p>
      )}
    </ConfirmDialog>
  );
}

/** One line of what stays (a green tick) or goes (a red cross). */
function Line({ icon, testId, children }: { readonly icon: "check" | "close"; readonly testId?: string; readonly children: ReactNode }) {
  return (
    <li data-testid={testId} className="flex items-start gap-2.5">
      <Icon name={icon} size="sm" className={cn("mt-0.5 shrink-0", icon === "check" ? "text-status-success" : "text-status-danger")} />
      {children}
    </li>
  );
}
