import { type Account, ACCOUNT_KIND_INFO, ACCOUNT_NAME_MAX, type AccountMcpShare, accountName, DEFAULT_CLAUDE_ACCOUNT_ID, DEFAULT_CODEX_ACCOUNT_ID, isMoreAgent, type LinkState, type McpShareReason, SEEDED_AGENT_ACCOUNT_IDS } from "@aftermath/contracts";
import { memo, type ReactNode, useEffect, useRef, useState } from "react";
import { AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { StatusBadge } from "@/components/ui/status";
import { type CallResult, call } from "@/data/connection";
import { openAccountTerminal } from "@/dock/panel-openers";
import { cn } from "@/lib/utils";
import { failureCopy } from "./add-account";
import { credentialErrorCopy } from "./agent-key";

const LINK_LABEL: Readonly<Record<LinkState, string>> = {
  linked: "Linked",
  "missing-source": "Source missing",
  replaced: "Replaced",
  absent: "Not set up",
};
/** Why the default account's MCP servers are not shared (spec §11.9), after "MCP servers not shared: ". */
export const MCP_SHARE_REASON_COPY: Readonly<Record<McpShareReason, string>> = {
  missing: "~/.claude.json not found",
  unreadable: "~/.claude.json couldn't be read",
  "too-large": "~/.claude.json is too large",
  "invalid-json": "~/.claude.json isn't valid JSON",
  "not-object": "~/.claude.json has an unexpected shape",
  "no-servers": "No MCP servers in ~/.claude.json",
};
const MCP_NOT_SHARED_PREFIX = "MCP servers not shared: ";
/** Count 0 with no reason: the default account has servers, and this account defines every name itself. */
const MCP_ALL_OVERRIDDEN_COPY = "Its own MCP servers override the shared ones";

/**
 * The line under a non-default account: counts and a reason, never a server's name or value. The
 * state is memory-only and set by the account's turns, so the line appears after its first turn
 * (and again after a server restart).
 */
const mcpShareCopy = (share: AccountMcpShare): string => {
  if (share.reason !== null) return `${MCP_NOT_SHARED_PREFIX}${MCP_SHARE_REASON_COPY[share.reason]}`;
  if (share.count === 0) return MCP_ALL_OVERRIDDEN_COPY;
  const uses = `Uses ${share.count} MCP servers from your default account`;
  return share.dropped > 0 ? `${uses} · ${share.dropped} skipped` : uses;
};
const CREDENTIAL_WARNING =
  "Not this account's login: the agent reported a credential from somewhere else. Sign in again to give this account its own.";
const RELINK_NOTE =
  "Re-link renames the file that replaced the link to <name>.aftermath-unlinked-<time> and links it again. Nothing is deleted.";
const REMOVE_NOTE =
  "Threads keep their history; sending from them fails until you pick another account. Nothing in the config folder is deleted.";

/** The 32 px button at a row's end (Use, Sign in, Install). */
const ROW_BUTTON = "h-8 rounded-lg px-3 text-ui-base font-medium shadow-hairline";

/** Who the account is signed in as, in a few words: its email, or that it runs on a key. */
const signedInAs = (a: Account): string => (a.apiKey === true ? "API key" : (a.identity?.email ?? "Signed in"));

/**
 * One agent account (Settings-accounts): its agent's mark, its name, who is signed in on it, and at
 * the end "In use", Use, Sign in or Install. The menu has the rest. What needs the owner (a warning,
 * a replaced setup link, an error, a confirmation) sits under the row, and only then.
 */
export const AccountRow = memo(function AccountRow({
  account,
  named = false,
  installed = true,
  onSignIn,
}: {
  readonly account: Account;
  /** The agent's name leads the second line: there is more than one account of it. */
  readonly named?: boolean;
  /** Whether the agent's CLI was found on this Mac. */
  readonly installed?: boolean;
  /** Opens the sign-in dialog, `key` straight on the account's API key. */
  readonly onSignIn: (account: Account, step?: "key") => void;
}) {
  const [mode, setMode] = useState<"view" | "rename" | "confirm-remove">("view");
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState<string | null>(null);
  const [showSetup, setShowSetup] = useState(false);
  const { id, kind } = account;
  const name = accountName(account);
  const signedIn = account.status === "ok";
  const agent = ACCOUNT_KIND_INFO[kind].label;
  const busy = pending !== null;

  /** Runs one account call: its failure shows under the row, its success leaves the watch to update. */
  const run = async (what: string, f: () => Promise<CallResult<unknown, unknown>>): Promise<boolean> => {
    setPending(what);
    setError(null);
    setChecked(null);
    const r = await f();
    setPending(null);
    if (!r.ok) setError(failureCopy(r.error));
    return r.ok;
  };

  // A signed-in account whose login this server has not read yet (it keeps it in memory only, so
  // after a restart): read it once, as Check would. Never for an account that needs a sign-in.
  const autoChecked = useRef(false);
  useEffect(() => {
    if (autoChecked.current || account.status !== "ok" || account.identity !== null || account.apiKey === true) return;
    autoChecked.current = true;
    // Identity only: a failed background read never marks the account as needing a sign-in.
    void run("check", () => call((c) => c.CheckAccountLogin({ accountId: id, identityOnly: true })));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per mounted row
  }, [account.status, account.identity, id]);

  /** A key is asked of its provider; a login of the agent's own `auth status`. */
  const check = async (): Promise<void> => {
    if (account.apiKey !== true) return void (await run("check", () => call((c) => c.CheckAccountLogin({ accountId: id }))));
    setPending("check");
    setError(null);
    setChecked(null);
    const r = await call((c) => c.TestAgentApiKey({ accountId: id }));
    setPending(null);
    if (!r.ok) setError(credentialErrorCopy(r.error));
    else if (r.value.lastTest?.ok === false) setError(r.value.lastTest.message);
    else setChecked(r.value.lastTest?.message ?? null);
  };
  const rename = async (next: string): Promise<void> => {
    const trimmed = next.trim();
    setMode("view");
    if (trimmed !== "" && trimmed !== name) await run("rename", () => call((c) => c.RenameAccount({ accountId: id, name: trimmed })));
  };
  const use = (): void => void run("default", () => call((c) => c.SetDefaultAccount({ kind, accountId: id })));

  // The server never removes a seeded account, nor the one in use.
  const removable = !account.isDefault && id !== DEFAULT_CLAUDE_ACCOUNT_ID && id !== DEFAULT_CODEX_ACCOUNT_ID && !SEEDED_AGENT_ACCOUNT_IDS.includes(id);
  // Only these have an installer of their own (`INSTALL_COMMANDS`); Claude's CLI ships with the app.
  const installable = !installed && !signedIn && (kind === "codex" || kind === "antigravity" || (isMoreAgent(kind) && ACCOUNT_KIND_INFO[kind].installUrl === undefined));
  const who = signedIn ? signedInAs(account) : installed ? "Not signed in" : "Not installed";
  const plan = account.identity?.plan;
  const title = [agent, who, account.identity?.name, account.identity?.orgName, plan == null ? null : `${plan.charAt(0).toUpperCase()}${plan.slice(1)} plan`]
    .filter((s) => s != null)
    .join(" · ");
  const hasSetup = (account.configDir !== null && account.mcpShare !== null) || (account.shareSetup && account.links.length > 0);
  // "missing" is an owner with no MCP servers: nothing to say. The rest means theirs are not shared.
  const shareBroken = account.mcpShare?.reason != null && account.mcpShare.reason !== "missing";
  const replaced = account.links.some((l) => l.state === "replaced");

  return (
    <div data-testid={`account-row-${id}`} data-account-id={id} data-default={account.isDefault} data-status={account.status} className="min-w-0">
      <div className="flex h-15 min-w-0 items-center gap-3 pr-2.5 pl-3.5">
        <AgentMark kind={kind} className="size-9 rounded-lg" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          {mode === "rename" ? (
            <Input
              data-testid={`account-rename-${id}`}
              aria-label="Account name"
              autoFocus
              defaultValue={name}
              maxLength={ACCOUNT_NAME_MAX}
              className="h-7 max-w-60"
              onFocus={(e) => e.target.select()}
              onBlur={(e) => void rename(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void rename(e.currentTarget.value);
                if (e.key !== "Escape") return;
                // Leaves the name as it was, and Settings open.
                e.stopPropagation();
                setMode("view");
              }}
            />
          ) : (
            <span data-testid={`account-name-${id}`} title={name} className="truncate text-ui-md font-semibold text-text">
              {name}
            </span>
          )}
          <span data-testid={`account-details-${id}`} title={title} className="truncate text-ui-sm text-text-muted">
            {named ? `${agent} · ` : ""}
            <span data-testid={`account-status-${id}`} data-status={account.status}>
              {pending === "check" ? "Checking…" : who}
            </span>
          </span>
        </div>
        {signedIn && account.isDefault ? (
          <span data-testid={`account-default-badge-${id}`} className="inline-flex shrink-0 items-center gap-1.5 px-1.5 text-ui-base font-medium text-text">
            <Icon name="check" size="sm" aria-hidden="true" />
            In use
          </span>
        ) : signedIn ? (
          <Button data-testid={`account-default-${id}`} variant="outline" className={ROW_BUTTON} aria-label={`Use ${name}`} title="New threads start on it" disabled={busy} onClick={use}>
            Use
          </Button>
        ) : installable ? (
          <Button data-testid={`account-install-${id}`} variant="outline" className={ROW_BUTTON} aria-label={`Install ${agent}`} onClick={() => openAccountTerminal(id, "install")}>
            Install
          </Button>
        ) : !installed ? null : (
          <Button data-testid={`account-login-${id}`} variant="outline" className={ROW_BUTTON} aria-label={`Sign in to ${name}`} onClick={() => onSignIn(account)}>
            Sign in
          </Button>
        )}
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button data-testid={`account-more-${id}`} aria-label={`More for ${name}`} variant="ghost" size="icon-sm" className="size-7 text-text-muted">
              <Icon name="more" size="sm" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem data-testid={`account-rename-item-${id}`} onSelect={() => setTimeout(() => setMode("rename"))}>
              Rename
            </DropdownMenuItem>
            {kind === "muse" || isMoreAgent(kind) ? null : (
              <DropdownMenuItem data-testid={`account-key-${id}`} onSelect={() => onSignIn(account, "key")}>
                API key
              </DropdownMenuItem>
            )}
            {hasSetup ? (
              <DropdownMenuItem data-testid={`account-setup-${id}`} onSelect={() => setShowSetup((on) => !on)}>
                {account.mcpShare === null ? "Shared setup" : "MCP servers"}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuItem data-testid={`account-check-${id}`} disabled={busy} onSelect={() => void check()}>
              Check sign-in
            </DropdownMenuItem>
            {signedIn || !installed ? (
              <DropdownMenuItem data-testid={`account-login-${id}`} onSelect={() => onSignIn(account)}>
                {signedIn ? "Sign in again" : "Sign in"}
              </DropdownMenuItem>
            ) : null}
            {signedIn && account.apiKey !== true && ACCOUNT_KIND_INFO[kind].noSignOut !== true ? (
              <DropdownMenuItem data-testid={`account-logout-${id}`} onSelect={() => openAccountTerminal(id, "logout")}>
                Sign out
              </DropdownMenuItem>
            ) : null}
            {removable ? (
              <DropdownMenuItem
                data-testid={`account-remove-${id}`}
                variant="destructive"
                onSelect={() => {
                  setError(null);
                  setMode("confirm-remove");
                }}
              >
                Remove
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {/* Under the name, past the mark. */}
      <div className="flex min-w-0 flex-col gap-2 pr-4 pb-3 pl-15.5 text-ui-sm empty:hidden">
        {account.credentialWarning ? (
          <p data-testid={`account-warning-${id}`} className="text-status-warning">
            {CREDENTIAL_WARNING}
          </p>
        ) : null}
        {(showSetup || shareBroken) && account.configDir !== null && account.mcpShare !== null ? (
          <p data-testid="account-mcp-share" data-count={account.mcpShare.count} data-reason={account.mcpShare.reason ?? undefined} className="text-text-muted">
            {mcpShareCopy(account.mcpShare)}
          </p>
        ) : null}
        {account.shareSetup && (showSetup || replaced) ? (
          <ul className="flex flex-col gap-1.5">
            {account.links
              .filter((l) => showSetup || l.state === "replaced")
              .map((link) => (
                <li key={link.entry} className="flex items-center gap-2">
                  <span className="w-28 shrink-0 truncate font-mono text-text-muted">{link.entry}</span>
                  <StatusBadge data-testid={`account-link-${id}-${link.entry}`} data-state={link.state} tone={link.state === "linked" ? "neutral" : "warning"}>
                    {LINK_LABEL[link.state]}
                  </StatusBadge>
                  {link.state === "replaced" ? (
                    <Button
                      data-testid={`account-relink-${id}-${link.entry}`}
                      variant="secondary"
                      size="xs"
                      disabled={busy}
                      onClick={() => void run("relink", () => call((c) => c.RelinkAccountSetup({ accountId: id, entry: link.entry })))}
                    >
                      Re-link
                    </Button>
                  ) : null}
                </li>
              ))}
            {replaced ? <li className="text-ui-xs text-text-muted">{RELINK_NOTE}</li> : null}
          </ul>
        ) : null}
        {checked === null ? null : <p className="text-status-success">{checked}</p>}
        {error === null ? null : (
          <p data-testid={`account-error-${id}`} role="alert" className="text-status-danger">
            {error}
          </p>
        )}
        {mode === "confirm-remove" ? (
          <Confirm testId={`account-remove-confirm-${id}`} question={`Remove "${name}"?`} note={REMOVE_NOTE}>
            <Button data-testid={`account-remove-cancel-${id}`} variant="secondary" size="sm" onClick={() => setMode("view")}>
              Cancel
            </Button>
            <Button
              data-testid={`account-remove-confirm-yes-${id}`}
              variant="danger"
              size="sm"
              disabled={busy}
              onClick={() => void run("remove", () => call((c) => c.RemoveAccount({ accountId: id }))).then((ok) => (ok ? undefined : setMode("view")))}
            >
              Remove account
            </Button>
          </Confirm>
        ) : null}
      </div>
    </div>
  );
});

/** A question under the row: what happens, then the two answers. */
function Confirm({ testId, question, note, children }: { readonly testId: string; readonly question: string; readonly note: string; readonly children: ReactNode }) {
  return (
    <div data-testid={testId} className="flex w-full flex-col gap-2">
      <span className="text-ui-base font-medium text-text">{question}</span>
      <span className="text-text-muted">{note}</span>
      <div className="flex justify-end gap-2 pt-1">{children}</div>
    </div>
  );
}
