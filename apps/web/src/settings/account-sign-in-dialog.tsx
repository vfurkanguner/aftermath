import { type Account, ACCOUNT_KIND_INFO, accountName, API_KEY_MAX, type DetectedAgent, GCP_FIELD_MAX, isMoreAgent, moreAgentAccountId } from "@aftermath/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, dialogFooterButton, DialogTitle } from "@/components/ui/dialog";
import { Icon, type IconName } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { call } from "@/data/connection";
import { openAccountTerminal } from "@/dock/panel-openers";
import { cn } from "@/lib/utils";
import { failureCopy, useAddAccount } from "./add-account";
import { credentialErrorCopy, KeyFields, StoredKey, useAgentCredential, useKeyDraft } from "./agent-key";
import { AGENT_PROVIDERS, type AgentProvider, type SignInMethodId } from "./agent-providers";

/*
 * Settings › Accounts: signing an account in, and adding one (Settings-accounts-sign-in,
 * Settings-agent-account). Pick the agent (a new account only), then how it signs in: the agent's
 * own login, which opens in a terminal and the browser, or a key typed here once and sealed on this
 * Mac. A new account is made only when its last step is confirmed.
 */

export type SignInTarget =
  | { readonly kind: "new" }
  /** `key`: straight to the account's API key. */
  | { readonly kind: "account"; readonly account: Account; readonly step?: "key" };

type Step = "agent" | "method" | "key";

const METHOD_ICON: Record<SignInMethodId, IconName> = { subscription: "web", code: "terminal", "api-key": "key", vertex: "key" };

function Choice({
  testId,
  selected,
  icon,
  title,
  meta,
  onSelect,
}: {
  readonly testId: string;
  readonly selected: boolean;
  readonly icon: ReactNode;
  readonly title: string;
  readonly meta: string;
  readonly onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      data-testid={testId}
      onClick={onSelect}
      className={cn(
        "flex w-full items-center gap-3 rounded-xl border p-3.5 text-left outline-none transition-colors duration-(--motion-fast) ease-(--motion-easing) focus-visible:ring-3 focus-visible:ring-ring/50",
        selected ? "border-text" : "border-sidebar-line hover:bg-s3-fill",
      )}
    >
      {icon}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-ui-md font-semibold text-text">{title}</span>
        <span className="text-ui-sm text-text-muted">{meta}</span>
      </span>
      <span aria-hidden="true" className={cn("size-4 shrink-0 rounded-full", selected ? "border-5 border-text" : "border border-control-ring")} />
    </button>
  );
}

/** One labelled field of a Codex or Antigravity key. */
function KeyInput({ label, testId, ...props }: { readonly label: string; readonly testId: string } & Omit<React.ComponentProps<typeof Input>, "id">) {
  return (
    <label className="flex flex-col gap-1.5 text-ui-sm font-medium text-text">
      <span>{label}</span>
      <Input data-testid={testId} autoComplete="off" spellCheck={false} {...props} />
    </label>
  );
}

