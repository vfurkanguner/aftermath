import type {
  Account,
  AccountIdentity,
  AccountInvalidReason,
  AccountMcpShare,
  AccountStatus,
  LinkState,
  McpShareReason,
} from "@aftermath/contracts";
import { ACCOUNT_KIND_INFO, accountLabel, API_KEY_MAX } from "@aftermath/contracts";
import { memo, type ReactNode, useEffect, useRef, useState } from "react";
import { AccountAvatar } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { StatusBadge, type StatusTone } from "@/components/ui/status";
import { type CallResult, call } from "@/data/connection";
import { openAccountTerminal } from "@/dock/panel-openers";

export const STATUS_LABEL: Readonly<Record<AccountStatus, string>> = {
  ok: "Logged in",
  "needs-login": "Needs login",
  unknown: "Unknown",
};
export const STATUS_TONE: Readonly<Record<AccountStatus, StatusTone>> = {
  ok: "success",
  "needs-login": "warning",
  unknown: "neutral",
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
  "api-key": "That API key cannot be stored (no spaces; it needs Aftermath's data key).",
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
  return (
    <span data-testid={`account-identity-${accountId}`}>
      <span data-testid={`account-email-${accountId}`}>{identity.email ?? "Logged in (no email reported)"}</span>
      {details.length > 0 ? ` · ${details.join(" · ")}` : null}
    </span>
  );
}

/** A question in place of a row's actions: what happens, then the two answers. */
function ConfirmCard({
  testId,
  question,
  note,
  children,
}: {
  readonly testId: string;
  readonly question: string;
  readonly note: string;
  readonly children: ReactNode;
}) {
  return (
    <Card data-testid={testId} className="gap-2 bg-surface-2 p-3">
      <span className="text-ui-base font-medium text-text">{question}</span>
      <span className="text-ui-sm text-text-muted">{note}</span>
      <div className="flex gap-2 pt-1">{children}</div>
    </Card>
  );
}

type Mode = "view" | "confirm-remove" | "confirm-login";

/**
 * Logging in again on a logged-in account replaces that account's login (the default account's is
 * the owner's own `~/.claude` one): a second login belongs in a new account instead.
 */
const RELOGIN_NOTE =
  "Logging in again replaces this account's login. To use another login side by side, add another account below and log in there.";

/** One account: name, kind, status, default, setup links and its actions. */
/** Shown while a Codex account is not logged in: the CLI may simply be missing. */
const INSTALL_CLI_HINT = "Not installed yet? Runs `npm install -g @openai/codex` in a terminal; then Log in.";

const API_KEY_COPY = {
  title: "Sign in",
  hint: "Use your own Codex CLI login (Log in runs `codex login`: browser or device code), or an OpenAI API key. Aftermath never reads the CLI's credential files; a key is stored sealed and never shown again.",
  placeholder: "OpenAI API key (sk-…)",
  set: "An API key is set: Codex uses it instead of the CLI login.",
  save: "Save key",
  clear: "Remove key",
} as const;

