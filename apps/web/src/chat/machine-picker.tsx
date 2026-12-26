import { MOVE_COPY } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboboxAction, type ComboboxOption } from "@/components/ui/combobox";
import { Icon, type IconName } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { openCloudWindow } from "@/machines/cloud-setup";
import { isRemoteWindow, remoteHost } from "@/remote/remote-config";
import { openSettingsTab } from "@/settings/settings-store";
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

/**
 * The picker in the composer's footer, on a root chat. `triggerClassName`: the composer's control
 * look, so it sits with the account and model pickers. `labelClassName`: hides the name and the
 * chevron in a narrow panel, leaving an icon-only trigger (its name stays in aria-label and title).
 * It is the one control in the row that shrinks: in a tight row it gives up width first, so the
 * permission toggle and send never get clipped.
 */
export function MachinePicker({
  threadId,
  running,
  triggerClassName,
  labelClassName,
}: {
  threadId: string;
  running: boolean;
  triggerClassName?: string;
  labelClassName?: string;
}) {
  const remote = isRemoteWindow();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<MoveTarget | null>(null);
  const rows = useMoveRows(open);
  const moving = useMovingNow(threadId);

  const here = remote ? (remoteHost()?.hostName ?? "") : COPY.thisMac;
  const hereIcon: IconName = remote ? "monitor" : "computer";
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
            className={cn(triggerClassName, "min-w-0 shrink gap-1.5 overflow-hidden")}
          >
            <Icon name={hereIcon} size="sm" className="text-text-muted" aria-hidden="true" />
            <span className={cn("min-w-0 truncate", labelClassName)}>{here}</span>
            <Icon name="chevronDown" size="sm" className={cn("text-text-muted", labelClassName)} aria-hidden="true" />
          </Button>
        }
      />
      <MoveThreadDialog threadId={threadId} target={target} onClose={() => setTarget(null)} />
    </>
  );
}
