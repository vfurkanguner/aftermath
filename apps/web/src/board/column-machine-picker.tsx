import {
  type BoardColumn,
  type ColumnPlacement,
  columnPlacementOf,
  hasOwnColumnPlacement,
  type Machine,
  MACHINES_COPY,
  MOVE_COPY,
  PLACEMENT_COPY,
  placementStageFor,
  qualifyMachine,
} from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboboxAction, type ComboboxOption } from "@/components/ui/combobox";
import { Icon, type IconName } from "@/components/ui/icon";
import { blockedBy, groupMachines, wakeable } from "@/chat/machine-groups";
import { useSshHosts } from "@/chat/move-targets";
import { fill } from "@/chat/moves";
import {
  rememberMachines,
  setColumnPlacement,
  useKnownMachineMeta,
  useProjectPlacement,
} from "@/data/board-placement";
import { call, onConnected } from "@/data/connection";
import { cn } from "@/lib/utils";
import { sshCallFailureText } from "@/machines/ssh-host-words";
import { isRemoteWindow } from "@/remote/remote-config";
import { openSettingsTab } from "@/settings/settings-store";
import { requestBoardDialog } from "./board-dialog-request";
import { candidateOf } from "./settings/placement-view";
import { pushNoticeToast } from "./toast-store";

/*
 * Per-column machine picker for the Kanban board (header) and Workflow › Column settings.
 * Follows the same lazy-WatchMachines and Combobox interaction model as the chat MachinePicker,
 * preserving each column's OS/capability requirements when switching machines.
 */

const ICON_BY_KIND: Record<Machine["kind"], IconName> = {
  "this-mac": "computer",
  mac: "monitor",
  server: "server",
  cloud: "cloud",
};

const FOLLOW = "\u0000follow";
const THIS_MAC = "\u0000this-mac";
const ANY_MACHINE = "\u0000any";
const CLOUD_SETUP = "\u0000cloud-setup";
const SSH_PREFIX = "\u0000ssh:";

function useLazyMachines(enabled: boolean): ReadonlyArray<Machine> | null {
  const [machines, setMachines] = useState<ReadonlyArray<Machine> | null>(null);
  useEffect(() => {
    if (!enabled) return;
    setMachines(null);
    return onConnected((client) =>
      Stream.runForEach(client.WatchMachines({}), (list) =>
        Effect.sync(() => {
          rememberMachines(list);
          setMachines(list);
        }),
      ).pipe(Effect.ignore),
    );
  }, [enabled]);
  return machines;
}

export interface ColumnMachinePickerProps {
  readonly projectId: string;
  /** The built-in stage (`countsAs`). Non-runnable stages (`backlog`, `todo`, `done`) render nothing. */
  readonly stage: BoardColumn;
  /** The board column id (`lane.id`, or the built-in stage id). */
  readonly columnId: string;
  /** `header`: compact column header chip (quiet when default); `setting`: full combobox row. */
  readonly variant: "header" | "setting";
  readonly onSaved?: () => void;
}

