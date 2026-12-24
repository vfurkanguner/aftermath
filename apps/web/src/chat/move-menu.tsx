import { isGeneralProject, MOVE_COPY, type Thread } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboboxOption } from "@/components/ui/combobox";
import { Icon } from "@/components/ui/icon";
import { moveThreadToProject, useWorkspace } from "@/data/store";
import { setThreadPanelsProject } from "@/dock/dock-store";
import { isRemoteWindow, remoteHost, useIsHostOwner } from "@/remote/remote-config";
import { openSettingsTab } from "@/settings/settings-store";
import { MoveThreadDialog } from "./move-dialog";
import { type MoveTarget, useMoveRows } from "./move-targets";
import { fill } from "./moves";
import { useMovingNow } from "./thread-move";

/*
 * The header's Move: the thread to another machine (asked first, `move-dialog.tsx`), or to another
 * project on this one, which is done at once.
 */

const COPY = MOVE_COPY.menu;
const HERE = "\u0000here";
const PROJECT = "\u0000project:";
const NO_PROJECT = "\u0000no-project";

const check = <Icon name="check" size="sm" aria-label="Here now" />;

/** The mounted headers' menus, by thread; a request made before its header is there waits for it. */
const openers = new Map<string, () => void>();
let waiting: string | null = null;

/** Opens the Move menu in `threadId`'s header. Open the thread first (the sidebar row's "Move…"): its header may still be on its way. */
export const openMoveMenu = (threadId: string): void => {
  const open = openers.get(threadId);
  if (open === undefined) waiting = threadId;
  else open();
};

export function MoveMenu({ thread, running }: { readonly thread: Thread; readonly running: boolean }) {
  const remote = isRemoteWindow();
  const owner = useIsHostOwner();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<MoveTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const rows = useMoveRows(open);
  useEffect(() => {
    const show = () => setOpen(true);
    openers.set(thread.id, show);
    if (waiting === thread.id) show();
    waiting = null;
    return () => {
      if (openers.get(thread.id) === show) openers.delete(thread.id);
    };
  }, [thread.id]);
  const moving = useMovingNow(thread.id);
  const workspace = useWorkspace();
  // Moving a thread is its owner's, on both sides.
  if (thread.parentThreadId !== null || thread.move !== undefined || moving || !owner) return null;

  const projects = (workspace?.projects ?? []).map((p) => p.project);
  const current = projects.find((p) => p.id === thread.projectId);
  const general = isGeneralProject(current);
  // A worktree and a schedule belong to their project: such a thread stays in it.
  const fixed = thread.worktree !== undefined || thread.scheduledTask !== undefined || thread.card !== undefined;
  const options: ComboboxOption[] = [
    { value: HERE, label: remote ? (remoteHost()?.hostName ?? "") : MOVE_COPY.picker.thisMac, icon: remote ? "monitor" : "computer", group: COPY.machine, meta: check, testId: "move-menu-current" },
    ...(rows ?? []).map((r) => ({
      value: r.value,
      label: r.label,
      icon: r.icon,
      meta: r.state,
      group: COPY.machine,
      disabled: r.target === null && r.setup !== true,
      testId: r.testId,
      ...(r.data === undefined ? {} : { data: r.data }),
    })),
    ...(fixed
      ? []
      : [
          ...projects
            .filter((p) => !isGeneralProject(p))
            .map((p) => ({
              value: `${PROJECT}${p.id}`,
              label: p.name,
              keywords: [p.path],
              icon: "folder" as const,
              group: COPY.project,
              testId: "move-menu-project",
              data: { "data-project-id": p.id },
              ...(p.id === thread.projectId ? { meta: check } : {}),
            })),
          { value: NO_PROJECT, label: COPY.noProject, icon: "chat" as const, group: COPY.project, testId: "move-menu-no-project", ...(general ? { meta: check } : {}) },
        ]),
  ];

  const toProject = async (projectId: string | null, name: string) => {
    if (projectId === thread.projectId || (projectId === null && general)) return;
    setBusy(true);
    const r = await moveThreadToProject(thread.id, projectId);
    setBusy(false);
    if (!r.ok) return pushNoticeToast(r.message);
    setThreadPanelsProject(thread.id, r.thread.projectId);
    pushNoticeToast(projectId === null ? COPY.movedToNoProject : fill(COPY.movedToProject, { name }), "done");
  };
  const pick = (value: string) => {
    if (value === NO_PROJECT) return void toProject(null, "");
    if (value.startsWith(PROJECT)) {
      const id = value.slice(PROJECT.length);
      return void toProject(id, projects.find((p) => p.id === id)?.name ?? "");
    }
    const row = rows?.find((r) => r.value === value);
    if (row?.setup === true) openSettingsTab("machines");
    else if (row?.target != null) setTarget(row.target);
  };

  return (
    <>
      <Combobox
        aria-label={COPY.title}
        searchPlaceholder={COPY.search}
        options={options}
        value={HERE}
        onValueChange={pick}
        open={open}
        onOpenChange={setOpen}
        loading={rows === null}
        disabled={running || busy}
        align="end"
        contentTestId="move-menu"
        contentClassName="w-80"
        trigger={
          <Button type="button" variant="quiet" size="row" data-testid="thread-move-button" aria-label={COPY.title} title={running ? MOVE_COPY.picker.busy : COPY.title}>
            <Icon name="move" size="sm" aria-hidden="true" />
            <span className="@max-md/panel:hidden">{COPY.button}</span>
          </Button>
        }
      />
      <MoveThreadDialog threadId={thread.id} target={target} onClose={() => setTarget(null)} />
    </>
  );
}
