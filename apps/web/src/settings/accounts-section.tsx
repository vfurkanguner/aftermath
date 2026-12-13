import { ACCOUNTS_MAX, countsTowardAccountsMax, type Account } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Section } from "@/components/ui/section";
import { useMinuteNow, usePlanLimits } from "@/data/usage";
import { planChip } from "@/usage/plan-math";
import { AccountRow } from "./account-row";
import { AddAccountPanel } from "./add-account";

// Moved to `add-account.tsx` (UI 13); re-exported for onboarding and older imports.
export { nextAccountName, useAddAccount } from "./add-account";

const TITLE = "Agent accounts";
const SECTION_NOTE = "Each account is an agent's own login. A chat starts on the default account; switch a chat's account from its composer.";
const LOADING_COPY = "Loading accounts…";
const EMPTY_TITLE = "No agent accounts yet";
const EMPTY_NOTE = "Add one to start chats: pick the agent, then sign in with its own login.";
const LIMIT_NOTE = `You have the most accounts Aftermath keeps (${ACCOUNTS_MAX}). Remove one to add another.`;

/**
 * Settings › Accounts › Agent accounts (UI 13): one card per account (who it is, how it signs in,
 * its plan left, Sign in again / Set default / Remove), and Add account, one flow for every agent.
 * Never reads a credential: an account is a name, a status and what the agent reports.
 */
export function AccountsSection({ accounts }: { readonly accounts: ReadonlyArray<Account> | null }) {
  const [adding, setAdding] = useState(false);
  const limits = usePlanLimits();
  const now = useMinuteNow(true);
  const atLimit = accounts !== null && accounts.filter(countsTowardAccountsMax).length >= ACCOUNTS_MAX;
  const canAdd = accounts !== null && !atLimit && !adding;
  const addButton = (
    <Button data-testid="account-add" variant="default" size="sm" onClick={() => setAdding(true)}>
      <Icon name="add" size="sm" />
      Add account
    </Button>
  );
  return (
    <Section
      data-testid="settings-accounts"
      title={TITLE}
      description={SECTION_NOTE}
      actions={canAdd && accounts.length > 0 ? addButton : undefined}
      grouped={false}
    >
      <div className="flex flex-col gap-3">
        {adding && accounts !== null ? <AddAccountPanel accounts={accounts} onClose={() => setAdding(false)} /> : null}
        {accounts === null ? (
          <p className="text-ui-sm text-text-muted">{LOADING_COPY}</p>
        ) : accounts.length === 0 ? (
          adding ? null : (
            <EmptyState
              data-testid="accounts-empty"
              illustration="signIn"
              title={EMPTY_TITLE}
              description={EMPTY_NOTE}
              action={addButton}
              className="rounded-xl border border-border bg-surface"
            />
          )
        ) : (
          accounts.map((a) => (
            <AccountRow key={a.id} account={a} usage={planChip(limits?.rateLimits ?? [], a.id, now)} />
          ))
        )}
        {atLimit ? (
          <p data-testid="account-limit" className="text-ui-sm text-text-muted">
            {LIMIT_NOTE}
          </p>
        ) : null}
      </div>
    </Section>
  );
}
