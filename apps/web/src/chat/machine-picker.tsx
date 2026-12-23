import { MACHINES_COPY, MOVE_COPY, SIGN_IN_AGENTS, SIGN_IN_COPY, type SignInAgent, type Machine, type MachineConnectFailed, type SshConnectFailure, type SshHost, type ThreadMoveRefused } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { type ComboboxAction, Combobox, type ComboboxOption } from "@/components/ui/combobox";
import { Icon, type IconName } from "@/components/ui/icon";
import { call, onConnected } from "@/data/connection";
import { getThreadMeta } from "@/data/store";
import { cn } from "@/lib/utils";
import { isRemoteWindow, localCall, remoteHost } from "@/remote/remote-config";
import { sshCallFailureText } from "@/machines/ssh-host-words";
import { openSettingsTab } from "@/settings/settings-store";
import { blockedBy, groupMachines, sshFailureAction, wakeable } from "./machine-groups";
import { AgentSignInDialog, type AgentSignInTarget, signInText } from "@/machines/agent-sign-in-dialog";
import { canOpenTerminal, openTerminalWith, signInCommand, sshCommand } from "./ssh-terminal";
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

/**
 * The SSH hosts this Mac's SSH setup knows (`~/.ssh/config`, recent known_hosts names), the list
 * Settings › Machines › SSH hosts reads; null until it arrives. Only while `enabled` (the menu open).
 */
export function useSshHosts(enabled: boolean): ReadonlyArray<SshHost> | null {
  const [hosts, setHosts] = useState<ReadonlyArray<SshHost> | null>(null);
  useEffect(() => {
    if (!enabled) return;
    setHosts(null);
    return onConnected((client) => Stream.runForEach(client.WatchSshHosts({}), (l) => Effect.sync(() => setHosts(l.hosts))).pipe(Effect.ignore));
  }, [enabled]);
  return hosts;
}

/** Right after an SSH connect the new machine's link may still be coming up: the move is retried this long. */
const LINK_WAIT_MS = 30_000;
const LINK_RETRY_MS = 1000;

const ICON: Record<Machine["kind"], IconName> = { "this-mac": "computer", mac: "monitor", server: "server", cloud: "cloud" };

/** The picker's own row values (a machine's row is its id). */
const HERE = "\u0000here";
const CONTINUE_HERE = "\u0000continue-here";
const CLOUD_SETUP = "\u0000cloud-setup";
const SSH_PREFIX = "\u0000ssh:";

