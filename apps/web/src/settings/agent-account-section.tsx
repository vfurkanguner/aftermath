import { API_KEY_PROVIDER_INFO, type AgentAuthSummary, type AgentCredentialState } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Section } from "@/components/ui/section";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { closeTerminal } from "@/terminal/terminal-client";
import { XtermView } from "@/terminal/xterm-view";
import { credentialErrorCopy, KeyFields, StoredKey, useAgentCredential, useKeyDraft } from "./agent-key";

/*
 * Settings › Agent account: how this host's agents authenticate. Shown in a host's own window too
 * (it is the host's setting). Two ways, both the owner's own:
 * - an API key (Anthropic, Bedrock or Vertex), sealed on the host; the form sends it once and the
 *   host never sends it back (only its provider and non-secret fields);
 * - "Sign in with your Claude account": the official Claude Code CLI's own login in a terminal on
 *   the host. Aftermath shows that terminal and whether the CLI says it is signed in; it has no
 *   login form of its own and never sees the login.
 */

const COPY = {
  title: "Agent account",
  description: "How agents on this machine sign in to Claude. Both options use your own account with Anthropic.",
  loading: "Loading…",
  keyTitle: "Use an API key",
  keyNote:
    "Your own Anthropic API key, or Amazon Bedrock or Google Vertex AI credentials. Stored on this machine only, sealed with its data key: never sent to Aftermath's servers, never shown again. Used by threads on the default agent account; accounts added in Settings › Accounts keep their own login, and a project's own API key (its Environment) wins.",
  noDataKey: "This machine has no data key, so it cannot store a key.",
  save: "Save key",
  subTitle: "Sign in with your Claude account",
  subNote:
    "Your own Claude subscription, signed in to the official Claude Code CLI on this machine through Anthropic's own sign-in. Your use stays under Anthropic's terms for your account. Aftermath shows the CLI's terminal and never sees or stores your login.",
  subOff:
    "Not offered on managed cloud hosts yet: Aftermath turns it on once Anthropic has approved it. Use an API key meanwhile, or sign in on a server of your own.",
  signIn: "Sign in with your Claude account",
  signOut: "Sign out",
  check: "Check sign-in",
  useSub: "Use my Claude account",
  closeTerminal: "Close terminal",
  terminalEnded: "The sign-in terminal ended.",
} as const;

/** One line on how the agents sign in, for this section and the Machines list. */
export const agentAuthLine = (s: AgentAuthSummary): string => {
  if (s.state === "needed") return "Agent sign-in needed";
  const how =
    s.method === "api-key"
      ? `API key${s.provider === null ? "" : ` (${API_KEY_PROVIDER_INFO[s.provider].label})`}`
      : s.method === "subscription"
        ? "Claude account"
        : "Not chosen";
  return s.state === "ready" ? `Agents use: ${how}` : `Agents use: ${how} (not checked)`;
};

const subscriptionCopy = (status: AgentCredentialState["subscriptionStatus"]): string =>
  status === "ok" ? "Signed in" : status === "needs-login" ? "Not signed in" : "Not checked yet";