export function ColumnMachinePicker({
  projectId,
  stage,
  columnId,
  variant,
  onSaved,
}: ColumnMachinePickerProps) {
  const placementStage = placementStageFor(stage);
  const remote = isRemoteWindow();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  /** The SSH host being connected (an install there can take minutes): the picker says so meanwhile. */
  const [connecting, setConnecting] = useState<string | null>(null);
  const projectPlacement = useProjectPlacement(projectId);
  const machines = useLazyMachines(open && !remote && placementStage !== null);
  // AFT-644: the SSH hosts not connected yet, as in the chat's picker.
  const sshHosts = useSshHosts(open && !remote && placementStage !== null);

  const isCustomColumn = columnId !== stage && columnId !== placementStage;
  const ownOverride = isCustomColumn && hasOwnColumnPlacement(projectPlacement, columnId);
  const effective: ColumnPlacement =
    placementStage === null
      ? projectPlacement.implement
      : columnPlacementOf(projectPlacement, placementStage, isCustomColumn ? columnId : null);

  const singleChosenId = effective.scope === "chosen" && effective.machineIds.length === 1 ? effective.machineIds[0] : undefined;
  const cachedSingle = useKnownMachineMeta(singleChosenId);

  if (placementStage === null || remote) return null;

  const isDefault =
    !ownOverride && effective.scope === "this-mac" && effective.os.length === 0 && effective.needs.length === 0;

  /** The header chip hides until the column is hovered: not while it says a host is being connected. */
  const quiet = isDefault && connecting === null;

  const summary = (() => {
    if (connecting !== null) {
      return { label: fill(MOVE_COPY.picker.sshInstalling, { alias: connecting }), icon: "server" as IconName };
    }
    if (effective.scope === "this-mac") {
      return { label: "This Mac", icon: "computer" as IconName };
    }
    if (effective.scope === "any") {
      return { label: "Any", icon: "server" as IconName };
    }
    if (effective.machineIds.length === 0) {
      return { label: "No machine", icon: "server" as IconName };
    }
    if (effective.machineIds.length === 1) {
      const id = effective.machineIds[0]!;
      const live = machines?.find((m) => m.id === id);
      const name = live?.name ?? cachedSingle?.name ?? "Machine";
      const kind = live?.kind ?? cachedSingle?.kind ?? "mac";
      return { label: name, icon: ICON_BY_KIND[kind] };
    }
    return { label: `${effective.machineIds.length} machines`, icon: "server" as IconName };
  })();

  const hasRequirements = effective.os.length > 0 || effective.needs.length > 0;
  const stageLabel = PLACEMENT_COPY.columns[placementStage];
  const currentValue = (() => {
    if (isCustomColumn && !ownOverride) return FOLLOW;
    if (effective.scope === "this-mac") return THIS_MAC;
    if (effective.scope === "any") return ANY_MACHINE;
    if (effective.machineIds.length === 1) return effective.machineIds[0]!;
    return "";
  })();

  const apply = (next: ColumnPlacement | null) => {
    setBusy(true);
    void setColumnPlacement(projectId, isCustomColumn ? columnId : placementStage, next).then((r) => {
      setBusy(false);
      if (r.ok) onSaved?.();
    });
  };

  const keepNeeds = (scope: ColumnPlacement["scope"], machineIds: readonly string[]): ColumnPlacement => ({
    scope,
    machineIds: [...machineIds],
    os: [...effective.os],
    needs: [...effective.needs],
  });

  const actionsMap = new Map<string, () => void>();
  const options: ComboboxOption[] = [];

  if (isCustomColumn) {
    options.push({
      value: FOLLOW,
      label: `Follow ${stageLabel}`,
      description: `Uses the ${stageLabel} stage machine`,
      icon: "board",
      testId: `column-machine-follow-${columnId}`,
    });
    actionsMap.set(FOLLOW, () => apply(null));
  }

  options.push({
    value: THIS_MAC,
    label: "This Mac",
    description: "Run locally on this Mac",
    icon: "computer",
    group: "Machines",
    testId: `column-machine-this-mac-${columnId}`,
  });
  actionsMap.set(THIS_MAC, () => apply(keepNeeds("this-mac", [])));

  options.push({
    value: ANY_MACHINE,
    label: "Any qualifying machine",
    description: "Pick the runner with the most free capacity",
    icon: "server",
    group: "Machines",
    testId: `column-machine-any-${columnId}`,
  });
  actionsMap.set(ANY_MACHINE, () => apply(keepNeeds("any", [])));

  if (machines === null && singleChosenId !== undefined && (!isCustomColumn || ownOverride)) {
    options.push({
      value: singleChosenId,
      label: summary.label,
      icon: summary.icon,
      group: "Your machines",
      testId: `column-machine-option-${singleChosenId}`,
    });
  }

  if (machines !== null) {
    const { own, cloud, ssh } = groupMachines(machines, sshHosts ?? []);
    for (const m of own) {
      const blocked = blockedBy(m);
      const q = qualifyMachine(keepNeeds("chosen", [m.id]), candidateOf(m));
      const desc = blocked ?? (q.qualifies ? "Connected · qualifies" : q.reasons.join(" · "));
      options.push({
        value: m.id,
        label: m.name,
        description: desc,
        icon: ICON_BY_KIND[m.kind],
        group: "Your machines",
        disabled: !m.connected,
        testId: `column-machine-option-${m.id}`,
      });
      actionsMap.set(m.id, () => apply(keepNeeds("chosen", [m.id])));
    }
    // Picking one connects it (installs the server there), then the column runs on the machine it
    // became; a failure says why, and Settings › Machines opens on its row.
    for (const h of ssh) {
      const value = `${SSH_PREFIX}${h.alias}`;
      options.push({
        value,
        label: h.alias,
        description: MOVE_COPY.picker.sshNotConnected,
        icon: "server",
        group: "Your machines",
        testId: `column-machine-ssh-${h.alias}`,
        data: { "data-alias": h.alias },
      });
      actionsMap.set(value, () => {
        setBusy(true);
        setConnecting(h.alias);
        void call((c) => c.ConnectSshHost({ alias: h.alias })).then((r) => {
          setBusy(false);
          setConnecting(null);
          if (r.ok) return apply(keepNeeds("chosen", [r.value.machineId]));
          pushNoticeToast(sshCallFailureText(h.alias, r.error));
          openSettingsTab("machines");
        });
      });
    }
    if (cloud.length === 0) {
      options.push({
        value: CLOUD_SETUP,
        label: "Cloud host",
        description: "Set up a managed cloud runner",
        icon: "cloud",
        group: "Cloud",
        testId: `column-machine-cloud-setup-${columnId}`,
      });
      actionsMap.set(CLOUD_SETUP, () => openSettingsTab("machines"));
    }
    for (const m of cloud) {
      const asleep = wakeable(m);
      const blocked = asleep ? null : blockedBy(m);
      const desc = asleep
        ? "Asleep · wakes when used"
        : blocked ?? (m.state === "working" ? MACHINES_COPY.states.working : "Cloud runner");
      options.push({
        value: m.id,
        label: m.name,
        description: desc,
        icon: "cloud",
        group: "Cloud",
        disabled: !m.connected,
        testId: `column-machine-option-${m.id}`,
      });
      actionsMap.set(m.id, () => {
        if (asleep) void call((c) => c.WakeMachine({ machineId: m.id }));
        apply(keepNeeds("chosen", [m.id]));
      });
    }
  }

  const comboboxActions: ComboboxAction[] = [
    {
      id: "requirements",
      label: "Requirements & OS…",
      icon: "settings",
      testId: `column-machine-requirements-${columnId}`,
      onSelect: () => requestBoardDialog(projectId, "runnerMachines"),
    },
    {
      id: "add-ssh",
      label: MOVE_COPY.picker.addSsh,
      icon: "add",
      testId: `column-machine-add-ssh-${columnId}`,
      onSelect: () => openSettingsTab("machines"),
    },
  ];

  const title = `Runner machine: ${summary.label}${hasRequirements ? " (with requirements)" : ""}`;

  if (variant === "setting") {
    const settingLabel = connecting === null && isCustomColumn && !ownOverride ? `Follow ${stageLabel} (${summary.label})` : summary.label;
    return (
      <Combobox
        aria-label={`Machine for ${stageLabel}`}
        placeholder={settingLabel}
        searchPlaceholder="Search machines…"
        options={options}
        actions={comboboxActions}
        value={currentValue}
        onValueChange={(v) => actionsMap.get(v)?.()}
        open={open}
        onOpenChange={setOpen}
        loading={machines === null}
        disabled={busy}
        icon={summary.icon}
        size="sm"
        className="max-w-60"
        contentClassName="w-72"
        data-testid={`column-machine-setting-${columnId}`}
        contentTestId={`column-machine-menu-${columnId}`}
        renderValue={() => settingLabel}
      />
    );
  }

  return (
    <Combobox
      aria-label={`Runner machine for ${stageLabel}`}
      searchPlaceholder="Search machines…"
      options={options}
      actions={comboboxActions}
      value={currentValue}
      onValueChange={(v) => actionsMap.get(v)?.()}
      open={open}
      onOpenChange={setOpen}
      loading={machines === null}
      disabled={busy}
      align="end"
      side="bottom"
      contentClassName="w-72"
      contentTestId={`column-machine-menu-${columnId}`}
      trigger={
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-testid={`board-column-machine-${columnId}`}
          data-placement-scope={effective.scope}
          aria-label={title}
          title={title}
          className={cn(
            "ml-auto h-6 max-w-32 shrink-0 gap-1 rounded-md px-1.5 text-ui-xs font-normal text-text-muted transition-opacity hover:bg-s3-fill hover:text-text",
            quiet
              ? "opacity-0 group-hover/col:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
              : "bg-s3-fill/70 text-text opacity-100",
          )}
        >
          <Icon name={summary.icon} size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
          {!quiet ? <span className="truncate">{summary.label}</span> : null}
        </Button>
      }
    />
  );
}
