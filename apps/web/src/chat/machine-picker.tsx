import { MOVE_COPY } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboboxAction, type ComboboxOption } from "@/components/ui/combobox";
import { Icon, type IconName } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { openCloudWindow } from "@/machines/cloud-setup";
import { isRemoteWindow, remoteHost, useRemoteLink } from "@/remote/remote-config";
import { openSettingsTab } from "@/settings/settings-store";
import { UNDER_CLASS, UNDER_NAME_CLASS, UNDER_PROBLEM_CLASS } from "./composer-controls";
import { MoveThreadDialog } from "./move-dialog";
import { type MoveTarget, useMoveRows } from "./move-targets";
import { fill } from "./moves";
import { useMovingNow } from "./thread-move";

/*
 * The composer's machine picker (UI v2, `ChatMoveToCloud`): "This Mac ▾" says where the chat runs;
 * the menu lists the owner's machines first, then Aftermath Cloud. Picking another machine asks,
 * then moves the chat there (`move-dialog.tsx`). No device specs: a name and whether it can take the
 * chat. The move's progress shows where the composer was (`MoveBanner`).
 */

const COPY = MOVE_COPY.picker;
/** The current machine's row value (another machine's row is its id). */
const HERE = "\u0000here";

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
  const link = useRemoteLink();
  const offline = link?.state === "reconnecting";
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<MoveTarget | null>(null);
  const rows = useMoveRows(open);
  const moving = useMovingNow(threadId);

  const { name: here, icon: hereIcon } = machineHere();
  const options: ComboboxOption[] = [
    { value: HERE, label: here, description: COPY.here, icon: hereIcon, group: COPY.yours, testId: "machine-picker-current", data: { "data-current": "true" } },
    // Cloud hosts after a hairline (ungrouped rows after the first group).
    ...(rows ?? []).map((r) => ({
      value: r.value,
      label: r.label,
      description: r.line,
      icon: r.icon,
      disabled: r.target === null && r.setup !== true,
      testId: r.testId,
      ...(r.cloud ? {} : { group: COPY.yours }),
      ...(r.data === undefined ? {} : { data: r.data }),
    })),
  ];
  const pick = (value: string) => {
    const row = rows?.find((r) => r.value === value);
    if (row?.setup === true) openCloudWindow();
    else if (row?.target != null) setTarget(row.target);
  };
  // The footer: a host not in ~/.ssh/config yet is added there (Settings › Machines › SSH hosts).
  const footerActions: ComboboxAction[] = remote ? [] : [{ id: "add-ssh", label: COPY.addSsh, icon: "add", testId: "machine-picker-add-ssh", onSelect: () => openSettingsTab("machines") }];

  return (
    <>
      <Combobox
        aria-label={COPY.menu}
        searchPlaceholder="Search machines…"
        footer={COPY.note}
        options={options}
        actions={footerActions}
        value={HERE}
        onValueChange={pick}
        open={open}
        onOpenChange={setOpen}
        // The list is on its way: a spinner, and no stand-in rows (an empty list would offer Cloud's setup).
        loading={rows === null}
        disabled={running || moving}
        side="top"
        contentTestId="machine-picker-menu"
        contentClassName="w-72"
        trigger={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="machine-picker"
            aria-label={fill(COPY.label, { name: here })}
            title={running ? COPY.busy : fill(COPY.label, { name: here })}
            data-problem={offline ? "offline" : undefined}
            className={cn(UNDER_CLASS, "min-w-0 shrink overflow-hidden", offline && UNDER_PROBLEM_CLASS)}
          >
            <Icon name={offline ? "warning" : hereIcon} size="sm" aria-hidden="true" />
            <span className={cn("min-w-0 truncate", !offline && UNDER_NAME_CLASS)}>{offline ? `${here} is offline` : here}</span>
            <Icon name="chevronDown" size="sm" aria-hidden="true" />
          </Button>
        }
      />
      <MoveThreadDialog threadId={threadId} target={target} onClose={() => setTarget(null)} />
    </>
  );
}