export function AgentAccountSection() {
  const { state, error, setError, busy, setBusy, run } = useAgentCredential();
  const draft = useKeyDraft();
  const [editing, setEditing] = useState(false);
  const [terminalId, setTerminalId] = useState<string | null>(null);
  const [terminalEnded, setTerminalEnded] = useState(false);

  const saveKey = async (): Promise<void> => {
    if ((await run((c) => c.SetAgentApiKey({ provider: draft.provider, fields: draft.fields }))) === null) return;
    draft.clear();
    setEditing(false);
  };

  const openTerminal = async (action: "login" | "logout"): Promise<void> => {
    setBusy(true);
    setError(null);
    setTerminalEnded(false);
    const r = await call((c) => c.OpenAgentSignInTerminal({ action, cols: 100, rows: 24 }));
    setBusy(false);
    if (r.ok) setTerminalId(r.value.terminalId);
    else setError(credentialErrorCopy(r.error));
  };

  const terminalDone = (): void => {
    setTerminalEnded(true);
    // The CLI's own answer decides: ask its `auth status` again.
    void run((c) => c.CheckAgentSignIn({}));
  };

  if (state === null)
    return (
      <Section data-testid="settings-agent-account" title={COPY.title} description={COPY.description}>
        <p className="px-4 py-3 text-ui-sm text-text-muted">{error ?? COPY.loading}</p>
      </Section>
    );

  const keyStored = state.provider !== null;
  const showForm = state.canStoreKey && (!keyStored || editing);
  const summary = state.summary;

  return (
    <Section
      data-testid="settings-agent-account"
      data-method={state.method ?? "none"}
      data-state={summary.state}
      title={COPY.title}
      description={COPY.description}
      grouped={false}
    >
      <div className="flex flex-col gap-3">
        <div
          data-testid="agent-account-status"
          data-state={summary.state}
          className={cn(
            "rounded-lg border px-3 py-2 text-ui-sm",
            summary.state === "needed" ? "border-status-danger/40 bg-status-danger-bg text-status-danger" : "border-border bg-surface text-text",
          )}
        >
          <span className="font-medium">{agentAuthLine(summary)}</span>
          {summary.fix === null ? null : <span className="block text-text-muted">{summary.fix}</span>}
        </div>
        {error === null ? null : (
          <p data-testid="agent-account-error" role="alert" className="text-ui-sm text-status-danger">
            {error}
          </p>
        )}

        <div data-testid="agent-account-key" data-active={state.method === "api-key"} className="flex flex-col gap-2 rounded-xl border border-border bg-surface p-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-ui-base font-medium">{COPY.keyTitle}</h3>
            {state.method === "api-key" ? <span className="text-ui-xs text-text-muted">In use</span> : null}
          </div>
          <p className="text-ui-sm text-text-muted">{COPY.keyNote}</p>
          {!state.canStoreKey ? <p className="text-ui-sm text-status-danger">{COPY.noDataKey}</p> : null}
          {keyStored && !editing ? <StoredKey state={state} busy={busy} run={run} onReplace={() => setEditing(true)} /> : null}
          {showForm ? (
            <form
              data-testid="agent-key-form"
              className="flex flex-col gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (draft.complete && !busy) void saveKey();
              }}
            >
              <KeyFields draft={draft} />
              <div className="flex gap-2">
                <Button data-testid="agent-key-save" type="submit" size="sm" disabled={!draft.complete || busy}>
                  {COPY.save}
                </Button>
                {editing ? (
                  <Button type="button" size="sm" variant="secondary" onClick={() => setEditing(false)}>
                    Cancel
                  </Button>
                ) : null}
              </div>
            </form>
          ) : null}
        </div>

        <div
          data-testid="agent-account-subscription"
          data-allowed={state.subscriptionAllowed}
          data-active={state.method === "subscription"}
          className="flex flex-col gap-2 rounded-xl border border-border bg-surface p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-ui-base font-medium">{COPY.subTitle}</h3>
            {state.method === "subscription" ? <span className="text-ui-xs text-text-muted">In use</span> : null}
          </div>
          <p className="text-ui-sm text-text-muted">{COPY.subNote}</p>
          {!state.subscriptionAllowed ? (
            <p data-testid="agent-subscription-off" className="text-ui-sm text-text-muted">
              {COPY.subOff}
            </p>
          ) : (
            <>
              <p data-testid="agent-subscription-status" data-status={state.subscriptionStatus} className="text-ui-sm">
                {subscriptionCopy(state.subscriptionStatus)}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button data-testid="agent-subscription-sign-in" size="sm" disabled={busy || terminalId !== null} onClick={() => void openTerminal("login")}>
                  {COPY.signIn}
                </Button>
                <Button data-testid="agent-subscription-check" size="sm" variant="secondary" disabled={busy} onClick={() => void run((c) => c.CheckAgentSignIn({}))}>
                  {COPY.check}
                </Button>
                {state.method === "subscription" ? null : (
                  <Button data-testid="agent-subscription-use" size="sm" variant="secondary" disabled={busy} onClick={() => void run((c) => c.SetAgentAuthMethod({ method: "subscription" }))}>
                    {COPY.useSub}
                  </Button>
                )}
                {state.subscriptionStatus === "ok" ? (
                  <Button data-testid="agent-subscription-sign-out" size="sm" variant="danger" disabled={busy || terminalId !== null} onClick={() => void openTerminal("logout")}>
                    {COPY.signOut}
                  </Button>
                ) : null}
              </div>
              {terminalId === null ? null : (
                <div data-testid="agent-sign-in-terminal" data-terminal-id={terminalId} data-ended={terminalEnded} className="flex flex-col gap-2">
                  <div className="h-72 overflow-hidden rounded-lg bg-terminal-bg py-1 pl-2">
                    <XtermView terminalId={terminalId} onExit={terminalDone} onGone={terminalDone} />
                  </div>
                  <div className="flex items-center gap-3">
                    {terminalEnded ? <span className="text-ui-sm text-text-muted">{COPY.terminalEnded}</span> : null}
                    <Button
                      data-testid="agent-sign-in-terminal-close"
                      size="sm"
                      variant="secondary"
                      onClick={() => {
                        closeTerminal(terminalId);
                        setTerminalId(null);
                        setTerminalEnded(false);
                      }}
                    >
                      {COPY.closeTerminal}
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </Section>
  );
}
