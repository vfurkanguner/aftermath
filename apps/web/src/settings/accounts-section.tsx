import { ACCOUNT_KINDS, type Account, ACCOUNTS_MAX, countsTowardAccountsMax, type DetectedAgent } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Section, SectionGroup } from "@/components/ui/section";
import { call } from "@/data/connection";
import { AccountRow } from "./account-row";
import { AccountSignInDialog, type SignInTarget } from "./account-sign-in-dialog";
import { takeAddAccount } from "./settings-store";

export { nextAccountName, useAddAccount } from "./add-account";

const LIMIT_NOTE = `You have the most accounts Aftermath keeps (${ACCOUNTS_MAX}). Remove one to add another.`;

/** An agent's accounts together, the one in use first. */
const inOrder = (accounts: ReadonlyArray<Account>): ReadonlyArray<Account> =>
  [...accounts].sort((a, b) => ACCOUNT_KINDS.indexOf(a.kind) - ACCOUNT_KINDS.indexOf(b.kind) || Number(b.isDefault) - Number(a.isDefault));

/**
 * Settings › Accounts › Coding agents (Settings-accounts): one row per account in one surface, and
 * Add account, one dialog for every agent. Never reads a credential: an account is a name, a status
 * and what the agent reports.
 */
export function AccountsSection({ accounts }: { readonly accounts: ReadonlyArray<Account> | null }) {
  const [target, setTarget] = useState<SignInTarget | null>(null);
  const [found, setFound] = useState<ReadonlyArray<DetectedAgent>>([]);
  // An effect, not the first state: a component may render twice before it is shown.
  useEffect(() => {
    if (takeAddAccount()) setTarget({ kind: "new" });
  }, []);
  // Asked again after an install or a sign-in changed an account.
  useEffect(() => {
    let live = true;
    void call((c) => c.DetectAgents({ refresh: true })).then((r) => live && r.ok && setFound(r.value));
    return () => {
      live = false;
    };
  }, [accounts]);
  const atLimit = accounts !== null && accounts.filter(countsTowardAccountsMax).length >= ACCOUNTS_MAX;
  const addButton = (
    <Button data-testid="account-add" variant="outline" className="h-7.5 rounded-lg px-3 text-ui-base font-medium shadow-hairline" onClick={() => setTarget({ kind: "new" })}>
      <Icon name="add" size="sm" />
      Add account
    </Button>
  );
  return (
    <Section data-testid="settings-accounts" title="Coding agents" actions={accounts !== null && accounts.length > 0 && !atLimit ? addButton : undefined} grouped={false}>
      <div className="flex flex-col gap-3">
        {accounts === null ? (
          <p className="text-ui-sm text-text-muted">Loading accounts…</p>
        ) : accounts.length === 0 ? (
          <EmptyState
            data-testid="accounts-empty"
            illustration="signIn"
            title="No accounts yet"
            description="Add one to start threads."
            action={addButton}
            className="rounded-xl border border-border bg-surface"
          />
        ) : (
          <SectionGroup className="divide-y divide-sidebar-line *:bg-none">
            {inOrder(accounts).map((a) => (
              <AccountRow
                key={a.id}
                account={a}
                named={accounts.filter((x) => x.kind === a.kind).length > 1}
                installed={found.find((d) => d.id === a.kind)?.found ?? true}
                onSignIn={(account, step) => setTarget({ kind: "account", account, ...(step === undefined ? {} : { step }) })}
              />
            ))}
          </SectionGroup>
        )}
        {atLimit ? (
          <p data-testid="account-limit" className="text-ui-sm text-text-muted">
            {LIMIT_NOTE}
          </p>
        ) : null}
      </div>
      {target === null ? null : <AccountSignInDialog target={target} accounts={accounts ?? []} found={found} onClose={() => setTarget(null)} />}
    </Section>
  );
}
