import { type RemoteSignIn, SIGN_IN_COPY, type SignInAgent } from "@aftermath/contracts";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { call } from "@/data/connection";
import { fill } from "@/chat/moves";

/*
 * AFT-645: signs the agent in on another of the owner's machines (a server reached over SSH) with a
 * link, no terminal. The other machine runs the agent's own login (Claude Code `claude auth login`,
 * Codex `codex login --device-auth`, Antigravity `agy login --no-browser`); this dialog shows its link
 * to open in the owner's browser, Codex's code to enter there, and a field for the code the other
 * pages give back. The credentials
 * stay there. If the login cannot start there, the terminal (`ssh -t <alias> … login`) is the way.
 */

const POLL_MS = 1000;

export interface AgentSignInTarget {
  readonly hostId: string;
  readonly machine: string;
  readonly agent: SignInAgent;
}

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
}: {
  readonly target: AgentSignInTarget | null;
  readonly onClose: () => void;
  /** Called once when the sign-in is done there (the picker then moves the chat). */
  readonly onDone?: () => void;
  /** The fallback when the link sign-in cannot run: a terminal with the login typed. */
  readonly terminal?: () => void;
}) {
  const [state, setState] = useState<RemoteSignIn | null>(null);
  const [code, setCode] = useState("");
  const [sending, setSending] = useState(false);
  const [copied, setCopied] = useState(false);
  const [sendFailed, setSendFailed] = useState(false);
  /** Raised to start the sign-in again after it failed. */
  const [attempt, setAttempt] = useState(0);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  // Start when opened; read it again every second until it ends.
  useEffect(() => {
    setState(null);
    setCode("");
    setCopied(false);
    setSendFailed(false);
    if (target === null) return;
    let alive = true;
    let latest = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const apply = (s: RemoteSignIn) => {
      if (!alive) return;
      setState(s);
      if (s.state === "done") doneRef.current?.();
      else if (s.state !== "failed") timer = setTimeout(poll, POLL_MS);
    };
    const poll = () => {
      void call((c) => c.GetAgentSignIn({ hostId: target.hostId, signInId: latest })).then((r) => {
        if (r.ok) apply(r.value);
        else timer = setTimeout(poll, POLL_MS);
      });
    };
    void call((c) => c.StartAgentSignIn({ hostId: target.hostId, agent: target.agent })).then((r) => {
      if (!alive) return;
      if (!r.ok) return setState({ id: "", agent: target.agent, state: "failed", url: null, deviceCode: null, failure: "offline", detail: null });
      latest = r.value.id;
      apply(r.value);
    });
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [target, attempt]);

  const send = () => {
    if (target === null || state === null || code.trim() === "") return;
    setSending(true);
    setSendFailed(false);
    void call((c) => c.SendAgentSignInCode({ hostId: target.hostId, signInId: state.id, code: code.trim() })).then((r) => {
      setSending(false);
      if (r.ok) {
        setState(r.value);
        setCode("");
      } else setSendFailed(true);
    });
  };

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
        {sendFailed ? (
          <p role="alert" data-testid="agent-sign-in-send-error" className="text-ui-sm text-status-danger">
            {SIGN_IN_COPY.sendFailed}
          </p>
        ) : null}
        <DialogFooter>
          {state?.state === "failed" && terminal !== undefined ? (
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
            <Button type="button" size="sm" data-testid="agent-sign-in-retry" onClick={() => setAttempt((n) => n + 1)}>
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
