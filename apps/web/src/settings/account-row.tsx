import type {
  Account,
  AccountIdentity,
  AccountInvalidReason,
  AccountMcpShare,
  AccountStatus,
  LinkState,
  McpShareReason,
} from "@aftermath/contracts";
import { ACCOUNT_KIND_INFO } from "@aftermath/contracts";
import { memo, useEffect, useRef, useState } from "react";
import { type CallResult, call } from "@/data/connection";
import { openAccountTerminal } from "@/dock/panel-openers";
import { cn } from "@/lib/utils";
import { ActionButton } from "./controls";

export const STATUS_LABEL: Readonly<Record<AccountStatus, string>> = {
  ok: "Logged in",
  "needs-login": "Needs login",
  unknown: "Unknown",
};
const STATUS_TONE: Readonly<Record<AccountStatus, string>> = {
  ok: "text-ok",
  "needs-login": "text-warn",
  unknown: "text-text-muted",
};
export const LINK_LABEL: Readonly<Record<LinkState, string>> = {
  linked: "Linked",
  "missing-source": "Source missing",
  replaced: "Replaced",
  absent: "Not set up",
};
export const INVALID_COPY: Readonly<Record<AccountInvalidReason, string>> = {
  name: "The name must be 1 to 40 characters.",
  limit: "The account limit is reached. Remove one first.",
  "config-dir":
    "That config folder cannot be used (it must be an absolute, unused folder outside ~/.claude).",
  kind: "That account is not for this agent.",
  removed: "This account was removed.",
  "in-use": "This account is in use and cannot be changed that way.",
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
const FAILED_COPY = "That did not work. Try again.";
const CREDENTIAL_WARNING =
  "Not this account's login: the agent reported a credential from somewhere else.";
const RELINK_NOTE =
  "Re-link renames the file that replaced the link to <name>.aftermath-unlinked-<time> and links it again. Nothing is deleted.";
const REMOVE_NOTE =
  "Chats keep their history; sending from them fails until you pick another account. Nothing in the config folder is deleted.";

const tagOf = (e: unknown): string | null =>
  typeof e === "object" && e !== null && "_tag" in e ? String((e as { _tag: unknown })._tag) : null;

/** Copy for a failed account call: the server's reason when it gave one. */
export const failureCopy = (error: unknown): string => {
  if (tagOf(error) === "AccountInvalid") {
    const reason = (error as { reason: AccountInvalidReason }).reason;
    return INVALID_COPY[reason] ?? FAILED_COPY;
  }
  return FAILED_COPY;
};

/** `max` → `Max`; the CLI's plan names are lower-case words. */
const planLabel = (plan: string): string => `${plan.charAt(0).toUpperCase()}${plan.slice(1)} plan`;
const AUTH_METHOD_LABEL: Readonly<Record<string, string>> = {
  "claude.ai": "Claude account",
  api_key: "API key",
  console: "Console account",
};

/** Who the account is logged in as: email, then organization, plan and login kind. */
function AccountIdentityLine({ accountId, identity }: { accountId: string; identity: AccountIdentity }) {
  const details = [
    identity.orgName,
    identity.plan === null ? null : planLabel(identity.plan),
    identity.authMethod === null ? null : (AUTH_METHOD_LABEL[identity.authMethod] ?? identity.authMethod),
  ].filter((d): d is string => d !== null);
  const initial = (identity.email ?? identity.orgName ?? "?").charAt(0).toUpperCase();
  return (
    <div data-testid={`account-identity-${accountId}`} className="flex items-center gap-2.5 pl-7">
      <span
        aria-hidden="true"
        className="flex size-7 shrink-0 items-center justify-center rounded-full bg-surface-2 text-xs font-medium text-text"
      >
        {initial}
      </span>
      <div className="flex min-w-0 flex-col">
        <span data-testid={`account-email-${accountId}`} className="truncate text-[13px] text-text">
          {identity.email ?? "Logged in (no email reported)"}
        </span>
        {details.length > 0 ? (
          <span className="truncate text-xs text-text-muted">{details.join(" · ")}</span>
        ) : null}
      </div>
    </div>
  );
}

type Mode = "view" | "rename" | "confirm-remove" | "confirm-login";

/**
 * Logging in again on a logged-in account replaces that account's login (the default account's is
 * the owner's own `~/.claude` one): a second login belongs in a new account instead.
 */
const RELOGIN_NOTE =
  "Logging in again replaces this account's login. To use another login side by side, add another account below and log in there.";

/** One account: name, kind, status, default, setup links and its actions. */
export const AccountRow = memo(function AccountRow({ account }: { readonly account: Account }) {
  const [mode, setMode] = useState<Mode>("view");
  const [draft, setDraft] = useState(account.name);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** Runs one account call: its failure shows on the row, its success leaves the watch to update. */
  const run = async (
    what: string,
    f: () => Promise<CallResult<unknown, unknown>>,
  ): Promise<boolean> => {
    setPending(what);
    setError(null);
    const r = await f();
    setPending(null);
    if (!r.ok) setError(failureCopy(r.error));
    return r.ok;
  };

  const rename = async (): Promise<void> => {
    const ok = await run("rename", () =>
      call((c) => c.RenameAccount({ accountId: account.id, name: draft.trim() })),
    );
    if (ok) setMode("view");
  };
  const remove = async (): Promise<void> => {
    const ok = await run("remove", () => call((c) => c.RemoveAccount({ accountId: account.id })));
    if (!ok) setMode("view");
  };
  const busy = pending !== null;

  // A logged-in account whose login this server has not read yet (it keeps it in memory only, so
  // after a restart): read it once, as Check would. Never for an account that needs a login.
  const autoChecked = useRef(false);
  useEffect(() => {
    if (autoChecked.current || account.status !== "ok" || account.identity !== null) return;
    autoChecked.current = true;
    // Identity only: a failed background read never marks the account as needing a login.
    void run("check", () => call((c) => c.CheckAccountLogin({ accountId: account.id, identityOnly: true })));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per mounted row
  }, [account.status, account.identity, account.id]);

  return (
    <div
      data-testid={`account-row-${account.id}`}
      data-account-id={account.id}
      data-default={account.isDefault ? "true" : "false"}
      className="flex flex-col gap-2 px-4 py-3"
    >
      <div className="flex items-center gap-3">
        <input
          type="radio"
          name={`account-default-${account.kind}`}
          data-testid={`account-default-${account.id}`}
          aria-label={`Use ${account.name} as the default ${account.kind} account`}
          checked={account.isDefault}
          disabled={busy}
          onChange={() =>
            void run("default", () =>
              call((c) => c.SetDefaultAccount({ kind: account.kind, accountId: account.id })),
            )
          }
          className="am-radio"
        />
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {mode === "rename" ? (
            <input
              data-testid={`account-name-input-${account.id}`}
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") setMode("view");
                if (e.key === "Enter" && !busy) void rename();
              }}
              className="h-7 min-w-0 flex-1 rounded-md border border-border bg-bg px-2 text-[13px] text-text outline-none focus:border-ring"
            />
          ) : (
            <span className="truncate text-[13px] font-medium text-text">{account.name}</span>
          )}
          <span className="shrink-0 rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-text-muted">
            {ACCOUNT_KIND_INFO[account.kind].label}
          </span>
          <span
            data-testid={`account-status-${account.id}`}
            data-status={account.status}
            className={cn("shrink-0 text-xs", STATUS_TONE[account.status])}
          >
            {STATUS_LABEL[account.status]}
          </span>
        </div>
      </div>

      {account.identity !== null ? (
        <AccountIdentityLine accountId={account.id} identity={account.identity} />
      ) : account.status === "ok" ? (
        <div className="pl-7 text-xs text-text-muted">
          {pending === "check" ? "Reading the login…" : "Press Check to see who is logged in."}
        </div>
      ) : null}

      {account.credentialWarning ? (
        <div data-testid={`account-warning-${account.id}`} className="text-xs text-warn">
          {CREDENTIAL_WARNING}
        </div>
      ) : null}

      {account.configDir !== null && account.mcpShare !== null ? (
        <div
          data-testid="account-mcp-share"
          data-count={account.mcpShare.count}
          data-reason={account.mcpShare.reason ?? undefined}
          className="text-xs text-text-muted"
        >
          {mcpShareCopy(account.mcpShare)}
        </div>
      ) : null}

      {account.shareSetup && account.links.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {account.links.map((link) => (
            <li key={link.entry} className="flex items-center gap-2 text-xs">
              <span className="w-28 shrink-0 truncate font-mono text-text-muted">{link.entry}</span>
              <span
                data-testid={`account-link-${account.id}-${link.entry}`}
                data-state={link.state}
                className={cn(link.state === "linked" ? "text-text-muted" : "text-warn")}
              >
                {LINK_LABEL[link.state]}
              </span>
              {link.state === "replaced" ? (
                <ActionButton
                  testId={`account-relink-${account.id}-${link.entry}`}
                  disabled={busy}
                  onClick={() =>
                    void run("relink", () =>
                      call((c) =>
                        c.RelinkAccountSetup({ accountId: account.id, entry: link.entry }),
                      ),
                    )
                  }
                >
                  Re-link
                </ActionButton>
              ) : null}
            </li>
          ))}
          {account.links.some((l) => l.state === "replaced") ? (
            <li className="text-[11px] text-text-muted">{RELINK_NOTE}</li>
          ) : null}
        </ul>
      ) : null}

      {mode === "confirm-login" ? (
        <div
          data-testid={`account-login-confirm-${account.id}`}
          className="flex flex-col gap-2 rounded-md border border-border bg-surface-2 px-3 py-2"
        >
          <span className="text-xs text-text">
            {`Replace the login of "${account.name}"${account.identity?.email ? ` (${account.identity.email})` : ""}?`}
          </span>
          <span className="text-[11px] text-text-muted">{RELOGIN_NOTE}</span>
          <div className="flex gap-2">
            <ActionButton
              testId={`account-login-confirm-yes-${account.id}`}
              onClick={() => {
                setMode("view");
                openAccountTerminal(account.id, "login");
              }}
            >
              Replace login
            </ActionButton>
            <ActionButton testId={`account-login-cancel-${account.id}`} onClick={() => setMode("view")}>
              Cancel
            </ActionButton>
          </div>
        </div>
      ) : mode === "confirm-remove" ? (
        <div
          data-testid={`account-remove-confirm-${account.id}`}
          className="flex flex-col gap-2 rounded-md border border-border bg-surface-2 px-3 py-2"
        >
          <span className="text-xs text-text">{`Remove "${account.name}"?`}</span>
          <span className="text-[11px] text-text-muted">{REMOVE_NOTE}</span>
          <div className="flex gap-2">
            <ActionButton
              testId={`account-remove-confirm-yes-${account.id}`}
              danger
              disabled={busy}
              onClick={() => void remove()}
            >
              Remove account
            </ActionButton>
            <ActionButton
              testId={`account-remove-cancel-${account.id}`}
              onClick={() => setMode("view")}
            >
              Cancel
            </ActionButton>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {mode === "rename" ? (
            <>
              <ActionButton
                testId={`account-rename-save-${account.id}`}
                disabled={busy}
                onClick={() => void rename()}
              >
                Save name
              </ActionButton>
              <ActionButton
                onClick={() => {
                  setDraft(account.name);
                  setMode("view");
                }}
              >
                Cancel
              </ActionButton>
            </>
          ) : (
            <>
              <ActionButton
                testId={`account-login-${account.id}`}
                onClick={() => {
                  // A logged-in account asks first: this would replace its login, not add one.
                  if (account.status === "ok") {
                    setError(null);
                    setMode("confirm-login");
                  } else openAccountTerminal(account.id, "login");
                }}
              >
                Log in
              </ActionButton>
              <ActionButton
                testId={`account-logout-${account.id}`}
                onClick={() => openAccountTerminal(account.id, "logout")}
              >
                Log out
              </ActionButton>
              <ActionButton
                testId={`account-check-${account.id}`}
                disabled={busy}
                onClick={() =>
                  void run("check", () =>
                    call((c) => c.CheckAccountLogin({ accountId: account.id })),
                  )
                }
              >
                {pending === "check" ? "Checking…" : "Check"}
              </ActionButton>
              <ActionButton
                testId={`account-rename-${account.id}`}
                onClick={() => {
                  setDraft(account.name);
                  setError(null);
                  setMode("rename");
                }}
              >
                Rename
              </ActionButton>
              {account.isDefault ? null : (
                <ActionButton
                  testId={`account-remove-${account.id}`}
                  danger
                  onClick={() => {
                    setError(null);
                    setMode("confirm-remove");
                  }}
                >
                  Remove
                </ActionButton>
              )}
            </>
          )}
        </div>
      )}
      {error === null ? null : (
        <div
          data-testid={`account-error-${account.id}`}
          role="alert"
          className="text-xs text-danger"
        >
          {error}
        </div>
      )}
    </div>
  );
});
