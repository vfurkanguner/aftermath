import { isGeneralProject, MAC_BUSY_COPY, MOVE_COPY } from "@aftermath/contracts";
import { useEffect, useRef, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboboxAction, type ComboboxOption } from "@/components/ui/combobox";
import { Icon, type IconName } from "@/components/ui/icon";
import { moveThreadToProject, useThreadMeta, useWorkspace } from "@/data/store";
import { REVEAL_COMPOSER_EVENT, setThreadPanelsProject } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { openCloudWindow } from "@/machines/cloud-setup";
import { isRemoteWindow, remoteHost, useIsHostOwner, useRemoteLink } from "@/remote/remote-config";
import { openSettingsTab } from "@/settings/settings-store";
import { UNDER_CLASS, UNDER_NAME_CLASS, UNDER_PROBLEM_CLASS } from "./composer-controls";
import { useMacBusy } from "./mac-busy";
import { MacBusyOffer } from "./mac-busy-offer";
import { MoveThreadDialog } from "./move-dialog";
import { type MoveTarget, useMoveRows } from "./move-targets";
import { fill } from "./moves";
import { useMovingNow } from "./thread-move";

/*
 * Where a thread is, under its composer (Composer-wide.dc.html): "This Mac · aftermath ▾" says its
 * machine and its project, and the menu moves it. Another machine asks first (`move-dialog.tsx`),
 * another project on this one is done at once. While agents slow this Mac down it says so instead,
 * and its menu starts with what can be done (`mac-busy-offer.tsx`).
 */

const COPY = MOVE_COPY.picker;
const MENU = MOVE_COPY.menu;
/** The current machine's row value (another machine's row is its id). */
const HERE = "\u0000here";
const PROJECT = "\u0000project:";
const NO_PROJECT = "\u0000no-project";
/** An unfolding composer is in its place by then (`composer-fold.ts`). */
const UNFOLD_MS = 450;

/** The mounted pickers' menus, by thread; a request made before its composer is there waits for it. */
const openers = new Map<string, () => void>();
let waiting: string | null = null;

/** Opens the Move menu under `threadId`'s composer, unfolding it. Open the thread first (the sidebar row's "Move…"): its composer may still be on its way. */
export const openMoveMenu = (threadId: string): void => {
  const open = openers.get(threadId);
  if (open === undefined) waiting = threadId;
  else open();
};

const machineHere = (): { readonly name: string; readonly icon: IconName } => (isRemoteWindow() ? { name: remoteHost()?.hostName ?? "", icon: "monitor" } : { name: COPY.thisMac, icon: "computer" });

/** A new thread starts on the machine this window shows: said, not picked. */
export function MachineHere() {
  const { name, icon } = machineHere();
  return (
    <span data-testid="machine-here" title={fill(COPY.label, { name })} className="flex h-7 min-w-0 shrink items-center gap-1.5 px-1.5 text-ui-sm text-text-muted">
      <Icon name={icon} size="sm" aria-hidden="true" />
      <span className={cn("min-w-0 truncate", UNDER_NAME_CLASS)}>{name}</span>
    </span>
  );
}

/**
 * The picker in the row under the composer, on a root chat. It shrinks: in a tight row it gives up
 * width first, so the permission toggle never gets clipped.
 */
