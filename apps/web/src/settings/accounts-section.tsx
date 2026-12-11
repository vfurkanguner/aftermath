import {
  ACCOUNT_KIND_INFO,
  ACCOUNT_NAME_MAX,
  ACCOUNTS_MAX,
  type Account,
  type AccountKind,
} from "@aftermath/contracts";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { StatusBadge } from "@/components/ui/status";
import { call } from "@/data/connection";
import { openAccountTerminal } from "@/dock/panel-openers";
import { AccountRow, failureCopy } from "./account-row";
import { RowNote } from "./row-note";

const SECTION_NOTE = "Each account is its own login. A chat starts on the default account; switch a chat's account from its composer.";
const LOADING_COPY = "Loading accounts…";
const ADD_HINT = "Opens a login in a new terminal. The account is named after who logs in.";
const COMING_SOON = "Coming soon";
/** Providers shown as coming soon under the live ones (not account kinds yet). */
const UPCOMING_PROVIDERS = [{ id: "codex", label: "Codex" }] as const;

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

/** The provider's mark in its row. */
function ProviderMark({ kind }: { readonly kind: AccountKind | "codex" }) {
  return kind === "claude" ? (
    <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-brand-claude-bg text-brand-claude">
      <Icon name="claude" size="md" />
    </span>
  ) : (
    <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-text-muted">
      <Icon name="code" size="md" />
    </span>
  );
}

/**
 * One provider's "Add account": no name and no options. Creating makes a new account with its own
 * config dir (the owner's setup shared) and opens its login terminal at once, so the login always
 * lands in the new account, never in an existing one's.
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
    const r = await call((c) =>
      c.CreateAccount({ kind, name: nextAccountName(known, kind), shareSetup: true }),
    );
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

/** Accounts: one row per account, the primary "Add account", and the providers to come. */
export function AccountsSection({
  accounts,
}: {
  readonly accounts: ReadonlyArray<Account> | null;
}) {
  const adder = useAddAccount("claude", accounts ?? []);
  const canAdd = accounts !== null && accounts.length < ACCOUNTS_MAX;
  return (
    <>
      <Section
        data-testid="settings-accounts"
        title="Accounts"
        description={SECTION_NOTE}
        actions={
          canAdd ? (
            <span data-testid="account-add-claude" className="contents">
              <Button data-testid="account-add" variant="default" size="sm" title={ADD_HINT} disabled={adder.busy} onClick={() => void adder.add()}>
                <Icon name="add" size="sm" />
                {adder.busy ? "Adding…" : "Add account"}
              </Button>
            </span>
          ) : undefined
        }
      >
        {accounts === null ? (
          <RowNote>{LOADING_COPY}</RowNote>
        ) : (
          <>
            {accounts.map((a) => (
              <AccountRow key={a.id} account={a} />
            ))}
            {canAdd ? <RowNote>{ADD_HINT}</RowNote> : null}
          </>
        )}
        {adder.error === null ? null : (
          <RowNote data-testid="account-create-error" tone="danger">
            {adder.error}
          </RowNote>
        )}
      </Section>
      <Section title="Other agents">
        {UPCOMING_PROVIDERS.map((p) => (
          <ListItem
            key={p.id}
            data-testid={`account-upcoming-${p.id}`}
            className="rounded-none px-4 py-2.5"
            icon={<ProviderMark kind={p.id} />}
            title={p.label}
            trailing={<StatusBadge tone="neutral">{COMING_SOON}</StatusBadge>}
          />
        ))}
      </Section>
    </>
  );
}
