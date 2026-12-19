import { MACHINES_COPY, MOVE_COPY, type Machine, type MachineConnectFailed } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboboxOption } from "@/components/ui/combobox";
import { Icon, type IconName } from "@/components/ui/icon";
import { call, onConnected } from "@/data/connection";
import { cn } from "@/lib/utils";
import { isRemoteWindow, localCall, remoteHost } from "@/remote/remote-config";
import { openSettingsTab } from "@/settings/settings-store";
import { fill, isLiveMove, refusalOf, useMoves } from "./thread-move";

/*
 * The composer's machine picker (UI v2, `ChatMoveToCloud`): "This Mac ▾" says where the chat runs;
 * the menu lists the owner's machines first, then Aftermath Cloud. Picking another machine moves
 * the chat there (the thread move: a push to a paired host, or in a host's window "This Mac" pulls
 * it here). No device specs: a name and whether it can take the chat. The move's progress shows in
 * the chat header (`MoveStatus`).
 */

const COPY = MOVE_COPY.picker;
/** How long a refusal stays beside the picker. */
const NOTE_MS = 8000;

/**
 * Every machine this Mac knows (never a connection: a cloud host is not woken); null until the
 * list arrives, each time the stream starts, so a stale or empty list is never offered as the real one.
 */
function useMachines(enabled: boolean): ReadonlyArray<Machine> | null {
  const [machines, setMachines] = useState<ReadonlyArray<Machine> | null>(null);
  useEffect(() => {
    if (!enabled) return;
    setMachines(null);
    return onConnected((client) => Stream.runForEach(client.WatchMachines({}), (list) => Effect.sync(() => setMachines(list))).pipe(Effect.ignore));
  }, [enabled]);
  return machines;
}

/** The menu's two groups: the owner's other machines (Macs, own servers), then cloud hosts. */
export const groupMachines = (machines: ReadonlyArray<Machine>): { own: ReadonlyArray<Machine>; cloud: ReadonlyArray<Machine> } => ({
  own: machines.filter((m) => m.kind === "mac" || m.kind === "server"),
  cloud: machines.filter((m) => m.kind === "cloud"),
});

const ICON: Record<Machine["kind"], IconName> = { "this-mac": "computer", mac: "monitor", server: "server", cloud: "cloud" };

/** Why a machine cannot take the chat now; null when it can. */
export const blockedBy = (m: Machine): string | null => {
  if (!m.connected) return MACHINES_COPY.noRoute;
  if (m.problem !== null) return MACHINES_COPY.problems[m.problem];
  if (m.state === "offline" || m.state === "asleep") return MACHINES_COPY.states[m.state];
  return null;
};

/** A paired cloud host that sleeps to save cost: picking it wakes it rather than being refused. */
export const wakeable = (m: Machine): boolean => m.kind === "cloud" && m.connected && m.problem === null && m.state === "asleep";

