import { ACCOUNT_KIND_INFO, ACCOUNT_NAME_MAX, type Account, type AccountKind } from "@aftermath/contracts";
import { type ReactNode, useRef, useState } from "react";
import { AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { StatusBadge } from "@/components/ui/status";
import { Stepper } from "@/components/ui/stepper";
import { call } from "@/data/connection";
import { openAccountTerminal } from "@/dock/panel-openers";
import { failureCopy } from "./account-row";
import { AGENT_PROVIDERS, type AgentProvider, COMING_SOON, type SignInMethodId } from "./agent-providers";

/**
 * A stored name no live account of `kind` has yet ("Claude 2", "Claude 3", …). It is only the
 * fallback: the UI names an account after its login (`accountLabel`).
 */
export const nextAccountName = (accounts: ReadonlyArray<Account>, kind: AccountKind): string => {
  const taken = new Set(accounts.filter((a) => a.kind === kind).map((a) => a.name.toLowerCase()));
  const base = ACCOUNT_KIND_INFO[kind].label;
  for (let n = 2; ; n += 1) {
    const name = `${base} ${n}`.slice(0, ACCOUNT_NAME_MAX);
    if (!taken.has(name.toLowerCase())) return name;
  }
};

/**
 * Creates an account of `kind`: no name and no options. It gets its own config dir (the owner's
 * setup shared) and its login terminal opens at once, so the login always lands in the new
 * account, never in an existing one's.
 */
export function useAddAccount(kind: AccountKind, accounts: ReadonlyArray<Account>) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Accounts this button just created: the watched list may not hold them yet, and a quick second
  // click must not pick the same name again.
  const created = useRef<Account[]>([]);

  /** Resolves to whether the account was made (and its login terminal opened). */
  const add = async (): Promise<boolean> => {
    setBusy(true);
    setError(null);
    const known = [...accounts, ...created.current.filter((c) => !accounts.some((a) => a.id === c.id))];
    const r = await call((c) => c.CreateAccount({ kind, name: nextAccountName(known, kind), shareSetup: true }));
    setBusy(false);
    if (!r.ok) {
      setError(failureCopy(r.error));
      return false;
    }
    created.current = [...created.current, r.value];
    openAccountTerminal(r.value.id, "login");
    return true;
  };
  return { add, busy, error };
}

/*
 * UI 13: Add account, one flow: pick the agent, pick how it signs in, then its own login opens in a
 * terminal. A provider still coming (Codex, Antigravity) is listed and cannot be picked yet; adding
 * it later is one entry in `AGENT_PROVIDERS`, not a new screen.
 */

const STEPS = [
  { id: "provider", label: "Agent" },
  { id: "method", label: "Sign-in method" },
  { id: "login", label: "Sign in" },
] as const;
const NO_SECRETS_NOTE = "Sign-in happens in the agent's own login. Aftermath never asks for or keeps a password or key.";

type Step = "provider" | "method";

/** One choice in a list: a radio button row with a check when picked. */
function Choice({
  testId,
  selected,
  disabled = false,
  icon,
  title,
  meta,
  badge,
  onSelect,
}: {
  readonly testId: string;
  readonly selected: boolean;
  readonly disabled?: boolean;
  readonly icon?: ReactNode;
  readonly title: string;
  readonly meta: string;
  readonly badge?: ReactNode;
  readonly onSelect: () => void;
}) {
  // Not a `ListItem`: its meta line truncates, and a method's hint must be read whole.
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      data-testid={testId}
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        "flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left outline-none transition-colors duration-(--motion-fast) ease-(--motion-easing) focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60",
        selected ? "border-tint bg-tint/10" : "border-border hover:bg-control-hover",
      )}
    >
      {icon === undefined ? null : <span className="flex shrink-0 items-center text-text-muted">{icon}</span>}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-ui-base font-medium text-text">{title}</span>
        <span className="text-ui-sm text-text-muted">{meta}</span>
      </span>
      <span className="flex shrink-0 items-center">
        {badge ?? (selected ? <Icon name="check" size="md" className="text-tint" /> : null)}
      </span>
    </button>
  );
}

export function AddAccountPanel({
  accounts,
  onClose,
}: {
  readonly accounts: ReadonlyArray<Account>;
  readonly onClose: () => void;
}) {
  const [step, setStep] = useState<Step>("provider");
  const [provider, setProvider] = useState<AgentProvider>(AGENT_PROVIDERS[0]!);
  const [method, setMethod] = useState<SignInMethodId | null>(null);
  // Only live providers reach the method step, so `kind` is set there.
  const adder = useAddAccount(provider.kind ?? "claude", accounts);

  const start = async (): Promise<void> => {
    if (await adder.add()) onClose();
  };

  return (
    <Card data-testid="account-add-panel" data-step={step} className="gap-0">
      <CardHeader>
        <CardTitle>Add an agent account</CardTitle>
      </CardHeader>
      <CardBody className="gap-4">
        <Stepper steps={STEPS} current={step} done={step === "method" ? ["provider"] : []} />
        {step === "provider" ? (
          <div role="radiogroup" aria-label="Agent" className="flex flex-col gap-2">
            {AGENT_PROVIDERS.map((p) => (
              <Choice
                key={p.id}
                testId={p.kind === null ? `account-upcoming-${p.id}` : `account-provider-${p.id}`}
                selected={provider.id === p.id}
                disabled={p.kind === null}
                icon={<AgentMark kind={p.id} className="size-8" />}
                title={p.label}
                meta={p.description}
                badge={p.kind === null ? <StatusBadge tone="neutral">{COMING_SOON}</StatusBadge> : undefined}
                onSelect={() => {
                  setProvider(p);
                  setMethod(null);
                }}
              />
            ))}
          </div>
        ) : (
          <div role="radiogroup" aria-label="Sign-in method" className="flex flex-col gap-2">
            {provider.methods.map((m) => (
              <Choice
                key={m.id}
                testId={`account-method-${m.id}`}
                selected={method === m.id}
                icon={<Icon name={m.id === "api-key" ? "key" : "account"} size="md" />}
                title={m.label}
                meta={m.hint}
                onSelect={() => setMethod(m.id)}
              />
            ))}
          </div>
        )}
        <p className="text-ui-sm text-text-muted">{NO_SECRETS_NOTE}</p>
        {adder.error === null ? null : (
          <p data-testid="account-create-error" role="alert" className="text-ui-sm text-status-danger">
            {adder.error}
          </p>
        )}
      </CardBody>
      <CardFooter className="justify-end gap-2">
        {step === "provider" ? (
          <>
            <Button data-testid="account-add-cancel" variant="secondary" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button data-testid="account-add-next" variant="default" size="sm" disabled={provider.kind === null} onClick={() => setStep("method")}>
              Continue
            </Button>
          </>
        ) : (
          <>
            <Button data-testid="account-add-back" variant="secondary" size="sm" onClick={() => setStep("provider")}>
              Back
            </Button>
            <Button
              data-testid="account-add-start"
              variant="default"
              size="sm"
              disabled={method === null || adder.busy}
              onClick={() => void start()}
            >
              {adder.busy ? "Adding…" : `Open ${provider.label} login`}
            </Button>
          </>
        )}
      </CardFooter>
    </Card>
  );
}
