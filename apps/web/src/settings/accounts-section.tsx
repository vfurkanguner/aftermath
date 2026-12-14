import { ACCOUNTS_MAX, countsTowardAccountsMax, type Account } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { AgentLogoMark } from "@/components/agent-logo";
import { SettingRow } from "@/components/ui/field";
import { Section, SectionGroup } from "@/components/ui/section";
import { useMinuteNow, usePlanLimits } from "@/data/usage";
import { planChip } from "@/usage/plan-math";
import { AccountRow } from "./account-row";
import { AddAccountPanel } from "./add-account";
import { AGENT_PROVIDERS, COMING_SOON } from "./agent-providers";

// Moved to `add-account.tsx` (UI 13); re-exported for onboarding and older imports.
export { nextAccountName, useAddAccount } from "./add-account";

const TITLE = "Agent accounts";
const SECTION_NOTE = "The accounts agents run with; each chat and card picks one";
const ADD_LABEL = "Add an agent account";
const AGENTS_TITLE = "Agents";
const AGENTS_NOTE = "Which agents can run here";
const LOADING_COPY = "Loading accounts…";
const EMPTY_TITLE = "No agent accounts yet";
const EMPTY_NOTE = "Add one to start chats: pick the agent, then sign in with its own login.";
const LIMIT_NOTE = `You have the most accounts Aftermath keeps (${ACCOUNTS_MAX}). Remove one to add another.`;

/**
 * Settings › Accounts › Agent accounts (UI 13, UI v2): one row per account in one surface (who it
 * is, how it signs in, its plan left, Check and a More menu), and Add an agent account, one flow for
 * every agent; then Agents: which agents can run here and how many accounts each has.
 * Never reads a credential: an account is a name, a status and what the agent reports.
 */
export function AccountsSection({ accounts }: { readonly accounts: ReadonlyArray<Account> | null }) {
  const [adding, setAdding] = useState(false);
  const limits = usePlanLimits();
  const now = useMinuteNow(true);
  const atLimit = accounts !== null && accounts.filter(countsTowardAccountsMax).length >= ACCOUNTS_MAX;
  const canAdd = accounts !== null && !atLimit && !adding;
  const addButton = (
    <Button data-testid="account-add" variant="secondary" size="sm" onClick={() => setAdding(true)}>
      {ADD_LABEL}
    </Button>
  );
  const list = accounts ?? [];
  return (
    <>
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
            // UI v2: one surface, a row per account.
            <SectionGroup>
              {accounts.map((a) => (
                <AccountRow key={a.id} account={a} usage={planChip(limits?.rateLimits ?? [], a.id, now)} />
              ))}
            </SectionGroup>
          )}
          {atLimit ? (
            <p data-testid="account-limit" className="text-ui-sm text-text-muted">
              {LIMIT_NOTE}
            </p>
          ) : null}
        </div>
      </Section>
      <Section data-testid="settings-agents" title={AGENTS_TITLE} description={AGENTS_NOTE}>
        {AGENT_PROVIDERS.map((p) => {
          const count = p.kind === null ? 0 : list.filter((a) => a.kind === p.kind).length;
          return (
            <SettingRow
              key={p.id}
              data-testid="settings-agent"
              data-agent={p.id}
              label={
                <span className="inline-flex items-center gap-2">
                  {/* As SettingsModal.dc.html: Claude's mark at 14 px, OpenAI's and Google's logos at 16. */}
                  <AgentLogoMark agent={p.id} size={p.id === "claude" ? "sm" : "md"} />
                  {p.label}
                </span>
              }
              hint={p.description}
              aside={
                <span className="text-ui-sm text-text-muted">
                  {p.kind === null ? COMING_SOON : count === 1 ? "1 account" : `${count} accounts`}
                </span>
              }
            />
          );
        })}
      </Section>
    </>
  );
}
