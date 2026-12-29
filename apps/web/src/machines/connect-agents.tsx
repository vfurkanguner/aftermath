import { HOST_GITHUB_COPY, type HostAgentSignIn, MACHINES_COPY, SIGN_IN_AGENTS, type SignInAgent } from "@aftermath/contracts";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { BrandLogo } from "@/components/brand-logo";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { signInFailureText } from "./agent-sign-in-dialog";
import { type HostGithubState, useHostGithub } from "./use-host-github";
import { type AgentSignIn, useAgentSignIn } from "./use-agent-sign-in";

/*
 * "Connect your agents": each agent signs in on the cloud host with the owner's own account, in its
 * own row. The page opens by itself; Claude and Antigravity give a code to paste here, Codex asks
 * for the code shown here.
 */

const COPY = MACHINES_COPY.cloudBuy.agents;

export interface ConnectingAgents {
  readonly rows: ReactNode;
  /** The sign-in page of the one under way; null: none. */
  readonly page: string | null;
}

export function useConnectAgents(hostId: string | null, machine: string, agents: readonly HostAgentSignIn[] | null, refresh: () => void, /** Whose sign-in is the one thing to do; null: none is. */ main: SignInAgent | null): ConnectingAgents {
  const [agent, setAgent] = useState<SignInAgent | null>(null);
  const target = useMemo(() => (hostId === null || agent === null ? null : { hostId, machine, agent }), [hostId, machine, agent]);
  const flow = useAgentSignIn(target, () => {
    refresh();
    setAgent(null);
  });
  const github = useHostGithub(agents?.some((r) => r.signedIn !== null) === true ? hostId : null);
  // The page opens once by itself; the owner can open it again.
  const url = flow.state?.state === "failed" || flow.state?.state === "done" ? null : (flow.state?.url ?? null);
  const opened = useRef<string | null>(null);
  useEffect(() => {
    if (url === null || opened.current === url) return;
    opened.current = url;
    window.open(url, "_blank", "noopener,noreferrer");
  }, [url]);
  const signedIn = (a: SignInAgent) => agents?.find((r) => r.agent === a)?.signedIn === true;
  const rows = (
    <ul data-testid="cloud-agents" className="flex flex-col divide-y divide-sidebar-line rounded-card shadow-hairline">
      {SIGN_IN_AGENTS.map((a) => (
        <AgentRow
          key={a}
          agent={a}
          machine={machine}
          connected={signedIn(a)}
          flow={agent === a ? flow : null}
          main={agent === null && a === main}
          onSignIn={() => setAgent(a)}
        />
      ))}
      <GithubRow github={github} />
    </ul>
  );
  return { rows, page: url };
}

/** This Mac's GitHub sign-in, for the host's own git: one press. Not there on a host that can't have it. */
function GithubRow({ github }: { readonly github: HostGithubState }) {
  const copy = HOST_GITHUB_COPY;
  const { now, busy } = github;
  if (now === null || now.state === "unavailable") return null;
  const connected = now.state === "connected";
  return (
    <li data-testid="cloud-github" data-state={busy ? "busy" : now.state} className="flex flex-col gap-2.5 px-4 py-3.25">
      <span className="flex items-center gap-3">
        <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-md bg-s3-fill">
          <BrandLogo id="github" size="md" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-ui-base font-semibold text-text">{copy.label}</span>
          <span role={busy ? "status" : undefined} className="truncate text-ui-sm text-text-muted">
            {busy ? copy.connecting : connected && now.account !== null ? copy.account.replace("{account}", now.account) : copy.note}
          </span>
        </span>
        {busy ? (
          <span aria-hidden="true" className="cloud-spin" />
        ) : connected ? (
          <span className="flex items-center gap-1.5 text-ui-sm text-status-success">
            <Icon name="success" size="sm" />
            {copy.connected}
          </span>
        ) : (
          <Button type="button" size="compact" variant="chip" className="px-3 font-semibold" data-testid="cloud-github-connect" aria-label={`${copy.connect}: ${copy.label}`} onClick={github.connect}>
            {copy.connect}
          </Button>
        )}
      </span>
      {now.failure === undefined || busy ? null : (
        <span role="alert" data-testid="cloud-github-error" className="pl-11 text-ui-sm text-status-danger">
          {copy.failures[now.failure]}
        </span>
      )}
    </li>
  );
}

