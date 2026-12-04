import {
  ACCOUNT_KIND_INFO,
  ACCOUNT_KINDS,
  ACCOUNT_NAME_MAX,
  ACCOUNTS_MAX,
  type Account,
  type AccountKind,
} from "@aftermath/contracts";
import { PlusIcon } from "lucide-react";
import { useState } from "react";
import { call } from "@/data/connection";
import { openAccountTerminal } from "@/dock/panel-openers";
import { cn } from "@/lib/utils";
import { AccountRow, failureCopy } from "./account-row";
import { ActionButton, Row, Section, Switch } from "./controls";

const SECTION_NOTE = "Each account is its own login. A chat starts on the default account; switch a chat's account from its composer.";
const MCP_NOTE =
  "MCP servers added with `claude mcp add` at user scope are per account: add them again in each account's terminal, or move them into a plugin or a project .mcp.json.";
const LOADING_COPY = "Loading accounts…";
/** What "Share my setup" links, per provider (its recipe's shareable entries). */
const SHARE_HINT: Readonly<Record<AccountKind, string>> = {
  claude: "Links CLAUDE.md, settings, agents, commands, skills, hooks and plugins.",
};

const NAME_HINT = "Name the account to create it.";

/**
 * The "Add another account" form: the provider (shown once there is more than one), a name, an
 * optional existing config folder and the share switch. Creating opens the new account's login
 * terminal: the login lands in the new account's own config dir, never in an existing account's.
 */
function AddAccount() {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<AccountKind>(ACCOUNT_KINDS[0]);
  const [name, setName] = useState("");
  const [configDir, setConfigDir] = useState<string | null>(null);
  const [shareSetup, setShareSetup] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reset = (): void => {
    setOpen(false);
    setKind(ACCOUNT_KINDS[0]);
    setName("");
    setConfigDir(null);
    setShareSetup(true);
    setError(null);
  };
  const create = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    const r = await call((c) =>
      c.CreateAccount({
        kind,
        name: name.trim(),
        shareSetup,
        ...(configDir === null ? {} : { configDir }),
      }),
    );
    setBusy(false);
    if (!r.ok) {
      setError(failureCopy(r.error));
      return;
    }
    const managed = configDir === null;
    reset();
    // A new folder never holds a login: log in now. A picked one may already have one (its row's
    // Check reads it); logging in there would replace it.
    if (managed) openAccountTerminal(r.value.id, "login");
  };
  const info = ACCOUNT_KIND_INFO[kind];
  const shareLabel = `Share my ~/${info.homeDir} setup`;
  const nameMissing = name.trim() === "";
  const pick = async (): Promise<void> => {
    const picked = await window.aftermathShell?.pickFolder();
    if (picked) setConfigDir(picked);
  };

  if (!open) {
    return (
      <div className="px-4 py-2.5">
        <ActionButton testId="account-add" onClick={() => setOpen(true)}>
          <span className="flex items-center gap-1.5">
            <PlusIcon aria-hidden="true" className="size-3.5" />
            Add another account
          </span>
        </ActionButton>
      </div>
    );
  }
  return (
    <div data-testid="account-add-form" className="flex flex-col gap-2.5 px-4 py-3">
      {ACCOUNT_KINDS.length > 1 ? (
        <div role="group" aria-label="Provider" className="flex gap-1.5">
          {ACCOUNT_KINDS.map((k) => (
            <button
              key={k}
              type="button"
              data-testid={`account-kind-${k}`}
              aria-pressed={kind === k}
              onClick={() => setKind(k)}
              className={cn(
                "h-7 shrink-0 rounded-md px-2.5 text-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
                kind === k ? "bg-border text-text" : "bg-surface-2 text-text-muted hover:bg-border",
              )}
            >
              {ACCOUNT_KIND_INFO[k].label}
            </button>
          ))}
        </div>
      ) : null}
      <input
        data-testid="account-name-input"
        autoFocus
        value={name}
        maxLength={ACCOUNT_NAME_MAX}
        placeholder="Account name"
        aria-label="Account name"
        onChange={(e) => setName(e.target.value)}
        className="h-8 rounded-md border border-border bg-bg px-2.5 text-[13px] text-text outline-none placeholder:text-text-muted focus:border-ring"
      />
      <div className="flex items-center gap-2">
        <ActionButton testId="account-config-dir-pick" onClick={() => void pick()}>
          Use an existing config folder…
        </ActionButton>
        {configDir === null ? (
          <span className="text-xs text-text-muted">A new folder is created for you.</span>
        ) : (
          <>
            <span
              data-testid="account-config-dir"
              className="min-w-0 flex-1 truncate font-mono text-xs text-text"
              title={configDir}
            >
              {configDir}
            </span>
            <ActionButton onClick={() => setConfigDir(null)}>Clear</ActionButton>
          </>
        )}
      </div>
      <Row label={shareLabel} hint={SHARE_HINT[kind]}>
        <Switch
          testId="account-share-setup"
          label={shareLabel}
          checked={shareSetup}
          onChange={setShareSetup}
        />
      </Row>
      {kind === "claude" ? <p className="text-[11px] text-text-muted">{MCP_NOTE}</p> : null}
      {error === null ? null : (
        <div data-testid="account-create-error" role="alert" className="text-xs text-danger">
          {error}
        </div>
      )}
      <div className="flex items-center gap-2">
        <ActionButton
          testId="account-create"
          disabled={busy || nameMissing}
          onClick={() => void create()}
        >
          {configDir === null ? "Create and log in" : "Create account"}
        </ActionButton>
        <ActionButton testId="account-create-cancel" onClick={reset}>
          Cancel
        </ActionButton>
        {nameMissing ? <span className="text-xs text-text-muted">{NAME_HINT}</span> : null}
      </div>
    </div>
  );
}

/** Accounts: one row per account, and the add form (hidden once the limit is reached). */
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
          {accounts.length < ACCOUNTS_MAX ? <AddAccount /> : null}
        </>
      )}
    </Section>
  );
}