/** The picker's own row values (a machine's row is its id). */
const HERE = "\u0000here";
const CONTINUE_HERE = "\u0000continue-here";
const CLOUD_SETUP = "\u0000cloud-setup";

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
  const [busy, setBusy] = useState(false);
  // What the last pick came to: a refusal (`error`) or a cloud host being woken (`info`).
  const [note, setNote] = useState<{ readonly text: string; readonly tone: "error" | "info" } | null>(null);
  // Only while the menu is open: the stream keeps every paired machine's link up and polls, so an
  // idle composer must never hold it (the list arrives at once when the menu opens).
  const machines = useMachines(open && !remote);
  const moves = useMoves();
  // A refusal says why the last pick failed; it goes when the menu opens again or after a while.
  useEffect(() => {
    if (note === null) return;
    const timer = setTimeout(() => setNote(null), NOTE_MS);
    return () => clearTimeout(timer);
  }, [note]);
  const onOpenChange = (next: boolean) => {
    if (next) setNote(null);
    setOpen(next);
  };
  const moving = moves.some((m) => (m.direction === "out" ? m.threadId === threadId : m.sourceThreadId === threadId) && isLiveMove(m));

  const start = (
    run: () => Promise<{ ok: boolean; error?: unknown }>,
    after: { readonly done?: string; readonly failed: (error: unknown) => string } = { failed: refusalOf },
  ) => {
    setBusy(true);
    setNote(null);
    void run().then((r) => {
      setBusy(false);
      if (!r.ok) setNote({ text: after.failed(r.error), tone: "error" });
      else if (after.done !== undefined) setNote({ text: after.done, tone: "info" });
    });
  };

  const here = remote ? (remoteHost()?.hostName ?? "") : COPY.thisMac;
  const hereIcon: IconName = remote ? "monitor" : "computer";
  const { own, cloud } = groupMachines(machines ?? []);
  const disabledHint = running ? COPY.busy : null;

  const moveTo = (m: Machine) => start(() => call((c) => c.MoveThreadTo({ threadId, hostId: m.id })));
  // A sleeping cloud host is woken (about a minute; the control plane starts it), then picked again.
  const wake = (m: Machine, name: string) =>
    start(() => call((c) => c.WakeMachine({ machineId: m.id })), {
      done: fill(COPY.waking, { name }),
      failed: (error) => {
        const reason = (error as Partial<MachineConnectFailed> | undefined)?.reason;
        return MACHINES_COPY.connectFailures[reason ?? "unreachable"];
      },
    });

  // Each row's action, by value; a row with none (the current machine) only closes the list.
  const actions = new Map<string, () => void>();
  const current: ComboboxOption = { value: HERE, label: here, description: COPY.here, icon: hereIcon, group: COPY.yours, testId: "machine-picker-current", data: { "data-current": "true" } };
  const options: ComboboxOption[] = [current];
  if (remote) {
    options.push({ value: CONTINUE_HERE, label: COPY.thisMac, description: COPY.available, icon: "computer", group: COPY.yours, testId: "thread-move-continue-here" });
    actions.set(CONTINUE_HERE, () => start(() => localCall((c) => c.ContinueThreadHere({ threadId }))));
  } else if (machines !== null) {
    for (const m of own) {
      const blocked = blockedBy(m);
      options.push({ value: m.id, label: m.name, description: blocked ?? COPY.available, icon: ICON[m.kind], group: COPY.yours, disabled: blocked !== null, testId: "thread-move-to", data: { "data-host-id": m.id } });
      actions.set(m.id, () => moveTo(m));
    }
    // Cloud hosts after a hairline (ungrouped rows after the first group).
    if (cloud.length === 0) {
      // No cloud host yet: Settings · Machines makes one (one click there).
      options.push({ value: CLOUD_SETUP, label: COPY.cloud, description: COPY.cloudHint, icon: "cloud", testId: "machine-picker-cloud-setup" });
      actions.set(CLOUD_SETUP, () => openSettingsTab("machines"));
    }
    for (const m of cloud) {
      const name = cloud.length === 1 ? COPY.cloud : `${COPY.cloud} · ${m.name}`;
      if (wakeable(m)) {
        // Asleep (its usual idle state): the pick wakes it; once awake it takes the chat.
        options.push({ value: m.id, label: name, description: COPY.wake, icon: "cloud", testId: "machine-picker-wake", data: { "data-host-id": m.id } });
        actions.set(m.id, () => wake(m, name));
        continue;
      }
      const blocked = blockedBy(m);
      options.push({ value: m.id, label: name, description: blocked ?? COPY.cloudHint, icon: "cloud", disabled: blocked !== null, testId: "thread-move-to", data: { "data-host-id": m.id } });
      actions.set(m.id, () => moveTo(m));
    }
  }

  return (
    <>
      <Combobox
        aria-label={COPY.menu}
        searchPlaceholder="Search machines…"
        footer={COPY.note}
        options={options}
        value={HERE}
        onValueChange={(v) => actions.get(v)?.()}
        open={open}
        onOpenChange={onOpenChange}
        // The list is on its way: a spinner, and no stand-in rows (an empty list would offer Cloud's setup).
        loading={!remote && machines === null}
        disabled={running || busy || moving}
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
            title={disabledHint ?? fill(COPY.label, { name: here })}
            className={cn(triggerClassName, "min-w-0 shrink gap-1.5 overflow-hidden")}
          >
            <Icon name={hereIcon} size="sm" className="text-text-muted" aria-hidden="true" />
            <span className={cn("min-w-0 truncate", labelClassName)}>{here}</span>
            <Icon name="chevronDown" size="sm" className={cn("text-text-muted", labelClassName)} aria-hidden="true" />
          </Button>
        }
      />
      {note !== null ? (
        <span
          data-testid="thread-move-note"
          data-tone={note.tone}
          role="status"
          title={note.text}
          className={cn("min-w-0 shrink truncate text-ui-sm", note.tone === "error" ? "text-danger" : "text-text-muted")}
        >
          {note.text}
        </span>
      ) : null}
    </>
  );
}