/** A Codex account's API-key sign-in: write-only (the server says only whether one is set). */
function CodexApiKey({ accountId, onError }: { accountId: string; onError: (copy: string | null) => void }) {
  const [set, setSet] = useState<boolean | null>(null);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void call((c) => c.GetAccountApiKey({ accountId })).then((r) => {
      if (live && r.ok) setSet(r.value.set);
    });
    return () => {
      live = false;
    };
  }, [accountId]);
  const save = async (apiKey: string): Promise<void> => {
    setBusy(true);
    onError(null);
    const r = await call((c) => c.SetAccountApiKey({ accountId, apiKey }));
    setBusy(false);
    if (!r.ok) {
      onError(failureCopy(r.error));
      return;
    }
    setSet(r.value.set);
    setValue("");
  };
  return (
    <div data-testid={`account-api-key-${accountId}`} className="flex flex-col gap-1.5">
      <span className="text-ui-sm text-text">{API_KEY_COPY.title}</span>
      <span className="text-ui-xs text-text-muted">{API_KEY_COPY.hint}</span>
      {set === true ? (
        <span data-testid={`account-api-key-set-${accountId}`} className="text-ui-xs text-text-muted">
          {API_KEY_COPY.set}
        </span>
      ) : null}
      <div className="flex items-center gap-2">
        <Input
          type="password"
          data-testid={`account-api-key-input-${accountId}`}
          aria-label={API_KEY_COPY.placeholder}
          placeholder={API_KEY_COPY.placeholder}
          autoComplete="off"
          spellCheck={false}
          maxLength={API_KEY_MAX}
          value={value}
          disabled={busy}
          onChange={(e) => setValue(e.target.value)}
          className="h-7 flex-1 text-ui-sm"
        />
        <Button
          data-testid={`account-api-key-save-${accountId}`}
          variant="secondary"
          size="sm"
          disabled={busy || value.trim() === ""}
          onClick={() => void save(value)}
        >
          {API_KEY_COPY.save}
        </Button>
        {set === true ? (
          <Button
            data-testid={`account-api-key-clear-${accountId}`}
            variant="secondary"
            size="sm"
            disabled={busy}
            onClick={() => void save("")}
          >
            {API_KEY_COPY.clear}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export const AccountRow = memo(function AccountRow({ account }: { readonly account: Account }) {
  const [mode, setMode] = useState<Mode>("view");
  const label = accountLabel(account);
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

  const avatarName = account.identity?.email ?? label;
  return (
    <div
      data-testid={`account-row-${account.id}`}
      data-account-id={account.id}
      data-default={account.isDefault ? "true" : "false"}
      className="flex flex-col gap-3 px-4 py-3"
    >
      <ListItem
        className="p-0"
        icon={<AccountAvatar name={avatarName} seed={account.id} className="size-8 text-ui-xs" />}
        title={
          <span data-testid={`account-name-${account.id}`} className="font-medium">
            {label}
          </span>
        }
        // The provider leads the line, whatever else it says: once there is more than one kind,
        // a logged-in row still says whose it is.
        meta={
          <>
            <span data-testid={`account-kind-${account.id}`}>{ACCOUNT_KIND_INFO[account.kind].label}</span>
            {account.identity !== null ? (
              <>
                {" · "}
                <AccountIdentityLine accountId={account.id} identity={account.identity} />
              </>
            ) : account.status === "ok" ? (
              pending === "check" ? (
                " · Reading the login…"
              ) : (
                " · Press Check to see who is logged in."
              )
            ) : null}
          </>
        }
        trailing={
          <>
            <StatusBadge
              data-testid={`account-status-${account.id}`}
              data-status={account.status}
              tone={STATUS_TONE[account.status]}
              dot
            >
              {STATUS_LABEL[account.status]}
            </StatusBadge>
            <label className="flex items-center gap-1.5 text-ui-sm text-text-muted">
              <input
                type="radio"
                name={`account-default-${account.kind}`}
                data-testid={`account-default-${account.id}`}
                aria-label={`Use ${label} as the default ${account.kind} account`}
                checked={account.isDefault}
                disabled={busy}
                onChange={() =>
                  void run("default", () =>
                    call((c) => c.SetDefaultAccount({ kind: account.kind, accountId: account.id })),
                  )
                }
                className="am-radio"
              />
              Default
            </label>
          </>
        }
      />

      {account.credentialWarning ? (
        <p data-testid={`account-warning-${account.id}`} className="pl-10 text-ui-sm text-status-warning">
          {CREDENTIAL_WARNING}
        </p>
      ) : null}

      {account.configDir !== null && account.mcpShare !== null ? (
        <p
          data-testid="account-mcp-share"
          data-count={account.mcpShare.count}
          data-reason={account.mcpShare.reason ?? undefined}
          className="pl-10 text-ui-sm text-text-muted"
        >
          {mcpShareCopy(account.mcpShare)}
        </p>
      ) : null}

      {account.shareSetup && account.links.length > 0 ? (
        <ul className="flex flex-col gap-1.5 pl-10">
          {account.links.map((link) => (
            <li key={link.entry} className="flex items-center gap-2 text-ui-sm">
              <span className="w-28 shrink-0 truncate font-mono text-text-muted">{link.entry}</span>
              <StatusBadge
                data-testid={`account-link-${account.id}-${link.entry}`}
                data-state={link.state}
                tone={link.state === "linked" ? "neutral" : "warning"}
              >
                {LINK_LABEL[link.state]}
              </StatusBadge>
              {link.state === "replaced" ? (
                <Button
                  data-testid={`account-relink-${account.id}-${link.entry}`}
                  variant="secondary"
                  size="xs"
                  disabled={busy}
                  onClick={() =>
                    void run("relink", () =>
                      call((c) => c.RelinkAccountSetup({ accountId: account.id, entry: link.entry })),
                    )
                  }
                >
                  Re-link
                </Button>
              ) : null}
            </li>
          ))}
          {account.links.some((l) => l.state === "replaced") ? (
            <li className="text-ui-xs text-text-muted">{RELINK_NOTE}</li>
          ) : null}
        </ul>
      ) : null}

      <div className="pl-10">
        {mode === "confirm-login" ? (
          <ConfirmCard testId={`account-login-confirm-${account.id}`} question={`Replace the login of "${label}"?`} note={RELOGIN_NOTE}>
            <Button
              data-testid={`account-login-confirm-yes-${account.id}`}
              variant="default"
              size="sm"
              onClick={() => {
                setMode("view");
                openAccountTerminal(account.id, "login");
              }}
            >
              Replace login
            </Button>
            <Button data-testid={`account-login-cancel-${account.id}`} variant="secondary" size="sm" onClick={() => setMode("view")}>
              Cancel
            </Button>
          </ConfirmCard>
        ) : mode === "confirm-remove" ? (
          <ConfirmCard testId={`account-remove-confirm-${account.id}`} question={`Remove "${label}"?`} note={REMOVE_NOTE}>
            <Button
              data-testid={`account-remove-confirm-yes-${account.id}`}
              variant="danger"
              size="sm"
              disabled={busy}
              onClick={() => void remove()}
            >
              Remove account
            </Button>
            <Button data-testid={`account-remove-cancel-${account.id}`} variant="secondary" size="sm" onClick={() => setMode("view")}>
              Cancel
            </Button>
          </ConfirmCard>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button
              data-testid={`account-login-${account.id}`}
              variant="secondary"
              size="sm"
              onClick={() => {
                // A logged-in account asks first: this would replace its login, not add one.
                if (account.status === "ok") {
                  setError(null);
                  setMode("confirm-login");
                } else openAccountTerminal(account.id, "login");
              }}
            >
              Log in
            </Button>
            <Button
              data-testid={`account-logout-${account.id}`}
              variant="secondary"
              size="sm"
              onClick={() => openAccountTerminal(account.id, "logout")}
            >
              Log out
            </Button>
            {account.kind === "codex" && account.status !== "ok" ? (
              <Button
                data-testid={`account-install-${account.id}`}
                variant="secondary"
                size="sm"
                title={INSTALL_CLI_HINT}
                onClick={() => openAccountTerminal(account.id, "install")}
              >
                Install Codex CLI
              </Button>
            ) : null}
            <Button
              data-testid={`account-check-${account.id}`}
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void run("check", () => call((c) => c.CheckAccountLogin({ accountId: account.id })))}
            >
              {pending === "check" ? "Checking…" : "Check"}
            </Button>
            {account.isDefault ? null : (
              <Button
                data-testid={`account-remove-${account.id}`}
                variant="danger"
                size="sm"
                className="ml-auto"
                onClick={() => {
                  setError(null);
                  setMode("confirm-remove");
                }}
              >
                Remove
              </Button>
            )}
          </div>
        )}
      </div>
      {account.kind === "codex" ? (
        <div className="pl-10">
          <CodexApiKey accountId={account.id} onError={setError} />
        </div>
      ) : null}
      {error === null ? null : (
        <p data-testid={`account-error-${account.id}`} role="alert" className="pl-10 text-ui-sm text-status-danger">
          {error}
        </p>
      )}
    </div>
  );
});
