import {
  ACCOUNT_KIND_INFO,
  ACCOUNT_NAME_MAX,
  ACCOUNTS_MAX,
  type Account,
  type AccountKind,
} from "@aftermath/contracts";
import { AsteriskIcon, CodeXmlIcon, PlusIcon } from "lucide-react";
import { useRef, useState } from "react";
import { call } from "@/data/connection";
import { openAccountTerminal } from "@/dock/panel-openers";
import { AccountRow, failureCopy } from "./account-row";
import { ActionButton, Section } from "./controls";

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

/** The provider's mark beside its "Add another account". */
function ProviderMark({ kind }: { readonly kind: AccountKind | "codex" }) {
  return kind === "claude" ? (
    <span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center rounded-md bg-[#d97757]/15">
      <AsteriskIcon className="size-4 text-[#d97757] [:root[data-scheme=light]_&]:text-[#b5532f]" />
    </span>
  ) : (
    <span aria-hidden="true" className="flex size-6 shrink-0 items-center justify-center rounded-md bg-surface-2">
      <CodeXmlIcon className="size-3.5 text-text-muted" />
    </span>
  );
}

/**
 * One provider's "Add another account": no name and no options. Creating makes a new account with
 * its own config dir (the owner's setup shared) and opens its login terminal at once, so the login
 * always lands in the new account, never in an existing one's.
 */
function AddAccount({ kind, accounts }: { readonly kind: AccountKind; readonly accounts: ReadonlyArray<Account> }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const label = ACCOUNT_KIND_INFO[kind].label;
  // Accounts this button just created: the watched list may not hold them yet, and a quick second
  // click must not pick the same name again.
  const created = useRef<Account[]>([]);

  const add = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    const known = [...accounts, ...created.current.filter((c) => !accounts.some((a) => a.id === c.id))];
    const r = await call((c) =>
      c.CreateAccount({ kind, name: nextAccountName(known, kind), shareSetup: true }),
    );
    setBusy(false);
    if (!r.ok) {
      setError(failureCopy(r.error));
      return;
    }
    created.current = [...created.current, r.value];
    openAccountTerminal(r.value.id, "login");
  };

  return (
    <div data-testid={`account-add-${kind}`} className="flex flex-col gap-1.5 px-4 py-2.5">
      <div className="flex items-center gap-2.5">
        <ProviderMark kind={kind} />
        <span className="min-w-0 flex-1 truncate text-[13px] text-text">{label}</span>
        <ActionButton testId="account-add" disabled={busy} onClick={() => void add()}>
          <span className="flex items-center gap-1.5">
            <PlusIcon aria-hidden="true" className="size-3.5" />
            {busy ? "Adding…" : "Add another account"}
          </span>
        </ActionButton>
      </div>
      <span className="pl-8.5 text-[11px] text-text-muted">{ADD_HINT}</span>
      {error === null ? null : (
        <div data-testid="account-create-error" role="alert" className="pl-8.5 text-xs text-danger">
          {error}
        </div>
      )}
    </div>
  );
}

/** A provider that is not available yet: its mark, its name and "Coming soon". */
function UpcomingProvider({ id, label }: { readonly id: "codex"; readonly label: string }) {
  return (
    <div data-testid={`account-upcoming-${id}`} className="flex items-center gap-2.5 px-4 py-2.5 opacity-70">
      <ProviderMark kind={id} />
      <span className="min-w-0 flex-1 truncate text-[13px] text-text-muted">{label}</span>
      <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-text-muted">{COMING_SOON}</span>
    </div>
  );
}

/** Accounts: one row per account, then each provider's add button (hidden at the limit). */
export function AccountsSection({
  accounts,
}: {
  readonly accounts: ReadonlyArray<Account> | null;
}) {
  return (
    <Section testId="settings-accounts" title="Accounts" note={SECTION_NOTE}>
      {accounts === null ? (
        <div className="px-4 py-3 text-xs text-text-muted">{LOADING_COPY}</div>
      ) : (
        <>
          {accounts.map((a) => (
            <AccountRow key={a.id} account={a} />
          ))}
          {accounts.length < ACCOUNTS_MAX ? <AddAccount kind="claude" accounts={accounts} /> : null}
          {UPCOMING_PROVIDERS.map((p) => (
            <UpcomingProvider key={p.id} id={p.id} label={p.label} />
          ))}
        </>
      )}
    </Section>
  );
}