export function AccountSignInDialog({
  target,
  accounts,
  found,
  onClose,
}: {
  readonly target: SignInTarget;
  /** The agents this Mac has. */
  readonly found: ReadonlyArray<DetectedAgent>;
  readonly accounts: ReadonlyArray<Account>;
  readonly onClose: () => void;
}) {
  // A new account, once a step has made it: trying that step again signs in the same one.
  const [made, setMade] = useState<Account | null>(null);
  const account = target.kind === "account" ? target.account : made;
  const [step, setStep] = useState<Step>(target.kind === "new" ? "agent" : (target.step ?? "method"));
  const [provider, setProvider] = useState<AgentProvider>(() => AGENT_PROVIDERS.find((p) => p.kind === (account?.kind ?? "claude")) ?? AGENT_PROVIDERS[0]!);
  const kind = provider.kind ?? "claude";
  // Straight to the key: the first method that takes one.
  const [method, setMethod] = useState<SignInMethodId>(
    () => (target.kind === "account" && target.step === "key" ? provider.methods.find((m) => m.id === "api-key")?.id : undefined) ?? provider.methods[0]!.id,
  );
  const [showMore, setShowMore] = useState(false);
  // One login per CLI: a further agent's account is always its seeded one, never a new one.
  const missing = isMoreAgent(kind) && found.find((d) => d.id === kind)?.found !== true;
  const installUrl = ACCOUNT_KIND_INFO[kind].installUrl;
  const adder = useAddAccount(kind, accounts);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** The account being signed in: the given one, or the new one, made now. */
  const ensure = async (): Promise<Account | null> => {
    if (account !== null) return account;
    const created = await adder.create();
    setMade(created);
    return created;
  };

  const next = async (): Promise<void> => {
    if (step === "agent") return setStep("method");
    if (method === "api-key" || method === "vertex") return setStep("key");
    if (isMoreAgent(kind)) {
      onClose();
      return openAccountTerminal(moreAgentAccountId(kind), missing ? "install" : method === "code" ? "login-code" : "login");
    }
    setBusy(true);
    const signing = await ensure();
    setBusy(false);
    if (signing === null) return;
    // The agent's own login from here on: a stored key would still win over it.
    if (signing.apiKey === true) await call((c) => c.SetAgentAuthMethod({ accountId: signing.id, method: "subscription" }));
    if (kind === "antigravity") await call((c) => c.SetAntigravitySignIn({ accountId: signing.id, method: "google" }));
    onClose();
    openAccountTerminal(signing.id, method === "code" ? "login-code" : "login");
  };

  const title = step === "agent" ? "Add account" : missing ? `Add ${provider.label}` : `Sign in to ${provider.label}`;
  const under =
    step === "agent"
      ? "Which agent is it for?"
      : account === null
        ? "New account"
        : account.status === "ok" && step === "method"
          ? `${accountName(account)} · replaces the login it has now`
          : accountName(account);
  const shownError = error ?? adder.error;
  const pick = (p: AgentProvider): void => {
    setProvider(p);
    setMethod(p.methods[0]!.id);
  };
  /** The first agents, or the further ones; the first of the list is picked. */
  const list = (more: boolean): void => {
    setShowMore(more);
    pick(AGENT_PROVIDERS.find((p) => isMoreAgent(p.id) === more)!);
  };
  const back = (): void => {
    setError(null);
    if (step === "agent") return list(false);
    setStep(step === "key" ? "method" : "agent");
  };
  const footer = (primary: ReactNode, backable = step === "key" || (step === "agent" ? showMore : target.kind === "new")): ReactNode => (
    <div className="mt-5 flex justify-end gap-2">
      {backable ? (
        <Button data-testid="account-add-back" variant="secondary" size="sm" className={dialogFooterButton.secondary} onClick={back}>
          Back
        </Button>
      ) : (
        <Button data-testid="account-add-cancel" variant="secondary" size="sm" className={dialogFooterButton.secondary} onClick={onClose}>
          Cancel
        </Button>
      )}
      {primary}
    </div>
  );
  const keyProps = { account, ensure, onClose, onError: setError, footer };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent
        data-testid="account-sign-in-dialog"
        data-step={step}
        data-kind={kind}
        showCloseButton={false}
        className="flex max-h-[90dvh] w-105 flex-col gap-0 overflow-y-auto rounded-dialog border-sidebar-line bg-bg p-5.5 sm:max-w-105"
      >
        <div className="flex items-center gap-3">
          {step === "agent" ? null : <AgentMark kind={provider.id} className="size-9 rounded-lg" />}
          <div className="min-w-0">
            <DialogTitle className="text-ui-dialog font-bold text-text">{title}</DialogTitle>
            <DialogDescription className="mt-0.5 truncate text-ui-sm text-text-muted">{under}</DialogDescription>
          </div>
        </div>
        {step === "key" ? (
          kind === "claude" ? (
            <ClaudeKey {...keyProps} />
          ) : (
            <OtherKey {...keyProps} kind={kind} vertex={method === "vertex"} />
          )
        ) : (
          <>
            <div role="radiogroup" aria-label={step === "agent" ? "Agent" : "How to sign in"} className="mt-5 flex flex-col gap-2">
              {step === "agent"
                ? AGENT_PROVIDERS.filter((p) => isMoreAgent(p.id) === showMore).map((p) => (
                    <Choice
                      key={p.id}
                      testId={`account-provider-${p.id}`}
                      selected={provider.id === p.id}
                      icon={<AgentMark kind={p.id} className="size-9 rounded-lg" />}
                      title={p.label}
                      meta={p.description}
                      onSelect={() => pick(p)}
                    />
                  ))
                : missing ? null : provider.methods.map((m) => (
                    <Choice
                      key={m.id}
                      testId={`account-method-${m.id}`}
                      selected={method === m.id}
                      icon={
                        <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-sidebar-line bg-s3-fill text-text">
                          <Icon name={METHOD_ICON[m.id]} size="md" />
                        </span>
                      }
                      title={m.label}
                      meta={m.hint}
                      onSelect={() => setMethod(m.id)}
                    />
                  ))}
            </div>
            {step === "agent" && !showMore ? (
              <Button data-testid="account-more-agents" variant="ghost" size="sm" className="mt-2 self-start text-text-muted" onClick={() => list(true)}>
                More agents
                <Icon name="chevronRight" size="sm" />
              </Button>
            ) : null}
            {step === "method" && missing ? (
              <p data-testid="account-agent-missing" className="text-ui-base text-text">
                {provider.label} is not on this Mac yet. {installUrl === undefined ? "Install it, then sign in." : "Get it from its own page, then add it here."}
              </p>
            ) : null}
            {step === "method" ? <Stays>{provider.note ?? "Stays on this Mac"}</Stays> : null}
            {footer(
              step === "method" && missing && installUrl !== undefined ? (
                <Button data-testid="account-add-get" asChild size="sm" className={dialogFooterButton.primary}>
                  <a href={installUrl} target="_blank" rel="noreferrer" onClick={onClose}>
                    Get {provider.label}
                  </a>
                </Button>
              ) : (
              <Button
                data-testid={step === "agent" ? "account-add-next" : "account-add-start"}
                size="sm"
                className={dialogFooterButton.primary}
                disabled={busy || adder.busy}
                onClick={() => void next()}
              >
                {step === "method" && missing ? "Install" : "Continue"}
              </Button>
              ),
            )}
          </>
        )}
        {shownError === null ? null : (
          <p data-testid="account-create-error" role="alert" className="mt-3 text-ui-sm text-status-danger">
            {shownError}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}

const Stays = ({ children }: { readonly children: ReactNode }) => (
  <p className="mt-3.5 flex items-start gap-2 text-ui-sm text-text-muted">
    <Icon name="lock" size="sm" className="mt-0.5 shrink-0" />
    {children}
  </p>
);
const SEALED = "Stored encrypted on this Mac, never shown again";

interface KeyStepProps {
  readonly account: Account | null;
  readonly ensure: () => Promise<Account | null>;
  readonly onClose: () => void;
  readonly onError: (copy: string | null) => void;
  readonly footer: (primary: ReactNode, backable?: boolean) => ReactNode;
}

/** Claude: an Anthropic, Bedrock or Vertex key; the one already stored first, when there is one. */
function ClaudeKey({ account, ensure, onClose, onError, footer }: KeyStepProps) {
  const credential = useAgentCredential(account?.id);
  // A new account has none; the read above was then of the default account's, so it is not shown.
  const state = account === null ? null : credential.state;
  const draft = useKeyDraft();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const { error } = credential;
  useEffect(() => onError(error), [error, onError]);

  const save = async (): Promise<void> => {
    setSaving(true);
    const signing = await ensure();
    if (signing !== null) {
      const of = { accountId: signing.id };
      const r = await call((c) => c.SetAgentApiKey({ ...of, provider: draft.provider, fields: draft.fields }));
      if (!r.ok) onError(credentialErrorCopy(r.error));
      else {
        draft.clear();
        setEditing(false);
        // Asked at once whether it works: a working key is done, a refused one says so here.
        const tested = await credential.run((c) => c.TestAgentApiKey(of));
        if (tested === null || tested.lastTest?.ok === true) onClose();
      }
    }
    setSaving(false);
  };

  if (state?.provider != null && !editing) {
    return (
      <div data-testid="agent-account-key" data-active={state.method === "api-key"} className="mt-5">
        <StoredKey state={state} busy={credential.busy || saving} run={credential.run} accountId={account?.id} onReplace={() => setEditing(true)} />
        <Stays>{SEALED}</Stays>
        {footer(
          <Button data-testid="agent-key-done" size="sm" className={dialogFooterButton.primary} onClick={onClose}>
            Done
          </Button>,
        )}
      </div>
    );
  }
  return (
    <form
      data-testid="agent-key-form"
      className="mt-5 flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (draft.complete && !saving) void save();
      }}
    >
      <KeyFields draft={draft} />
      <div>
        <Stays>{state?.canStoreKey === false ? "This machine has no data key, so it cannot store a key." : SEALED}</Stays>
        {footer(
          <Button data-testid="agent-key-save" type="submit" size="sm" className={dialogFooterButton.primary} disabled={!draft.complete || saving || state?.canStoreKey === false}>
            {saving ? "Saving…" : "Save key"}
          </Button>,
        )}
      </div>
    </form>
  );
}

