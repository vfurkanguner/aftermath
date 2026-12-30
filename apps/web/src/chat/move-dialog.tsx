import { accountLabel, MACHINES_COPY, type MachineConnectFailed, MOVE_COPY, SIGN_IN_AGENTS, SIGN_IN_COPY, type SignInAgent, type SshConnectFailure, type ThreadMoveRefused } from "@aftermath/contracts";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { useAccounts } from "@/data/accounts";
import { call } from "@/data/connection";
import { useDiffSummary } from "@/data/diff";
import { getThreadMeta, useAgents, useThreadMeta } from "@/data/store";
import { AgentSignInDialog, type AgentSignInTarget, signInText } from "@/machines/agent-sign-in-dialog";
import { sshCallFailureText } from "@/machines/ssh-host-words";
import { localCall } from "@/remote/remote-config";
import { openSettingsTab } from "@/settings/settings-store";
import { sshFailureAction } from "./machine-groups";
import { type MoveTarget, useMachines } from "./move-targets";
import { canOpenTerminal, openTerminalWith, signInCommand, sshCommand } from "./ssh-terminal";
import { fill, refusalOf } from "./moves";

/*
 * "Move to Studio Mac?": what goes with the thread, then the move. The dialog stays while the other
 * machine is woken or connected and until the move has begun; a refusal is said here, with its way
 * out. Once it began, the banner where the composer was takes over.
 */

const COPY = MOVE_COPY.confirm;
const PICKER = MOVE_COPY.picker;
/** Right after an SSH connect the new machine's link may still be coming up: the move is retried this long. */
const LINK_WAIT_MS = 30_000;
/** A cloud host wakes in one to three minutes: well past that, so a slow one is not given up on. */
const WAKE_WAIT_MS = 6 * 60_000;
const LINK_RETRY_MS = 1000;
/** The list of machines has heard of the wake by then: a failure it shows is this one. */
const WAKE_HEARD_MS = 5000;

/** What the move came to so far: progress, or a refusal with its way out. */
type Note = { readonly text: string; readonly tone: "error" | "info"; readonly action?: { readonly label: string; readonly run: () => void } };

