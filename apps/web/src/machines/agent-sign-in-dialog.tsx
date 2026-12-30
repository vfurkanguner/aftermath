import { type RemoteSignIn, SIGN_IN_COPY } from "@aftermath/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { fill } from "@/chat/moves";
import { type AgentSignInTarget, terminalSignsIn, useAgentSignIn } from "./use-agent-sign-in";

/*
 * AFT-645: signs the agent in on another of the owner's machines (a server reached over SSH) with a
 * link, no terminal. The other machine runs the agent's own login (Claude Code `claude auth login`,
 * Codex `codex login --device-auth`, Antigravity `agy login --no-browser`); this dialog shows its link
 * to open in the owner's browser, Codex's code to enter there, and a field for the code the other
 * pages give back. The credentials
 * stay there. If the login cannot start there, the terminal (`ssh -t <alias> … login`) is the way,
 * for an account that login reaches (`terminalSignsIn`).
 */

export type { AgentSignInTarget };

/** `{agent}`, `{machine}` filled; for the note beside the picker and the dialog's title. */
export const signInText = (template: string, t: Pick<AgentSignInTarget, "agent" | "machine">, extra: Record<string, string> = {}): string =>
  fill(template, { agent: SIGN_IN_COPY.agentLabel[t.agent], machine: t.machine, ...extra });

/** What a failed sign-in says, its install hint for a CLI that is missing. */
export const signInFailureText = (s: Pick<RemoteSignIn, "failure" | "detail" | "agent">, machine: string): string => {
  const t = { agent: s.agent, machine };
  if (s.failure === null) return "";
  const base = signInText(SIGN_IN_COPY.failures[s.failure], t);
  if (s.failure === "cli-missing") return `${base} ${signInText(SIGN_IN_COPY.installHint, t, { command: SIGN_IN_COPY.install[s.agent] })}`;
  return s.detail === null ? base : `${base} ${s.detail}`;
};

