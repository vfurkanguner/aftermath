import type { RemoteSignIn, SignInAgent } from "@aftermath/contracts";
import { useEffect, useRef, useState } from "react";
import { call } from "@/data/connection";

/*
 * AFT-645: one agent's own login running on another of the owner's machines (Claude Code `claude
 * auth login`, Codex `codex login --device-auth`, Antigravity `agy login --no-browser`), started
 * from here and read until it ends. The credentials stay there.
 */

const POLL_MS = 1000;

export interface AgentSignInTarget {
  readonly hostId: string;
  readonly machine: string;
  readonly agent: SignInAgent;
}

export interface AgentSignIn {
  /** Null while it starts. */
  readonly state: RemoteSignIn | null;
  readonly sending: boolean;
  readonly sendFailed: boolean;
  /** Hands over the code the page gave; `sent` runs once it was taken. */
  readonly send: (code: string, sent?: () => void) => void;
  /** Starts it again after it failed. */
  readonly retry: () => void;
}

/** Runs while `target` is not null; `onDone` is called once when the agent is signed in there. */
export function useAgentSignIn(target: AgentSignInTarget | null, onDone?: () => void): AgentSignIn {
  const [state, setState] = useState<RemoteSignIn | null>(null);
  const [sending, setSending] = useState(false);
  const [sendFailed, setSendFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(() => {
    setState(null);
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
        else if (alive) timer = setTimeout(poll, POLL_MS);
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

  const send = (code: string, sent?: () => void) => {
    if (target === null || state === null || code.trim() === "") return;
    setSending(true);
    setSendFailed(false);
    void call((c) => c.SendAgentSignInCode({ hostId: target.hostId, signInId: state.id, code: code.trim() })).then((r) => {
      setSending(false);
      if (r.ok) {
        setState(r.value);
        sent?.();
      } else setSendFailed(true);
    });
  };
  return { state, sending, sendFailed, send, retry: () => setAttempt((n) => n + 1) };
}