function AgentRow({
  agent,
  machine,
  connected,
  flow,
  main,
  onSignIn,
}: {
  readonly agent: SignInAgent;
  readonly machine: string;
  readonly connected: boolean;
  /** Its sign-in under way; null: none. */
  readonly flow: AgentSignIn | null;
  readonly main: boolean;
  readonly onSignIn: () => void;
}) {
  const [code, setCode] = useState("");
  const s = flow?.state ?? null;
  const busy = flow !== null && s?.state !== "failed";
  const failed = s?.state === "failed" ? signInFailureText(s, machine) : flow?.sendFailed === true ? MACHINES_COPY.package.failed : null;
  const pastes = s?.state === "waiting-for-code";
  const url = busy ? (s?.url ?? null) : null;
  const line = !busy ? COPY.with[agent] : pastes ? COPY.paste : s?.deviceCode != null ? COPY.device : url !== null ? COPY.finishing : COPY.starting;
  const [before, after] = line.split("{page}");
  return (
    <li data-testid="cloud-agent" data-agent={agent} data-state={connected ? "connected" : (s?.state ?? (busy ? "starting" : "signed-out"))} className="flex flex-col gap-2.5 px-4 py-3.25">
      <span className="flex items-center gap-3">
        <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-md bg-s3-fill">
          <AgentLogoMark agent={agent} size="md" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="text-ui-base font-semibold text-text">{COPY.labels[agent]}</span>
          <span role={busy ? "status" : undefined} className="truncate text-ui-sm text-text-muted">
            {before}
            {after === undefined ? null : url === null ? (
              COPY.page
            ) : (
              <button
                type="button"
                data-testid="cloud-agent-page"
                className="rounded-xs text-text underline decoration-text/30 underline-offset-3 outline-none hover:decoration-text focus-visible:ring-1 focus-visible:ring-ring"
                onClick={() => window.open(url, "_blank", "noopener,noreferrer")}
              >
                {COPY.page}
              </button>
            )}
            {after}
          </span>
        </span>
        {busy ? (
          <span aria-hidden="true" className="cloud-spin" />
        ) : connected ? (
          <span className="flex items-center gap-1.5 text-ui-sm text-status-success">
            <Icon name="success" size="sm" />
            {COPY.connected}
          </span>
        ) : (
          <Button type="button" size="compact" variant={main ? "primary" : "chip"} className="px-3 font-semibold" data-testid="cloud-agent-sign-in" aria-label={`${COPY.signIn}: ${COPY.labels[agent]}`} onClick={flow === null ? onSignIn : flow.retry}>
            {flow === null ? COPY.signIn : MACHINES_COPY.cloud.retry}
          </Button>
        )}
      </span>
      {pastes ? (
        <form
          className="flex gap-2 pl-11"
          onSubmit={(e) => {
            e.preventDefault();
            flow!.send(code, () => setCode(""));
          }}
        >
          <Input data-testid="cloud-agent-code" autoFocus aria-label={COPY.pasteLabel} placeholder={COPY.pasteLabel} className="h-8.5" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" spellCheck={false} />
          <Button type="submit" size="sm" className="h-8.5 font-semibold" data-testid="cloud-agent-connect" disabled={code.trim() === "" || flow!.sending}>
            {COPY.connect}
          </Button>
        </form>
      ) : null}
      {busy && s?.deviceCode != null ? (
        <span className="ml-11 flex h-11 items-center justify-center rounded-md bg-s3-fill font-mono text-ui-lg font-semibold tracking-widest text-text select-text" data-testid="cloud-agent-device-code">
          {s.deviceCode}
        </span>
      ) : null}
      {failed === null ? null : (
        <span role="alert" data-testid="cloud-agent-error" className="pl-11 text-ui-sm text-status-danger">
          {failed}
        </span>
      )}
    </li>
  );
}
