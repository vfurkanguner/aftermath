import { API_KEY_PROVIDER_INFO, API_KEY_PROVIDERS, type AgentCredentialState, type ApiKeyProvider } from "@aftermath/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";

/*
 * A Claude account's API key (Anthropic, Amazon Bedrock or Google Vertex AI), as the sign-in dialog
 * and a host's own Agent account page both show it. Sealed on the machine: the form sends it once
 * and the machine never sends it back (only its provider and non-secret fields).
 */

const ERROR_COPY: Record<string, string> = {
  db: "The machine could not save that. Try again.",
  invalid: "Check the field",
  unavailable: "This machine cannot store a key (it has no data key).",
  "not-allowed": "Claude sign-in is not offered on this machine.",
  "no-key": "Save a key first.",
  "no-account": "This account was removed.",
  Disconnected: "Not connected to the machine.",
};

export const fieldLabel = (name: string): string => {
  for (const p of API_KEY_PROVIDERS) {
    const f = API_KEY_PROVIDER_INFO[p].fields.find((x) => x.name === name);
    if (f !== undefined) return f.label;
  }
  return name;
};

export const credentialErrorCopy = (error: unknown): string => {
  const e = error as { _tag?: string; reason?: string; detail?: string } | null;
  if (e?._tag === "AgentCredentialFailed" && e.reason !== undefined) {
    if (e.reason === "invalid" && e.detail !== undefined) return `${ERROR_COPY.invalid}: ${fieldLabel(e.detail)}`;
    return ERROR_COPY[e.reason] ?? "That did not work.";
  }
  if (e?._tag === "TerminalUnavailable") return "The CLI's terminal could not start on this machine.";
  return ERROR_COPY[e?._tag ?? ""] ?? "That did not work.";
};

type CredentialCall = Parameters<typeof call<AgentCredentialState, unknown>>[0];

/** One account's stored sign-in (`undefined`: the machine's default account), read once and after each change. */
export function useAgentCredential(accountId?: string) {
  const [state, setState] = useState<AgentCredentialState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const live = useRef(true);
  const run = useCallback(async (f: CredentialCall): Promise<AgentCredentialState | null> => {
    setBusy(true);
    setError(null);
    const r = await call(f);
    if (!live.current) return null;
    setBusy(false);
    if (!r.ok) {
      setError(credentialErrorCopy(r.error));
      return null;
    }
    setState(r.value);
    return r.value;
  }, []);
  useEffect(() => {
    live.current = true;
    void run((c) => c.GetAgentCredential(accountId === undefined ? {} : { accountId }));
    return () => {
      live.current = false;
    };
  }, [accountId, run]);
  return { state, error, setError, busy, setBusy, run };
}

/** What the owner is typing: forgotten once sent (the machine keeps the key, the window does not). */
export function useKeyDraft() {
  const [provider, setProvider] = useState<ApiKeyProvider>("anthropic");
  const [fields, setFields] = useState<Readonly<Record<string, string>>>({});
  const complete = API_KEY_PROVIDER_INFO[provider].fields.every((f) => f.optional === true || (fields[f.name] ?? "").trim() !== "");
  return {
    provider,
    fields,
    complete,
    pick: (p: ApiKeyProvider): void => {
      setProvider(p);
      setFields({});
    },
    set: (name: string, value: string): void => setFields((x) => ({ ...x, [name]: value })),
    clear: (): void => setFields({}),
  };
}

/** Whose key it is, then that provider's fields. */
export function KeyFields({ draft }: { readonly draft: ReturnType<typeof useKeyDraft> }) {
  return (
    <>
      <SegmentedControl aria-label="Provider" value={draft.provider} onValueChange={(p) => draft.pick(p as ApiKeyProvider)} className="w-full">
        {API_KEY_PROVIDERS.map((p) => (
          <SegmentedControlItem key={p} value={p} data-testid={`agent-key-provider-${p}`} className="px-2 text-ui-sm">
            {API_KEY_PROVIDER_INFO[p].label.replace(/ API key$/, "")}
          </SegmentedControlItem>
        ))}
      </SegmentedControl>
      {API_KEY_PROVIDER_INFO[draft.provider].fields.map((f) => (
        <label key={f.name} className="flex flex-col gap-1.5 text-ui-sm font-medium text-text">
          <span>
            {f.label}
            {f.optional === true ? <span className="font-normal text-text-muted"> (optional)</span> : null}
          </span>
          {f.multiline === true ? (
            <Textarea
              data-testid={`agent-key-field-${f.name}`}
              value={draft.fields[f.name] ?? ""}
              spellCheck={false}
              autoComplete="off"
              rows={4}
              onChange={(e) => draft.set(f.name, e.target.value)}
            />
          ) : (
            <Input
              data-testid={`agent-key-field-${f.name}`}
              type={f.secret ? "password" : "text"}
              value={draft.fields[f.name] ?? ""}
              placeholder={f.placeholder}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => draft.set(f.name, e.target.value)}
            />
          )}
        </label>
      ))}
    </>
  );
}

/** A key already stored: whose it is and its non-secret fields, the last test, and what can be done with it. */
export function StoredKey({
  state,
  busy,
  run,
  accountId,
  onReplace,
}: {
  readonly state: AgentCredentialState;
  readonly busy: boolean;
  readonly run: (f: CredentialCall) => Promise<unknown>;
  readonly accountId?: string;
  readonly onReplace: () => void;
}) {
  const of = accountId === undefined ? {} : { accountId };
  return (
    <div className="flex flex-col gap-2">
      <p data-testid="agent-key-stored" className="text-ui-base text-text">
        {API_KEY_PROVIDER_INFO[state.provider ?? "anthropic"].label} saved
        {Object.entries(state.details)
          .map(([k, v]) => ` · ${fieldLabel(k)} ${v}`)
          .join("")}
      </p>
      {state.lastTest === null ? null : (
        <p data-testid="agent-key-test" data-ok={state.lastTest.ok} className={cn("text-ui-sm", state.lastTest.ok ? "text-status-success" : "text-status-danger")}>
          {state.lastTest.message}
        </p>
      )}
      <div className="flex flex-wrap gap-2 pt-1">
        <Button data-testid="agent-key-test-button" size="sm" variant="secondary" disabled={busy} onClick={() => void run((c) => c.TestAgentApiKey(of))}>
          Test
        </Button>
        {state.method === "api-key" ? null : (
          <Button data-testid="agent-key-use" size="sm" disabled={busy} onClick={() => void run((c) => c.SetAgentAuthMethod({ ...of, method: "api-key" }))}>
            Use the API key
          </Button>
        )}
        <Button data-testid="agent-key-replace" size="sm" variant="secondary" disabled={busy} onClick={onReplace}>
          Replace key
        </Button>
        <Button data-testid="agent-key-remove" size="sm" variant="danger" disabled={busy} onClick={() => void run((c) => c.ClearAgentApiKey(of))}>
          Remove key
        </Button>
      </div>
    </div>
  );
}