/** Codex's OpenAI key; Antigravity's Gemini key, or its Vertex AI project with an optional key. */
function OtherKey({ account, ensure, onClose, onError, footer, kind, vertex }: KeyStepProps & { readonly kind: Account["kind"]; readonly vertex: boolean }) {
  const [stored, setStored] = useState(false);
  const [key, setKey] = useState("");
  const [project, setProject] = useState("");
  const [location, setLocation] = useState("");
  const [busy, setBusy] = useState(false);
  const accountId = account?.id;
  useEffect(() => {
    if (accountId === undefined) return;
    let live = true;
    if (kind === "codex") void call((c) => c.GetAccountApiKey({ accountId })).then((r) => live && r.ok && setStored(r.value.set));
    else
      void call((c) => c.GetAntigravitySignIn({ accountId })).then((r) => {
        if (!live || !r.ok) return;
        setStored(r.value.keySet && r.value.method === (vertex ? "vertex" : "gemini-api-key"));
        // What the owner typed meanwhile stays.
        const { project: storedProject, location: storedLocation } = r.value;
        setProject((typed) => (typed === "" ? (storedProject ?? "") : typed));
        setLocation((typed) => (typed === "" ? (storedLocation ?? "") : typed));
      });
    return () => {
      live = false;
    };
  }, [accountId, kind, vertex]);

  const submit = async (apiKey: string): Promise<void> => {
    setBusy(true);
    onError(null);
    const signing = await ensure();
    if (signing !== null) {
      const r = await (kind === "codex"
        ? call((c) => c.SetAccountApiKey({ accountId: signing.id, apiKey }))
        : call((c) =>
            c.SetAntigravitySignIn({
              accountId: signing.id,
              method: vertex ? "vertex" : apiKey === "" && !stored ? "google" : "gemini-api-key",
              ...(apiKey === "" ? {} : { apiKey }),
              ...(vertex ? { project, location } : {}),
            }),
          ));
      if (r.ok) return onClose();
      onError(failureCopy(r.error));
    }
    setBusy(false);
  };
  const label = kind === "codex" ? "OpenAI API key" : vertex ? "API key (optional: else Application Default Credentials)" : "Gemini API key";
  const complete = vertex ? project.trim() !== "" && location.trim() !== "" : key.trim() !== "";
  return (
    <form
      data-testid="account-key-form"
      className="mt-5 flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (complete && !busy) void submit(key.trim());
      }}
    >
      {vertex ? (
        <>
          <KeyInput testId="account-key-project" label="Google Cloud project" maxLength={GCP_FIELD_MAX} value={project} onChange={(e) => setProject(e.target.value)} />
          <KeyInput testId="account-key-location" label="Location" placeholder="us-central1" maxLength={GCP_FIELD_MAX} value={location} onChange={(e) => setLocation(e.target.value)} />
        </>
      ) : null}
      <KeyInput testId="account-key-input" label={label} type="password" placeholder={kind === "codex" ? "sk-…" : undefined} maxLength={API_KEY_MAX} value={key} onChange={(e) => setKey(e.target.value)} />
      <div>
        <Stays>{stored ? `A key is set for ${ACCOUNT_KIND_INFO[kind].label}. A new one replaces it.` : SEALED}</Stays>
        {footer(
          <>
            {stored && kind === "codex" ? (
              <Button data-testid="account-key-clear" type="button" variant="danger" size="sm" className={dialogFooterButton.secondary} disabled={busy} onClick={() => void submit("")}>
                Remove key
              </Button>
            ) : null}
            <Button data-testid="account-key-save" type="submit" size="sm" className={dialogFooterButton.primary} disabled={!complete || busy}>
              {vertex ? "Save" : "Save key"}
            </Button>
          </>,
        )}
      </div>
    </form>
  );
}