/** What the last pick came to, beside the picker: a refusal, or progress; `action` its way out. */
type Note = { readonly text: string; readonly tone: "error" | "info"; readonly action?: { readonly label: string; readonly run: () => void } };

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
  const [note, setNote] = useState<Note | null>(null);
  // Only while the menu is open: the stream keeps every paired machine's link up and polls, so an
  // idle composer must never hold it (the list arrives at once when the menu opens).
  const machines = useMachines(open && !remote);
  const sshHosts = useSshHosts(open && !remote);
  const moves = useMoves();
  // AFT-645: the agent's link sign-in on the machine that refused the move; `retry` moves again once done.
  const [signIn, setSignIn] = useState<{ readonly target: AgentSignInTarget; readonly retry: () => void; readonly terminal?: () => void } | null>(null);
  // A refusal says why the last pick failed; it goes when the menu opens again or after a while.
  // Progress stays while the pick runs, and a refusal with a way out stays until the menu opens.
  useEffect(() => {
    if (note === null || busy || note.action !== undefined) return;
    const timer = setTimeout(() => setNote(null), NOTE_MS);
    return () => clearTimeout(timer);
  }, [note, busy]);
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
  const { own, cloud, ssh } = groupMachines(machines ?? [], sshHosts ?? []);
  const disabledHint = running ? COPY.busy : null;

  const terminal = (command: string, label: string): Note["action"] =>
    canOpenTerminal(threadId) ? { label, run: () => void openTerminalWith(threadId, command) } : undefined;

  /**
   * AFT-645: a move refused because the chat's agent is signed out there: the note says "Sign in to
   * <Agent> on <machine>"; its action opens the link sign-in, which moves the chat again once done.
   * An agent with no link sign-in keeps AFT-644's terminal (for an SSH host).
   */
  const signedOut = (hostId: string, machine: string, alias: string | null, retry: () => void): Note => {
    const agent = getThreadMeta(threadId)?.agent ?? "claude";
    const viaTerminal = alias === null ? undefined : terminal(signInCommand(alias, agent), COPY.signInThere);
    if (!(SIGN_IN_AGENTS as ReadonlyArray<string>).includes(agent)) return { text: refusalOf({ reason: "agent-signed-out" }), tone: "error", ...(viaTerminal === undefined ? {} : { action: viaTerminal }) };
    const target: AgentSignInTarget = { hostId, machine, agent: agent as SignInAgent };
    return {
      text: signInText(SIGN_IN_COPY.action, target),
      tone: "error",
      action: { label: COPY.signInThere, run: () => setSignIn({ target, retry, ...(viaTerminal === undefined ? {} : { terminal: viaTerminal.run }) }) },
    };
  };

  /** Moves the chat to `hostId`, asked again while its link comes up (right after a connect); its refusal told. */
  const moveThere = (hostId: string, machine: string, alias: string | null, linkWaitMs: number) => {
    setBusy(true);
    void (async () => {
      const until = Date.now() + linkWaitMs;
      for (;;) {
        const moved = await call((c) => c.MoveThreadTo({ threadId, hostId }));
        if (moved.ok) {
          setBusy(false);
          setNote(null);
          return;
        }
        const reason = (moved.error as Partial<ThreadMoveRefused> | undefined)?.reason;
        // The tunnel is up but the pair link is still coming: asked again for a while.
        if (reason === "offline" && Date.now() < until) {
          await new Promise((r) => setTimeout(r, LINK_RETRY_MS));
          continue;
        }
        setBusy(false);
        const retry = () => {
          setNote({ text: SIGN_IN_COPY.moving, tone: "info" });
          moveThere(hostId, machine, alias, LINK_WAIT_MS);
        };
        return setNote(reason === "agent-signed-out" ? signedOut(hostId, machine, alias, retry) : { text: refusalOf(moved.error), tone: "error" });
      }
    })();
  };

  const aliasOf = (machineId: string): string | null => (sshHosts ?? []).find((h) => h.machineId === machineId)?.alias ?? null;
  const moveTo = (m: Machine) => {
    setNote(null);
    moveThere(m.id, m.name, aliasOf(m.id), 0);
  };
  // A sleeping cloud host is woken (about a minute; the control plane starts it), then picked again.
  const wake = (m: Machine, name: string) =>
    start(() => call((c) => c.WakeMachine({ machineId: m.id })), {
      done: fill(COPY.waking, { name }),
      failed: (error) => {
        const reason = (error as Partial<MachineConnectFailed> | undefined)?.reason;
        return MACHINES_COPY.connectFailures[reason ?? "unreachable"];
      },
    });

  // AFT-644: an SSH host never connected: Connect (install the server there, tunnel, pair), then the
  // move to the machine it became. A failure leaves the chat where it is, with the reason and its way out.
  const connectThenMove = (h: SshHost) => {
    setBusy(true);
    setNote({ text: fill(COPY.sshInstalling, { alias: h.alias }), tone: "info" });
    const fail = (text: string, action?: Note["action"]) => {
      setBusy(false);
      setNote({ text, tone: "error", ...(action === undefined ? {} : { action }) });
    };
    void (async () => {
      const connected = await call((c) => c.ConnectSshHost({ alias: h.alias }));
      if (!connected.ok) {
        const reason = (connected.error as { reason?: SshConnectFailure } | undefined)?.reason;
        const way = reason === undefined ? null : sshFailureAction(reason);
        const action: Note["action"] =
          way === "settings" ? { label: COPY.openSettings, run: () => openSettingsTab("machines") } : way === "terminal" ? terminal(sshCommand(h.alias), COPY.openTerminal) : undefined;
        return fail(sshCallFailureText(h.alias, connected.error), action);
      }
      setNote({ text: fill(COPY.sshConnecting, { alias: h.alias }), tone: "info" });
      moveThere(connected.value.machineId, h.alias, h.alias, LINK_WAIT_MS);
    })();
  };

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
    for (const h of ssh) {
      const value = `${SSH_PREFIX}${h.alias}`;
      options.push({ value, label: h.alias, description: COPY.sshNotConnected, icon: "server", group: COPY.yours, testId: "machine-picker-ssh", data: { "data-alias": h.alias } });
      actions.set(value, () => connectThenMove(h));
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
      {note?.action !== undefined ? (
        <Button type="button" variant="ghost" size="sm" data-testid="thread-move-note-action" className="shrink-0" onClick={note.action.run}>
          {note.action.label}
        </Button>
      ) : null}
      <AgentSignInDialog
        target={signIn?.target ?? null}
        onClose={() => setSignIn(null)}
        onDone={() => {
          const retry = signIn?.retry;
          setSignIn(null);
          retry?.();
        }}
        {...(signIn?.terminal === undefined ? {} : { terminal: signIn.terminal })}
      />
    </>
  );
}
