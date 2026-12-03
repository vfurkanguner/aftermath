import { ACCOUNT_NAME_MAX, ACCOUNTS_MAX, type Account } from "@aftermath/contracts";
import { PlusIcon } from "lucide-react";
import { useState } from "react";
import { call } from "@/data/connection";
import { AccountRow, failureCopy } from "./account-row";
import { ActionButton, Row, Section, Switch } from "./controls";

const SECTION_NOTE = "Each account is its own login. A chat starts on the default account; switch a chat's account from its composer.";
const MCP_NOTE =
  "MCP servers added with `claude mcp add` at user scope are per account: add them again in each account's terminal, or move them into a plugin or a project .mcp.json.";
const LOADING_COPY = "Loading accounts…";

/** The "Add another account" form: a name, an optional existing config folder and the share switch. */
function AddAccount() {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [configDir, setConfigDir] = useState<string | null>(null);
  const [shareSetup, setShareSetup] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reset = (): void => {
    setOpen(false);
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
        kind: "claude",
        name: name.trim(),
        shareSetup,
        ...(configDir === null ? {} : { configDir }),
      }),
    );
    setBusy(false);
    if (r.ok) reset();
    else setError(failureCopy(r.error));
  };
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
      <Row
        label="Share my ~/.claude setup"
        hint="Links CLAUDE.md, settings, agents, commands, skills, hooks and plugins."
      >
        <Switch
          testId="account-share-setup"
          label="Share my ~/.claude setup"
          checked={shareSetup}
          onChange={setShareSetup}
        />
      </Row>
      <p className="text-[11px] text-text-muted">{MCP_NOTE}</p>
      {error === null ? null : (
        <div data-testid="account-create-error" role="alert" className="text-xs text-danger">
          {error}
        </div>
      )}
      <div className="flex gap-2">
        <ActionButton
          testId="account-create"
          disabled={busy || name.trim() === ""}
          onClick={() => void create()}
        >
          Create account
        </ActionButton>
        <ActionButton testId="account-create-cancel" onClick={reset}>
          Cancel
        </ActionButton>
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