export function MoveThreadDialog({ threadId, target, onClose }: { readonly threadId: string; readonly target: MoveTarget | null; readonly onClose: () => void }) {
  const [note, setNote] = useState<Note | null>(null);
  const [busy, setBusy] = useState(false);
  // AFT-645: the agent's link sign-in on the machine that refused; `retry` moves again once done.
  const [signIn, setSignIn] = useState<{ readonly target: AgentSignInTarget; readonly retry: () => void; readonly terminal?: () => void } | null>(null);
  const machines = useMachines(target?.how === "wake");
  const seen = useRef(machines);
  seen.current = machines;
  /** Raised when the dialog closes or opens on another target: work of an earlier one stops there. */
  const turn = useRef(0);
  useEffect(() => {
    turn.current += 1;
    setNote(null);
    setBusy(false);
    return () => {
      turn.current += 1;
    };
  }, [target]);

  const terminal = (command: string, label: string): Note["action"] =>
    canOpenTerminal(threadId) ? { label, run: () => (onClose(), void openTerminalWith(threadId, command)) } : undefined;

  /** A move refused because the thread's agent is signed out there: its sign-in, then the move again. */
  const signedOut = (hostId: string, machine: string, alias: string | null, retry: () => void): Note => {
    const agent = getThreadMeta(threadId)?.agent ?? "claude";
    const viaTerminal = alias === null ? undefined : terminal(signInCommand(alias, agent), PICKER.signInThere);
    if (!(SIGN_IN_AGENTS as ReadonlyArray<string>).includes(agent)) return { text: MOVE_COPY.errors["agent-signed-out"], tone: "error", ...(viaTerminal === undefined ? {} : { action: viaTerminal }) };
    const to: AgentSignInTarget = { hostId, machine, agent: agent as SignInAgent, threadId };
    return {
      text: signInText(SIGN_IN_COPY.action, to),
      tone: "error",
      action: { label: PICKER.signInThere, run: () => setSignIn({ target: to, retry, ...(viaTerminal === undefined ? {} : { terminal: viaTerminal.run }) }) },
    };
  };

  const run = async (to: MoveTarget) => {
    const mine = turn.current;
    // Cancelled while a machine was woken or connected: nothing moves.
    const stopped = () => turn.current !== mine;
    const fail = (n: Note) => {
      if (stopped()) return;
      setBusy(false);
      setNote(n);
    };
    const error = (text: string, action?: Note["action"]) => fail({ text, tone: "error", ...(action === undefined ? {} : { action }) });
    setBusy(true);
    setNote(null);

    if (to.how === "here") {
      const r = await localCall((c) => c.ContinueThreadHere({ threadId }));
      return r.ok ? (stopped() ? undefined : onClose()) : error(refusalOf(r.error));
    }

    let hostId: string;
    let waitMs = 0;
    if (to.how === "ssh") {
      setNote({ text: fill(PICKER.sshInstalling, { alias: to.alias }), tone: "info" });
      const connected = await call((c) => c.ConnectSshHost({ alias: to.alias }));
      if (stopped()) return;
      if (!connected.ok) {
        const reason = (connected.error as { reason?: SshConnectFailure } | undefined)?.reason;
        const way = reason === undefined ? null : sshFailureAction(reason);
        return error(
          sshCallFailureText(to.alias, connected.error),
          way === "settings"
            ? { label: PICKER.openSettings, run: () => (onClose(), openSettingsTab("machines")) }
            : way === "terminal"
              ? terminal(sshCommand(to.alias), PICKER.openTerminal)
              : undefined,
        );
      }
      setNote({ text: fill(PICKER.sshConnecting, { alias: to.alias }), tone: "info" });
      hostId = connected.value.machineId;
      waitMs = LINK_WAIT_MS;
    } else {
      hostId = to.hostId;
      if (to.how === "wake") {
        setNote({ text: fill(COPY.waking, { name: to.name }), tone: "info" });
        const woken = await call((c) => c.WakeMachine({ machineId: hostId }));
        if (stopped()) return;
        if (!woken.ok) return error(MACHINES_COPY.connectFailures[(woken.error as Partial<MachineConnectFailed> | undefined)?.reason ?? "unreachable"]);
        waitMs = WAKE_WAIT_MS;
      }
    }

    // Asked again while its link comes up (right after a connect or a wake).
    const began = Date.now();
    const until = began + waitMs;
    for (;;) {
      const moved = await call((c) => c.MoveThreadTo({ threadId, hostId }));
      if (stopped()) return;
      if (moved.ok) return onClose();
      const reason = (moved.error as Partial<ThreadMoveRefused> | undefined)?.reason;
      if (reason === "offline" && to.how === "wake" && Date.now() - began > WAKE_HEARD_MS && seen.current?.find((m) => m.id === hostId)?.cloud?.state === "wake_failed") return fail({ text: MOVE_COPY.errors["no-wake"], tone: "error" });
      if (reason !== "offline" || Date.now() >= until) {
        return fail(reason === "agent-signed-out" ? signedOut(hostId, to.name, to.alias, () => void run({ how: "move", name: to.name, hostId, alias: to.alias })) : { text: refusalOf(moved.error), tone: "error" });
      }
      await new Promise((r) => setTimeout(r, LINK_RETRY_MS));
      if (stopped()) return;
    }
  };

  const name = target?.name ?? "";
  const body = target?.how === "here" ? COPY.hereBody : target?.how === "wake" ? COPY.asleepBody : target?.how === "ssh" ? COPY.sshBody : COPY.body;
  const label = target?.how === "wake" ? COPY.wake : target?.how === "ssh" ? COPY.connect : COPY.move;
  return (
    <>
      <Dialog open={target !== null} onOpenChange={(o) => (o ? undefined : onClose())}>
        <DialogContent data-testid="thread-move-dialog" data-how={target?.how} showCloseButton={false} className="sm:max-w-110">
          <DialogHeader>
            <DialogTitle>{fill(COPY.title, { name })}</DialogTitle>
            <DialogDescription>{fill(body, { name })}</DialogDescription>
          </DialogHeader>
          {target === null ? null : <WhatMoves threadId={threadId} to={name} cloud={target.how !== "here" && target.how !== "ssh" && target.cloud === true} />}
          {note === null ? null : (
            <div className="flex items-center gap-3">
              <p data-testid="thread-move-note" data-tone={note.tone} role={note.tone === "error" ? "alert" : "status"} className={note.tone === "error" ? "min-w-0 flex-1 text-ui-base text-status-danger" : "min-w-0 flex-1 text-ui-base text-text-muted"}>
                {note.text}
              </p>
              {note.action === undefined ? null : (
                <Button type="button" variant="chip" size="sm" data-testid="thread-move-note-action" className="shrink-0" onClick={note.action.run}>
                  {note.action.label}
                </Button>
              )}
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="chip" size="sm" data-testid="thread-move-dialog-cancel" onClick={onClose}>
              {MOVE_COPY.cancel}
            </Button>
            <Button type="button" size="sm" data-testid="thread-move-confirm" disabled={busy || target === null} onClick={() => (target === null ? undefined : void run(target))}>
              {busy ? COPY.moving : note?.tone === "error" ? COPY.again : label}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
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

/** What goes with the thread: its conversation, its branch and changes, and the account it uses. */
function WhatMoves({ threadId, to, cloud }: { readonly threadId: string; readonly to: string; readonly cloud: boolean }) {
  const thread = useThreadMeta(threadId);
  const agents = useAgents();
  const accounts = useAccounts();
  const { summary } = useDiffSummary(threadId, thread?.projectId ?? "", thread?.worktree !== undefined);
  if (thread === undefined) return null;
  const turns = thread.usage?.turns ?? 0;
  const files = summary?.state === "ok" ? summary.totals.files : null;
  const account = accounts?.find((a) => a.id === thread.accountId);
  const count = (n: number, one: string, many: string) => (n === 1 ? one : fill(many, { n: String(n) }));
  const row = (key: string, icon: ReactNode, label: string, value: ReactNode) => (
    <div key={key} data-testid="thread-move-part" data-part={key} className="flex min-h-10.5 items-center gap-3 text-ui-base">
      <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center text-text-muted">
        {icon}
      </span>
      <dt className="shrink-0 text-text">{label}</dt>
      <dd className="ml-auto min-w-0 truncate text-text-muted">{value}</dd>
    </div>
  );
  return (
    <dl className="flex flex-col divide-y divide-sidebar-line rounded-lg bg-surface-2 px-3.5">
      {row("conversation", <Icon name="chat" size="sm" />, COPY.conversation, turns === 0 ? COPY.allOfIt : count(turns, COPY.turn, COPY.turns))}
      {thread.worktree === undefined
        ? row("folder", <Icon name="folder" size="sm" />, COPY.folder, cloud ? COPY.folderGoes : fill(COPY.folderStays, { name: to }))
        : [
            row("branch", <Icon name="branch" size="sm" />, COPY.branch, <span className="font-mono text-ui-sm">{thread.worktree.branch}</span>),
            files === null ? null : row("changes", <Icon name="diff" size="sm" />, COPY.changes, files === 0 ? COPY.noChanges : count(files, COPY.file, COPY.files)),
          ]}
      {account === undefined
        ? null
        : row("account", <AgentMark kind={thread.agent} className="size-4 [&_svg]:size-3.5" />, fill(COPY.account, { agent: agents.find((a) => a.id === thread.agent)?.label ?? thread.agent }), accountLabel(account))}
    </dl>
  );
}