export function AgentSignInDialog({
  target,
  onClose,
  onDone,
  terminal,
  command,
}: {
  readonly target: AgentSignInTarget | null;
  readonly onClose: () => void;
  /** Called once when the sign-in is done there (the picker then moves the chat). */
  readonly onDone?: (done: RemoteSignIn) => void;
  /** The fallback when the link sign-in cannot run: a terminal with the login typed. */
  readonly terminal?: () => void;
  /** Where no terminal can open (Settings): the login's command, to copy into one. */
  readonly command?: string;
}) {
  const { state, sending, sendFailed, send: sendCode, retry } = useAgentSignIn(target, onDone);
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    setCode("");
    setCopied(false);
  }, [target]);
  const send = () => sendCode(code, () => setCode(""));

  const copyCode = (value: string) => {
    void navigator.clipboard
      ?.writeText(value)
      .then(() => setCopied(true))
      .catch(() => undefined);
  };

  const t = target ?? { agent: "claude" as const, machine: "" };
  const signing = state !== null && state.state !== "done" && state.state !== "failed" && state.url !== null;
  const pastes = state?.state === "waiting-for-code";
  return (
    <Dialog open={target !== null} onOpenChange={(o) => (o ? undefined : onClose())}>
      <DialogContent data-testid="agent-sign-in" data-state={state?.state ?? "starting"} data-failure={state?.failure ?? undefined} showCloseButton={false} className="sm:max-w-110">
        <DialogHeader className="flex-row items-center gap-3">
          <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-surface-2">
            <AgentLogoMark agent={t.agent} />
          </span>
          <span className="flex min-w-0 flex-col gap-0.5">
            <DialogTitle>{signInText(SIGN_IN_COPY.title, t)}</DialogTitle>
            <DialogDescription>{signInText(SIGN_IN_COPY.on, t)}</DialogDescription>
          </span>
        </DialogHeader>
        {signing ? (
          <ol className="flex flex-col gap-4 text-ui-base text-text">
            <Step n={1} text={SIGN_IN_COPY.step1}>
              <Button asChild variant="chip" size="sm">
                <a data-testid="agent-sign-in-link" href={state.url!} target="_blank" rel="noopener noreferrer">
                  <Icon name="external" size="sm" />
                  {SIGN_IN_COPY.openLink}
                </a>
              </Button>
            </Step>
            {state.deviceCode === null ? null : (
              <Step n={2} text={SIGN_IN_COPY.step2Device}>
                <span className="flex items-center gap-2">
                  <code data-testid="agent-sign-in-code" className="rounded-lg bg-surface-2 px-3 py-1.5 font-mono text-ui-md tracking-wider">
                    {state.deviceCode}
                  </code>
                  <Button type="button" variant="quiet" size="sm" data-testid="agent-sign-in-copy" onClick={() => copyCode(state.deviceCode!)}>
                    {copied ? SIGN_IN_COPY.copied : SIGN_IN_COPY.copy}
                  </Button>
                </span>
              </Step>
            )}
            {pastes ? (
              <Step n={2} text={SIGN_IN_COPY.step2}>
                <form
                  id="agent-sign-in-form"
                  className="w-full"
                  onSubmit={(e) => {
                    e.preventDefault();
                    send();
                  }}
                >
                  <Input data-testid="agent-sign-in-paste" aria-label={SIGN_IN_COPY.pasteLabel} placeholder={SIGN_IN_COPY.pasteLabel} value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" spellCheck={false} />
                </form>
              </Step>
            ) : null}
          </ol>
        ) : null}
        {pastes && signing ? null : (
          <p role={state?.state === "failed" ? "alert" : "status"} data-testid="agent-sign-in-status" className={state?.state === "failed" ? "text-ui-base text-status-danger" : "text-ui-base text-text-muted"}>
            {state === null
              ? signInText(SIGN_IN_COPY.starting, t)
              : state.state === "done"
                ? signInText(SIGN_IN_COPY.done, t)
                : state.state === "failed"
                  ? signInFailureText(state, t.machine)
                  : signInText(SIGN_IN_COPY.waiting, t)}
          </p>
        )}
        {terminalSignsIn(state) && terminal === undefined && command !== undefined ? (
          <div data-testid="agent-sign-in-command" className="flex flex-col gap-2 text-ui-base text-text">
            {SIGN_IN_COPY.command}
            <span className="flex items-center gap-2">
              <code className="min-w-0 flex-1 rounded-lg bg-surface-2 px-3 py-1.5 font-mono text-ui-sm break-all">{command}</code>
              <Button type="button" variant="quiet" size="sm" data-testid="agent-sign-in-command-copy" onClick={() => copyCode(command)}>
                {copied ? SIGN_IN_COPY.copied : SIGN_IN_COPY.copy}
              </Button>
            </span>
          </div>
        ) : null}
        {sendFailed ? (
          <p role="alert" data-testid="agent-sign-in-send-error" className="text-ui-sm text-status-danger">
            {SIGN_IN_COPY.sendFailed}
          </p>
        ) : null}
        <DialogFooter>
          {terminalSignsIn(state) && terminal !== undefined ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              data-testid="agent-sign-in-terminal"
              onClick={() => {
                terminal();
                onClose();
              }}
            >
              {SIGN_IN_COPY.terminal}
            </Button>
          ) : null}
          <Button type="button" variant={state?.state === "done" ? "default" : "quiet"} size="sm" data-testid="agent-sign-in-close" onClick={onClose}>
            {state?.state === "done" ? SIGN_IN_COPY.close : state?.state === "failed" ? SIGN_IN_COPY.closeFailed : SIGN_IN_COPY.cancel}
          </Button>
          {state?.state === "failed" ? (
            <Button type="button" size="sm" data-testid="agent-sign-in-retry" onClick={retry}>
              {SIGN_IN_COPY.retry}
            </Button>
          ) : null}
          {pastes ? (
            <Button type="submit" form="agent-sign-in-form" size="sm" data-testid="agent-sign-in-submit" disabled={sending || code.trim() === ""}>
              {sending ? SIGN_IN_COPY.submitting : SIGN_IN_COPY.submit}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A numbered step: what to do, and under it the control that does it. */
function Step({ n, text, children }: { readonly n: number; readonly text: string; readonly children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center rounded-full bg-surface-2 text-ui-xs font-semibold">
        {n}
      </span>
      <span className="flex min-w-0 flex-1 flex-col items-start gap-3">
        {text}
        {children}
      </span>
    </li>
  );
}
