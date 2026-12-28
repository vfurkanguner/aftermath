import type { RemoteSignIn, SignInAgent } from "@aftermath/contracts";
import { useEffect, useRef, useState } from "react";
import { call } from "@/data/connection";

/*
 * AFT-645: one agent's own login running on another of the owner's machines (Claude Code `claude
 * auth login`, Codex `codex login --device-auth`, Antigravity `agy login --no-browser`), started
 * from here and read until it ends. The credentials stay there.
 */

const POLL_MS = 1000;
/** A machine not heard from this long, while its login runs, ends the dialog; a shorter gap is a tunnel blip. */
const OFFLINE_MAX_MS = 2 * 60_000;

/** Whether an answer only says the machine was not reached (the login may still run there), `since` when. */
export const isBlip = (s: Pick<RemoteSignIn, "state" | "failure">, since: number, now: number): boolean =>
  s.state === "failed" && s.failure === "offline" && now - since < OFFLINE_MAX_MS;

export interface AgentSignInTarget {
  readonly hostId: string;
  readonly machine: string;
  readonly agent: SignInAgent;
  /** The chat to move there: its account is signed in, not the default one. */
  readonly threadId?: string;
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
    /** When the machine last answered. */
    let heard = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const apply = (s: RemoteSignIn) => {
      if (!alive) return;
      setState(s);
      if (s.state === "done") doneRef.current?.();
      else if (s.state !== "failed") timer = setTimeout(poll, POLL_MS);
    };
    const poll = () => {
      void call((c) => c.GetAgentSignIn({ hostId: target.hostId, signInId: latest })).then((r) => {
        if (r.ok && !isBlip(r.value, heard, Date.now())) {
          heard = Date.now();
          apply(r.value);
        } else if (alive) timer = setTimeout(poll, POLL_MS);
      });
    };
    void call((c) => c.StartAgentSignIn({ hostId: target.hostId, agent: target.agent, ...(target.threadId === undefined ? {} : { threadId: target.threadId }) })).then((r) => {
      if (!alive) return;
      if (!r.ok) return setState({ id: "", agent: target.agent, state: "failed", url: null, deviceCode: null, failure: "offline", detail: null });
      latest = r.value.id;
      heard = Date.now();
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
      // Not reached: the login still runs there, so the code can be sent again.
      if (r.ok && r.value.failure !== "offline") {
        setState(r.value);
        sent?.();
      } else setSendFailed(true);
    });
  };
  return { state, sending, sendFailed, send, retry: () => setAttempt((n) => n + 1) };
}
