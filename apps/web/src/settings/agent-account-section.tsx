import {
  API_KEY_PROVIDER_INFO,
  API_KEY_PROVIDERS,
  type AgentAuthSummary,
  type AgentCredentialState,
  type ApiKeyProvider,
} from "@aftermath/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Section } from "@/components/ui/section";
import { Textarea } from "@/components/ui/textarea";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { closeTerminal } from "@/terminal/terminal-client";
import { XtermView } from "@/terminal/xterm-view";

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
  replace: "Replace key",
  test: "Test",
  remove: "Remove key",
  useKey: "Use the API key",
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

const ERROR_COPY: Record<string, string> = {
  db: "The machine could not save that. Try again.",
  invalid: "Check the field",
  unavailable: "This machine cannot store a key (it has no data key).",
  "not-allowed": "Claude sign-in is not offered on this machine.",
  "no-key": "Save a key first.",
  Disconnected: "Not connected to the machine.",
};

const errorCopy = (error: unknown): string => {
  const e = error as { _tag?: string; reason?: string; detail?: string } | null;
  if (e?._tag === "AgentCredentialFailed" && e.reason !== undefined) {
    if (e.reason === "invalid" && e.detail !== undefined) return `${ERROR_COPY.invalid}: ${fieldLabel(e.detail)}`;
    return ERROR_COPY[e.reason] ?? "That did not work.";
  }
  if (e?._tag === "TerminalUnavailable") return "The CLI's terminal could not start on this machine.";
  return ERROR_COPY[e?._tag ?? ""] ?? "That did not work.";
};

const fieldLabel = (name: string): string => {
  for (const p of API_KEY_PROVIDERS) {
    const f = API_KEY_PROVIDER_INFO[p].fields.find((x) => x.name === name);
    if (f !== undefined) return f.label;
  }
  return name;
};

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
  const [state, setState] = useState<AgentCredentialState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [provider, setProvider] = useState<ApiKeyProvider>("anthropic");
  const [fields, setFields] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState(false);
  const [terminalId, setTerminalId] = useState<string | null>(null);
  const [terminalEnded, setTerminalEnded] = useState(false);
  const live = useRef(true);

  useEffect(() => {
    live.current = true;
    void call((c) => c.GetAgentCredential({})).then((r) => {
      if (!live.current) return;
      if (r.ok) {
        setState(r.value);
        if (r.value.provider !== null) setProvider(r.value.provider);
      } else setError(errorCopy(r.error));
    });
    return () => {
      live.current = false;
    };
  }, []);

  const run = useCallback(async (f: Parameters<typeof call<AgentCredentialState, unknown>>[0]): Promise<boolean> => {
    setBusy(true);
    setError(null);
    const r = await call(f);
    if (!live.current) return false;
    setBusy(false);
    if (r.ok) {
      setState(r.value);
      return true;
    }
    setError(errorCopy(r.error));
    return false;
  }, []);

  const saveKey = async (): Promise<void> => {
    const ok = await run((c) => c.SetAgentApiKey({ provider, fields }));
    if (ok) {
      // The form forgets what was typed: the host keeps the key, the window does not.
      setFields({});
      setEditing(false);
    }
  };

  const openTerminal = async (action: "login" | "logout"): Promise<void> => {
    setBusy(true);
    setError(null);
    setTerminalEnded(false);
    const r = await call((c) => c.OpenAgentSignInTerminal({ action, cols: 100, rows: 24 }));
    if (!live.current) return;
    setBusy(false);
    if (r.ok) setTerminalId(r.value.terminalId);
    else setError(errorCopy(r.error));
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

  const info = API_KEY_PROVIDER_INFO[provider];
  const keyStored = state.provider !== null;
  const showForm = state.canStoreKey && (!keyStored || editing);
  const complete = info.fields.every((f) => f.optional === true || (fields[f.name] ?? "").trim() !== "");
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
          {keyStored && !editing ? (
            <div className="flex flex-col gap-2">
              <p data-testid="agent-key-stored" className="text-ui-sm">
                {API_KEY_PROVIDER_INFO[state.provider ?? "anthropic"].label} saved
                {Object.entries(state.details).map(([k, v]) => ` · ${fieldLabel(k)} ${v}`).join("")}
              </p>
              {state.lastTest === null ? null : (
                <p data-testid="agent-key-test" data-ok={state.lastTest.ok} className={cn("text-ui-sm", state.lastTest.ok ? "text-status-success" : "text-status-danger")}>
                  {state.lastTest.message}
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                <Button data-testid="agent-key-test-button" size="sm" variant="secondary" disabled={busy} onClick={() => void run((c) => c.TestAgentApiKey({}))}>
                  {COPY.test}
                </Button>
                {state.method === "api-key" ? null : (
                  <Button data-testid="agent-key-use" size="sm" disabled={busy} onClick={() => void run((c) => c.SetAgentAuthMethod({ method: "api-key" }))}>
                    {COPY.useKey}
                  </Button>
                )}
                <Button data-testid="agent-key-replace" size="sm" variant="secondary" disabled={busy} onClick={() => setEditing(true)}>
                  {COPY.replace}
                </Button>
                <Button data-testid="agent-key-remove" size="sm" variant="danger" disabled={busy} onClick={() => void run((c) => c.ClearAgentApiKey({}))}>
                  {COPY.remove}
                </Button>
              </div>
            </div>
          ) : null}
          {showForm ? (
            <form
              data-testid="agent-key-form"
              className="flex flex-col gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (complete && !busy) void saveKey();
              }}
            >
              <div role="radiogroup" aria-label="Provider" className="flex flex-wrap gap-1">
                {API_KEY_PROVIDERS.map((p) => (
                  <Button
                    key={p}
                    type="button"
                    role="radio"
                    aria-checked={provider === p}
                    data-testid={`agent-key-provider-${p}`}
                    size="xs"
                    variant={provider === p ? "default" : "secondary"}
                    onClick={() => {
                      setProvider(p);
                      setFields({});
                    }}
                  >
                    {API_KEY_PROVIDER_INFO[p].label}
                  </Button>
                ))}
              </div>
              {info.fields.map((f) => (
                <label key={f.name} className="flex flex-col gap-1 text-ui-sm">
                  <span className="text-text-muted">
                    {f.label}
                    {f.optional === true ? " (optional)" : ""}
                  </span>
                  {f.multiline === true ? (
                    <Textarea
                      data-testid={`agent-key-field-${f.name}`}
                      value={fields[f.name] ?? ""}
                      spellCheck={false}
                      autoComplete="off"
                      rows={4}
                      onChange={(e) => setFields((x) => ({ ...x, [f.name]: e.target.value }))}
                    />
                  ) : (
                    <Input
                      data-testid={`agent-key-field-${f.name}`}
                      type={f.secret ? "password" : "text"}
                      value={fields[f.name] ?? ""}
                      placeholder={f.placeholder}
                      spellCheck={false}
                      autoComplete="off"
                      onChange={(e) => setFields((x) => ({ ...x, [f.name]: e.target.value }))}
                    />
                  )}
                </label>
              ))}
              <div className="flex gap-2">
                <Button data-testid="agent-key-save" type="submit" size="sm" disabled={!complete || busy}>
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
