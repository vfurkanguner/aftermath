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
import { AccountAvatar, AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardFooter } from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { Meter } from "@/components/ui/progress";
import { StatusBadge, type StatusTone } from "@/components/ui/status";
import { type CallResult, call } from "@/data/connection";
import { openAccountTerminal } from "@/dock/panel-openers";
import type { PlanChip } from "@/usage/plan-math";
import { methodLabel } from "./agent-providers";

export const STATUS_LABEL: Readonly<Record<AccountStatus, string>> = {
  ok: "Signed in",
  "needs-login": "Needs sign-in",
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
const FAILED_COPY = "That did not work. Check that Aftermath is connected, then try again.";
const CREDENTIAL_WARNING =
  "Not this account's login: the agent reported a credential from somewhere else. Sign in again to give this account its own.";
const RELINK_NOTE =
  "Re-link renames the file that replaced the link to <name>.aftermath-unlinked-<time> and links it again. Nothing is deleted.";
const REMOVE_NOTE =
  "Chats keep their history; sending from them fails until you pick another account. Nothing in the config folder is deleted.";
const NEEDS_SIGN_IN_NOTE = "Sign in to use this account: its own login opens in a terminal.";
const READ_LOGIN_NOTE = "Press Check to see who is signed in.";
const READING_LOGIN = "Reading the login…";
const NO_PLAN_YET = "Plan left appears after its first turn.";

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

/** Who the account is signed in as, as the agent reports it: email, then organization and plan. */
function AccountIdentityLine({ accountId, identity }: { accountId: string; identity: AccountIdentity }) {
  const details = [identity.orgName, identity.plan === null ? null : planLabel(identity.plan)].filter(
    (d): d is string => d !== null,
  );
  return (
    <span data-testid={`account-identity-${accountId}`}>
      <span data-testid={`account-email-${accountId}`}>{identity.email ?? "Signed in (no email reported)"}</span>
      {details.length > 0 ? ` · ${details.join(" · ")}` : null}
    </span>
  );
}

/** A question in place of a card's actions: what happens, then the two answers. */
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
    <div data-testid={testId} className="flex w-full flex-col gap-2">
      <span className="text-ui-base font-medium text-text">{question}</span>
      <span className="text-ui-sm text-text-muted">{note}</span>
      <div className="flex justify-end gap-2 pt-1">{children}</div>
    </div>
  );
}

/** The account's plan left with the shared meter (the sidebar chip's window), or why there is none. */
function UsageLine({ accountId, usage, apiKey }: { accountId: string; usage: PlanChip | null; apiKey: boolean }) {
  if (apiKey) return null;
  if (usage === null) {
    return (
      <p data-testid={`account-usage-${accountId}`} data-has-data="false" className="text-ui-sm text-text-muted">
        {NO_PLAN_YET}
      </p>
    );
  }
  const left = usage.windows.find((w) => w.window === usage.window)?.left ?? null;
  return (
    <div data-testid={`account-usage-${accountId}`} data-has-data="true" data-tone={usage.tone} className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-3 text-ui-sm">
        <span className="text-text-muted">Plan left</span>
        <span className="tabular-nums text-text">{usage.text}</span>
      </div>
      {left === null ? null : <Meter value={left} tone={usage.tone} aria-label="Plan left" valueText={usage.text} />}
    </div>
  );
}

type Mode = "view" | "confirm-remove" | "confirm-login";

/**
 * Signing in again on a signed-in account replaces that account's login (the default account's is
 * the owner's own `~/.claude` one): a second login belongs in a new account instead.
 */
const RELOGIN_NOTE =
  "Signing in again replaces this account's login. To use another login side by side, add another account and sign in there.";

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

/**
 * One agent account as a card (UI 13): avatar with the agent's mark, name and who the agent says
 * is signed in, how it signs in, the default marker, plan left, then Sign in again / Set default /
 * Remove. Setup links and MCP sharing sit under it when they say something.
 */
