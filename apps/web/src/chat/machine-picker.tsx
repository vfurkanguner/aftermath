import { MACHINES_COPY, MOVE_COPY, type Machine, type MachineConnectFailed } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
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

function Row({
  icon,
  name,
  hint,
  current = false,
  disabled = false,
  testId,
  hostId,
  onSelect,
}: {
  icon: IconName;
  name: string;
  hint: string;
  current?: boolean;
  disabled?: boolean;
  testId: string;
  hostId?: string;
  onSelect?: () => void;
}) {
  return (
    <DropdownMenuItem
      role="menuitemradio"
      aria-checked={current}
      disabled={disabled}
      data-testid={testId}
      data-host-id={hostId}
      data-current={current ? "true" : undefined}
      className={cn("min-h-10 gap-2.5 rounded-lg", current && "bg-surface-2")}
      onSelect={(e) => {
        if (current) return;
        if (onSelect === undefined) e.preventDefault();
        else onSelect();
      }}
    >
      <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface-2">
        <Icon name={icon} size="sm" aria-hidden="true" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-ui-base text-text">{name}</span>
        <span className="truncate text-ui-xs text-text-muted">{hint}</span>
      </span>
      {current ? <Icon name="check" size="sm" aria-hidden="true" /> : null}
    </DropdownMenuItem>
  );
}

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

  let rows: ReactNode;
  if (remote) {
    rows = (
      <>
        <DropdownMenuLabel className="text-ui-xs font-normal text-text-muted">{COPY.yours}</DropdownMenuLabel>
        <Row icon={hereIcon} name={here} hint={COPY.here} current testId="machine-picker-current" />
        <Row
          icon="computer"
          name={COPY.thisMac}
          hint={COPY.available}
          testId="thread-move-continue-here"
          onSelect={() => start(() => localCall((c) => c.ContinueThreadHere({ threadId })))}
        />
      </>
    );
  } else if (machines === null) {
    rows = (
      <>
        <DropdownMenuLabel className="text-ui-xs font-normal text-text-muted">{COPY.yours}</DropdownMenuLabel>
        <Row icon={hereIcon} name={here} hint={COPY.here} current testId="machine-picker-current" />
        {/* The list is on its way: no stand-in rows (an empty list would offer Cloud's setup). */}
        <p data-testid="machine-picker-loading" role="status" className="px-2 py-2 text-ui-xs text-text-muted">
          {COPY.loading}
        </p>
      </>
    );
  } else {
    rows = (
      <>
        <DropdownMenuLabel className="text-ui-xs font-normal text-text-muted">{COPY.yours}</DropdownMenuLabel>
        <Row icon={hereIcon} name={here} hint={COPY.here} current testId="machine-picker-current" />
        {own.map((m) => {
          const blocked = blockedBy(m);
          return (
            <Row
              key={m.id}
              icon={ICON[m.kind]}
              name={m.name}
              hint={blocked ?? COPY.available}
              disabled={blocked !== null}
              testId="thread-move-to"
              hostId={m.id}
              onSelect={() => moveTo(m)}
            />
          );
        })}
        <DropdownMenuSeparator />
        {cloud.length === 0 ? (
          // No cloud host yet: Settings · Machines makes one (one click there).
          <Row icon="cloud" name={COPY.cloud} hint={COPY.cloudHint} testId="machine-picker-cloud-setup" onSelect={() => openSettingsTab("machines")} />
        ) : (
          cloud.map((m) => {
            const name = cloud.length === 1 ? COPY.cloud : `${COPY.cloud} · ${m.name}`;
            if (wakeable(m)) {
              // Asleep (its usual idle state): the pick wakes it; once awake it takes the chat.
              return (
                <Row
                  key={m.id}
                  icon="cloud"
                  name={name}
                  hint={COPY.wake}
                  testId="machine-picker-wake"
                  hostId={m.id}
                  onSelect={() => wake(m, name)}
                />
              );
            }
            const blocked = blockedBy(m);
            return (
              <Row
                key={m.id}
                icon="cloud"
                name={name}
                hint={blocked ?? COPY.cloudHint}
                disabled={blocked !== null}
                testId="thread-move-to"
                hostId={m.id}
                onSelect={() => moveTo(m)}
              />
            );
          })
        )}
      </>
    );
  }

  return (
    <>
      <DropdownMenu open={open} onOpenChange={onOpenChange}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="machine-picker"
            aria-label={fill(COPY.label, { name: here })}
            title={disabledHint ?? fill(COPY.label, { name: here })}
            disabled={running || busy || moving}
            className={cn(triggerClassName, "min-w-0 shrink gap-1.5 overflow-hidden")}
          >
            <Icon name={hereIcon} size="sm" className="text-text-muted" aria-hidden="true" />
            <span className={cn("min-w-0 truncate", labelClassName)}>{here}</span>
            <Icon name="chevronDown" size="sm" className={cn("text-text-muted", labelClassName)} aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start" aria-label={COPY.menu} className="w-72 rounded-xl p-1.5">
          {rows}
          <p className="px-2 pt-2 pb-1 text-ui-xs text-text-muted">{COPY.note}</p>
        </DropdownMenuContent>
      </DropdownMenu>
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