export function MachinePicker({
  threadId,
  running,
}: {
  threadId: string;
  running: boolean;
}) {
  const remote = isRemoteWindow();
  const owner = useIsHostOwner();
  const link = useRemoteLink();
  const offline = link?.state === "reconnecting";
  const thread = useThreadMeta(threadId);
  const workspace = useWorkspace();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<MoveTarget | null>(null);
  const [saving, setSaving] = useState(false);
  const rows = useMoveRows(open);
  const moving = useMovingNow(threadId);
  const busyNow = useMacBusy();
  // An open menu keeps its shape: what it opened with stays until it closes.
  const opened = useRef(busyNow);
  if (!open) opened.current = busyNow;
  const busy = open ? opened.current : busyNow;
  const trigger = useRef<HTMLButtonElement>(null);
  const locked = running || moving || saving;

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const show = () => {
      const folded = trigger.current?.closest('[data-composer-hidden="true"]') != null;
      if (folded) trigger.current?.dispatchEvent(new CustomEvent(REVEAL_COMPOSER_EVENT, { bubbles: true }));
      timer = setTimeout(
        () => {
          if (waiting === threadId) waiting = null;
          setOpen(true);
        },
        folded ? UNFOLD_MS : 0,
      );
    };
    openers.set(threadId, show);
    if (waiting === threadId) show();
    else waiting = null;
    return () => {
      if (timer !== null) clearTimeout(timer);
      if (openers.get(threadId) === show) openers.delete(threadId);
    };
  }, [threadId]);

  const { name: here, icon: hereIcon } = machineHere();
  const projects = (workspace?.projects ?? []).map((p) => p.project);
  const current = projects.find((p) => p.id === thread?.projectId);
  const general = isGeneralProject(current);
  const place = current === undefined || general ? null : current.name;
  // Another project is the owner's to choose. A worktree, a schedule and a card belong to their project: such a thread stays in it.
  const fixed = !owner || thread === undefined || thread.worktree !== undefined || thread.scheduledTask !== undefined || thread.card !== undefined;
  const options: ComboboxOption[] = [
    { value: HERE, label: here, icon: hereIcon, group: MENU.machine, testId: "machine-picker-current", data: { "data-current": "true" } },
    ...(rows ?? []).map((r) => ({
      value: r.value,
      label: r.label,
      icon: r.icon,
      group: MENU.machine,
      disabled: locked || (r.target === null && r.setup !== true),
      testId: r.testId,
      // Being able to take the thread is what a row says by being there.
      ...(r.state === COPY.available ? {} : { meta: r.state }),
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
              group: MENU.project,
              disabled: locked,
              testId: "move-menu-project",
              data: { "data-project-id": p.id },
              current: p.id === thread.projectId,
            })),
          { value: NO_PROJECT, label: MENU.noProject, icon: "chat" as const, group: MENU.project, disabled: locked, testId: "move-menu-no-project", current: general },
        ]),
  ];

  const toProject = async (projectId: string | null, name: string) => {
    if (projectId === thread?.projectId || (projectId === null && general)) return;
    setSaving(true);
    const r = await moveThreadToProject(threadId, projectId);
    setSaving(false);
    if (!r.ok) return pushNoticeToast(r.message);
    setThreadPanelsProject(threadId, r.thread.projectId);
    pushNoticeToast(projectId === null ? MENU.movedToNoProject : fill(MENU.movedToProject, { name }), "done");
  };
  const pick = (value: string) => {
    if (value === NO_PROJECT) return void toProject(null, "");
    if (value.startsWith(PROJECT)) {
      const id = value.slice(PROJECT.length);
      return void toProject(id, projects.find((p) => p.id === id)?.name ?? "");
    }
    const row = rows?.find((r) => r.value === value);
    if (row?.setup === true) openCloudWindow();
    else if (row?.target != null) setTarget(row.target);
  };
  // The footer: a host not in ~/.ssh/config yet is added there (Settings › Machines › SSH hosts).
  const footerActions: ComboboxAction[] = remote ? [] : [{ id: "add-ssh", label: COPY.addSsh, icon: "add", testId: "machine-picker-add-ssh", onSelect: () => openSettingsTab("machines") }];
  const slow = busy !== null && !offline;
  const problem = offline ? `${here} is offline` : slow ? MAC_BUSY_COPY.label : null;
  const label = place === null ? fill(COPY.label, { name: here }) : fill(COPY.labelIn, { name: here, project: place });

  return (
    <>
      <Combobox
        aria-label={MENU.title}
        searchPlaceholder={MENU.search}
        header={slow ? <MacBusyOffer busy={busy} rows={rows} onDone={() => setOpen(false)} /> : undefined}
        searchable={!slow}
        options={options}
        actions={footerActions}
        value={HERE}
        onValueChange={pick}
        open={open}
        onOpenChange={setOpen}
        // The list is on its way: a spinner, and no stand-in rows (an empty list would offer Cloud's setup).
        loading={rows === null}
        // A running thread stays where it is, but what slows this Mac can still be looked at.
        disabled={locked && !slow}
        side="top"
        contentTestId="machine-picker-menu"
        contentClassName="w-80"
        trigger={
          <Button
            ref={trigger}
            type="button"
            variant="ghost"
            size="sm"
            data-testid="machine-picker"
            aria-label={problem === null ? label : `${problem}. ${label}`}
            title={running && !slow ? COPY.busy : label}
            data-problem={offline ? "offline" : slow ? "busy" : undefined}
            className={cn(UNDER_CLASS, "min-w-0 shrink overflow-hidden data-[state=open]:bg-s3-fill", problem !== null && UNDER_PROBLEM_CLASS)}
          >
            <Icon name={offline ? "warning" : hereIcon} size="sm" aria-hidden="true" />
            <span className={cn("min-w-0 truncate", !offline && UNDER_NAME_CLASS)}>
              {problem ?? here}
              {problem === null && place !== null ? ` · ${place}` : null}
            </span>
            {locked && !slow ? null : <Icon name="chevronDown" size="sm" aria-hidden="true" />}
          </Button>
        }
      />
      <MoveThreadDialog threadId={threadId} target={target} onClose={() => setTarget(null)} />
    </>
  );
}