export const AccountRow = memo(function AccountRow({
  account,
  usage = null,
}: {
  readonly account: Account;
  readonly usage?: PlanChip | null;
}) {
  const [mode, setMode] = useState<Mode>("view");
  const label = accountLabel(account);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** Runs one account call: its failure shows on the card, its success leaves the watch to update. */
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

  // A signed-in account whose login this server has not read yet (it keeps it in memory only, so
  // after a restart): read it once, as Check would. Never for an account that needs a sign-in.
  const autoChecked = useRef(false);
  useEffect(() => {
    if (autoChecked.current || account.status !== "ok" || account.identity !== null) return;
    autoChecked.current = true;
    // Identity only: a failed background read never marks the account as needing a sign-in.
    void run("check", () => call((c) => c.CheckAccountLogin({ accountId: account.id, identityOnly: true })));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per mounted card
  }, [account.status, account.identity, account.id]);

  const avatarName = account.identity?.email ?? label;
  const method = methodLabel(account.identity);
  const apiKey = method === "API key";
  const signedIn = account.status === "ok";
  return (
    <Card
      data-testid={`account-row-${account.id}`}
      data-account-id={account.id}
      data-default={account.isDefault ? "true" : "false"}
      className="min-w-0"
    >
      <CardBody>
        <ListItem
          className="p-0"
          icon={
            <span className="relative flex size-10 shrink-0">
              <AccountAvatar name={avatarName} seed={account.id} className="size-10 text-ui-sm" />
              <AgentMark kind={account.kind} className="absolute -right-1 -bottom-1 size-5 ring-2 ring-surface" />
            </span>
          }
          title={
            <span className="flex min-w-0 items-center gap-2">
              <span data-testid={`account-name-${account.id}`} className="truncate font-medium">
                {label}
              </span>
              {account.isDefault ? (
                <StatusBadge data-testid={`account-default-badge-${account.id}`} tone="info">
                  Default
                </StatusBadge>
              ) : null}
            </span>
          }
          // The agent leads the line, whatever else it says: with more than one agent, a signed-in
          // card still says whose it is.
          meta={
            <>
              <span data-testid={`account-kind-${account.id}`}>{ACCOUNT_KIND_INFO[account.kind].label}</span>
              {account.identity !== null ? (
                <>
                  {" · "}
                  <AccountIdentityLine accountId={account.id} identity={account.identity} />
                </>
              ) : signedIn ? (
                ` · ${pending === "check" ? READING_LOGIN : READ_LOGIN_NOTE}`
              ) : null}
            </>
          }
          trailing={
            <>
              {method === null ? null : (
                <StatusBadge data-testid={`account-method-${account.id}`} tone="neutral">
                  <Icon name={apiKey ? "key" : "account"} size="sm" />
                  {method}
                </StatusBadge>
              )}
              <StatusBadge
                data-testid={`account-status-${account.id}`}
                data-status={account.status}
                tone={STATUS_TONE[account.status]}
                dot
              >
                {STATUS_LABEL[account.status]}
              </StatusBadge>
            </>
          }
        />

        {signedIn ? (
          <UsageLine accountId={account.id} usage={usage} apiKey={apiKey} />
        ) : account.status === "needs-login" ? (
          <p className="text-ui-sm text-status-warning">{NEEDS_SIGN_IN_NOTE}</p>
        ) : null}

        {account.credentialWarning ? (
          <p data-testid={`account-warning-${account.id}`} className="text-ui-sm text-status-warning">
            {CREDENTIAL_WARNING}
          </p>
        ) : null}

        {account.configDir !== null && account.mcpShare !== null ? (
          <p
            data-testid="account-mcp-share"
            data-count={account.mcpShare.count}
            data-reason={account.mcpShare.reason ?? undefined}
            className="text-ui-sm text-text-muted"
          >
            {mcpShareCopy(account.mcpShare)}
          </p>
        ) : null}

        {account.shareSetup && account.links.length > 0 ? (
          <ul className="flex flex-col gap-1.5">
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

        {account.kind === "codex" ? <CodexApiKey accountId={account.id} onError={setError} /> : null}

        {error === null ? null : (
          <p data-testid={`account-error-${account.id}`} role="alert" className="text-ui-sm text-status-danger">
            {error}
          </p>
        )}
      </CardBody>

      <CardFooter className={mode === "view" ? "justify-start" : undefined}>
        {mode === "confirm-login" ? (
          <ConfirmCard testId={`account-login-confirm-${account.id}`} question={`Replace the login of "${label}"?`} note={RELOGIN_NOTE}>
            <Button data-testid={`account-login-cancel-${account.id}`} variant="secondary" size="sm" onClick={() => setMode("view")}>
              Cancel
            </Button>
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
          </ConfirmCard>
        ) : mode === "confirm-remove" ? (
          <ConfirmCard testId={`account-remove-confirm-${account.id}`} question={`Remove "${label}"?`} note={REMOVE_NOTE}>
            <Button data-testid={`account-remove-cancel-${account.id}`} variant="secondary" size="sm" onClick={() => setMode("view")}>
              Cancel
            </Button>
            <Button
              data-testid={`account-remove-confirm-yes-${account.id}`}
              variant="danger"
              size="sm"
              disabled={busy}
              onClick={() => void remove()}
            >
              Remove account
            </Button>
          </ConfirmCard>
        ) : (
          <>
            <Button
              data-testid={`account-login-${account.id}`}
              variant={signedIn ? "secondary" : "default"}
              size="sm"
              onClick={() => {
                // A signed-in account asks first: this would replace its login, not add one.
                if (signedIn) {
                  setError(null);
                  setMode("confirm-login");
                } else openAccountTerminal(account.id, "login");
              }}
            >
              {signedIn ? "Sign in again" : "Sign in"}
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
            {account.isDefault ? null : (
              <Button
                data-testid={`account-default-${account.id}`}
                aria-label={`Use ${label} as the default ${ACCOUNT_KIND_INFO[account.kind].label} account`}
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void run("default", () =>
                    call((c) => c.SetDefaultAccount({ kind: account.kind, accountId: account.id })),
                  )
                }
              >
                Set default
              </Button>
            )}
            <Button
              data-testid={`account-check-${account.id}`}
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void run("check", () => call((c) => c.CheckAccountLogin({ accountId: account.id })))}
            >
              {pending === "check" ? "Checking…" : "Check"}
            </Button>
            {signedIn ? (
              <Button
                data-testid={`account-logout-${account.id}`}
                variant="ghost"
                size="sm"
                onClick={() => openAccountTerminal(account.id, "logout")}
              >
                Sign out
              </Button>
            ) : null}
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
          </>
        )}
      </CardFooter>
    </Card>
  );
});
