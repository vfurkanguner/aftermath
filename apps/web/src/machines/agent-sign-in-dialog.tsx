import { type RemoteSignIn, SIGN_IN_COPY, type SignInAgent } from "@aftermath/contracts";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { call } from "@/data/connection";
import { fill } from "@/chat/thread-move";

/*
 * AFT-645: signs the agent in on another of the owner's machines (a server reached over SSH) with a
 * link, no terminal. The other machine runs the agent's own login (Claude Code `claude auth login`,
 * Codex `codex login --device-auth`); this dialog shows its link to open in the owner's browser,
 * Codex's code to enter there, and a field for the code Claude's page gives back. The credentials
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
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  // Start when opened; read it again every second until it ends.
  useEffect(() => {
    setState(null);
    setCode("");
    setCopied(false);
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
  }, [target]);

  const send = () => {
    if (target === null || state === null || code.trim() === "") return;
    setSending(true);
    void call((c) => c.SendAgentSignInCode({ hostId: target.hostId, signInId: state.id, code: code.trim() })).then((r) => {
      setSending(false);
      if (r.ok) {
        setState(r.value);
        setCode("");
      }
    });
  };

  const copyCode = (value: string) => {
    void navigator.clipboard
      ?.writeText(value)
      .then(() => setCopied(true))
      .catch(() => undefined);
  };

  const t = target ?? { agent: "claude" as const, machine: "" };
  return (
    <Dialog open={target !== null} onOpenChange={(o) => (o ? undefined : onClose())}>
      <DialogContent data-testid="agent-sign-in" data-state={state?.state ?? "starting"} data-failure={state?.failure ?? undefined} showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>{signInText(SIGN_IN_COPY.action, t)}</DialogTitle>
          <DialogDescription>
            {state === null
              ? signInText(SIGN_IN_COPY.starting, t)
              : state.state === "done"
                ? signInText(SIGN_IN_COPY.done, t)
                : state.state === "failed"
                  ? signInFailureText(state, t.machine)
                  : signInText(SIGN_IN_COPY.waiting, t)}
          </DialogDescription>
        </DialogHeader>
        {state !== null && state.state !== "done" && state.state !== "failed" && state.url !== null ? (
          <div className="flex flex-col gap-3 text-sm">
            <a data-testid="agent-sign-in-link" href={state.url} target="_blank" rel="noopener noreferrer" className="break-all text-primary underline">
              {SIGN_IN_COPY.openLink}
            </a>
            {state.deviceCode !== null ? (
              <div className="flex items-center gap-2">
                <span className="text-text-muted">{SIGN_IN_COPY.deviceCode}</span>
                <code data-testid="agent-sign-in-code" className="rounded bg-s3-fill px-2 py-1 font-mono text-base tracking-wider">
                  {state.deviceCode}
                </code>
                <Button type="button" variant="ghost" size="sm" data-testid="agent-sign-in-copy" onClick={() => copyCode(state.deviceCode!)}>
                  {copied ? "✓" : SIGN_IN_COPY.copy}
                </Button>
              </div>
            ) : null}
            {state.state === "waiting-for-code" ? (
              <form
                className="flex items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  send();
                }}
              >
                <Input data-testid="agent-sign-in-paste" aria-label={SIGN_IN_COPY.pasteLabel} placeholder={SIGN_IN_COPY.pasteLabel} value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" spellCheck={false} />
                <Button type="submit" size="sm" data-testid="agent-sign-in-submit" disabled={sending || code.trim() === ""}>
                  {SIGN_IN_COPY.submit}
                </Button>
              </form>
            ) : null}
          </div>
        ) : null}
        <DialogFooter>
          {state?.state === "failed" && terminal !== undefined ? (
            <Button
              type="button"
              variant="secondary"
              data-testid="agent-sign-in-terminal"
              onClick={() => {
                terminal();
                onClose();
              }}
            >
              {SIGN_IN_COPY.terminal}
            </Button>
          ) : null}
          <Button type="button" variant="outline" data-testid="agent-sign-in-close" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
