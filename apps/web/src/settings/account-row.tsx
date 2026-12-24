import type {
  Account,
  AccountIdentity,
  AccountInvalidReason,
  AccountMcpShare,
  AccountStatus,
  AntigravitySignInMethod,
  AntigravitySignInState,
  LinkState,
  McpShareReason,
} from "@aftermath/contracts";
import {
  ACCOUNT_KIND_INFO,
  accountLabel,
  API_KEY_MAX,
  DEFAULT_CLAUDE_ACCOUNT_ID,
  DEFAULT_CODEX_ACCOUNT_ID,
  GCP_FIELD_MAX,
  SEEDED_AGENT_ACCOUNT_IDS,
} from "@aftermath/contracts";
import { memo, type ReactNode, useEffect, useRef, useState } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { AccountAvatar } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Meter } from "@/components/ui/progress";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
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
  "Threads keep their history; sending from them fails until you pick another account. Nothing in the config folder is deleted.";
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

/** Shown while an Antigravity account is not signed in: agy may simply be missing. */
const INSTALL_AGY_HINT = "Not installed yet? Runs Google's own installer (antigravity.google/cli/install.sh) in a terminal; then Sign in.";
const LOGIN_CODE_HINT = "On a remote server: agy prints a link; open it anywhere, then paste the code from Google's page into the terminal.";

const AGY_COPY = {
  title: "Sign in",
  hint: "Google account: Antigravity's own login (Sign in). Or a Gemini API key, or a Vertex AI project. Aftermath never reads agy's credentials; a key is stored sealed and never shown again.",
  rules:
    "Antigravity applies its own permission rules and MCP servers (~/.gemini/config) before Aftermath's approvals, so it runs cards and reviews only with the sandbox on.",
  methods: { google: "Google account", "gemini-api-key": "Gemini API key", vertex: "Vertex AI" } satisfies Record<AntigravitySignInMethod, string>,
  key: "Gemini API key",
  vertexKey: "API key (optional: else Application Default Credentials)",
  project: "Google Cloud project",
  location: "Location (us-central1, global…)",
  keySet: "A key is set.",
  save: "Save",
} as const;

/**
 * An Antigravity account's sign-in: agy's own Google login, a Gemini API key, or a Vertex AI
 * project. Keys are write-only (the server says only whether one is set).
 */
function AntigravitySignIn({ accountId, onError }: { accountId: string; onError: (copy: string | null) => void }) {
  const [state, setState] = useState<AntigravitySignInState | null>(null);
  const [method, setMethod] = useState<AntigravitySignInMethod>("google");
  const [key, setKey] = useState("");
  const [project, setProject] = useState("");
  const [location, setLocation] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void call((c) => c.GetAntigravitySignIn({ accountId })).then((r) => {
      if (!live || !r.ok) return;
      setState(r.value);
      setMethod(r.value.method);
      setProject(r.value.project ?? "");
      setLocation(r.value.location ?? "");
    });
    return () => {
      live = false;
    };
  }, [accountId]);
  const save = async (next: AntigravitySignInMethod): Promise<void> => {
    setBusy(true);
    onError(null);
    const r = await call((c) =>
      c.SetAntigravitySignIn({
        accountId,
        method: next,
        ...(key.trim() === "" ? {} : { apiKey: key }),
        ...(next === "vertex" ? { project, location } : {}),
      }),
    );
    setBusy(false);
    if (!r.ok) {
      onError(failureCopy(r.error));
      return;
    }
    setState(r.value);
    setKey("");
  };
  const pick = (value: string): void => {
    const next = value as AntigravitySignInMethod;
    setMethod(next);
    // Back to the Google login: what was stored goes at once (nothing to fill in).
    if (next === "google" && state !== null && state.method !== "google") void save("google");
  };
  const needsKey = method === "gemini-api-key" && state?.method !== "gemini-api-key";
  const canSave =
    method === "gemini-api-key" ? !needsKey || key.trim() !== "" : method === "vertex" ? project.trim() !== "" && location.trim() !== "" : false;
  return (
    <div data-testid={`account-agy-signin-${accountId}`} data-method={state?.method ?? "loading"} className="flex flex-col gap-1.5">
      <span className="text-ui-sm text-text">{AGY_COPY.title}</span>
      <span className="text-ui-xs text-text-muted">{AGY_COPY.hint}</span>
      <span data-testid={`account-agy-rules-${accountId}`} className="text-ui-xs text-text-muted">
        {AGY_COPY.rules}
      </span>
      <SegmentedControl aria-label="Antigravity sign-in" value={method} onValueChange={pick}>
        {(Object.keys(AGY_COPY.methods) as AntigravitySignInMethod[]).map((m) => (
          <SegmentedControlItem key={m} value={m} disabled={busy} data-testid={`account-agy-method-${accountId}-${m}`} className="h-6 px-2 text-ui-sm">
            {AGY_COPY.methods[m]}
          </SegmentedControlItem>
        ))}
      </SegmentedControl>
      {method === "google" ? null : (
        <div className="flex flex-col gap-1.5">
          {method === "vertex" ? (
            <div className="flex items-center gap-2">
              <Input
                data-testid={`account-agy-project-${accountId}`}
                aria-label={AGY_COPY.project}
                placeholder={AGY_COPY.project}
                maxLength={GCP_FIELD_MAX}
                spellCheck={false}
                value={project}
                disabled={busy}
                onChange={(e) => setProject(e.target.value)}
                className="h-7 flex-1 text-ui-sm"
              />
              <Input
                data-testid={`account-agy-location-${accountId}`}
                aria-label={AGY_COPY.location}
                placeholder={AGY_COPY.location}
                maxLength={GCP_FIELD_MAX}
                spellCheck={false}
                value={location}
                disabled={busy}
                onChange={(e) => setLocation(e.target.value)}
                className="h-7 flex-1 text-ui-sm"
              />
            </div>
          ) : null}
          {state !== null && state.method === method && state.keySet ? (
            <span data-testid={`account-agy-key-set-${accountId}`} className="text-ui-xs text-text-muted">
              {AGY_COPY.keySet}
            </span>
          ) : null}
          <div className="flex items-center gap-2">
            <Input
              type="password"
              data-testid={`account-agy-key-${accountId}`}
              aria-label={method === "vertex" ? AGY_COPY.vertexKey : AGY_COPY.key}
              placeholder={method === "vertex" ? AGY_COPY.vertexKey : AGY_COPY.key}
              autoComplete="off"
              spellCheck={false}
              maxLength={API_KEY_MAX}
              value={key}
              disabled={busy}
              onChange={(e) => setKey(e.target.value)}
              className="h-7 flex-1 text-ui-sm"
            />
            <Button
              data-testid={`account-agy-save-${accountId}`}
              variant="secondary"
              size="sm"
              disabled={busy || !canSave}
              onClick={() => void save(method)}
            >
              {AGY_COPY.save}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * One agent account as a row of the Agent accounts group (UI v2): avatar, name and the default
 * marker, then the agent, how it signs in, its status and who the agent says is signed in; Check
 * and a More menu (Sign in again / Set default / Sign out / Remove) on the right, Sign in as a
 * button while it needs one. Plan left, setup links, MCP sharing and the confirmations sit under it.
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

  const method = methodLabel(account.identity);
  const apiKey = method === "API key";
  const signedIn = account.status === "ok";
  // The second line truncates in a narrow window (a long agent name such as Antigravity's): its
  // whole text as a tooltip, in the order the line shows it.
  const detailsTitle = [
    ACCOUNT_KIND_INFO[account.kind].label,
    method,
    STATUS_LABEL[account.status],
    ...(account.identity !== null
      ? [account.identity.email ?? "Signed in (no email reported)", account.identity.orgName, account.identity.plan === null ? null : planLabel(account.identity.plan)]
      : signedIn
        ? [pending === "check" ? READING_LOGIN : READ_LOGIN_NOTE]
        : []),
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
  // The server never removes a seeded account (Claude's or Codex's; review finding on UI 13), nor
  // the current default.
  const removable =
    !account.isDefault &&
    account.id !== DEFAULT_CLAUDE_ACCOUNT_ID &&
    account.id !== DEFAULT_CODEX_ACCOUNT_ID &&
    !SEEDED_AGENT_ACCOUNT_IDS.includes(account.id);
  const askRelogin = (): void => {
    // A signed-in account asks first: this would replace its login, not add one.
    setError(null);
    setMode("confirm-login");
  };
  const setDefault = (): void =>
    void run("default", () => call((c) => c.SetDefaultAccount({ kind: account.kind, accountId: account.id })));
  const details = (
    <>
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
      {account.kind === "antigravity" ? <AntigravitySignIn accountId={account.id} onError={setError} /> : null}

      {error === null ? null : (
        <p data-testid={`account-error-${account.id}`} role="alert" className="text-ui-sm text-status-danger">
          {error}
        </p>
      )}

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
      ) : null}
    </>
  );

  return (
    <div
      data-testid={`account-row-${account.id}`}
      data-account-id={account.id}
      data-default={account.isDefault ? "true" : "false"}
      className="flex min-w-0 flex-col gap-2.5 px-4 py-3"
    >
      <div className="flex min-h-10 min-w-0 items-center gap-3">
        <AccountAvatar name={account.identity?.email ?? label} seed={account.id} className="size-8 text-ui-sm" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 items-center gap-2 text-ui-base text-text">
            <span data-testid={`account-name-${account.id}`} title={label} className="truncate">
              {label}
            </span>
            {account.isDefault ? (
              <span
                data-testid={`account-default-badge-${account.id}`}
                className="inline-flex h-4.5 shrink-0 items-center rounded-sm bg-sidebar-hover px-1.5 text-ui-xs text-text-muted"
              >
                Default
              </span>
            ) : null}
          </span>
          {/* The agent leads the line, whatever else it says: with more than one agent, a row still
              says whose it is. Then how it signs in, its status, and who the agent says it is. */}
          <span className="flex min-w-0 items-center gap-1.5 text-ui-sm text-text-muted">
            <AgentLogoMark agent={account.kind} size="sm" />
            <span data-testid={`account-details-${account.id}`} title={detailsTitle} className="truncate">
              <span data-testid={`account-kind-${account.id}`}>{ACCOUNT_KIND_INFO[account.kind].label}</span>
              {method === null ? null : (
                <>
                  {" · "}
                  <span data-testid={`account-method-${account.id}`}>{method}</span>
                </>
              )}
              {" · "}
              <span
                data-testid={`account-status-${account.id}`}
                data-status={account.status}
                className={account.status === "needs-login" ? "text-status-warning" : "text-text"}
              >
                {STATUS_LABEL[account.status]}
              </span>
              {account.identity !== null ? (
                <>
                  {" · "}
                  <AccountIdentityLine accountId={account.id} identity={account.identity} />
                </>
              ) : signedIn ? (
                ` · ${pending === "check" ? READING_LOGIN : READ_LOGIN_NOTE}`
              ) : null}
            </span>
          </span>
        </div>
        {signedIn ? null : (
          <Button data-testid={`account-login-${account.id}`} variant="default" size="sm" onClick={() => openAccountTerminal(account.id, "login")}>
            Sign in
          </Button>
        )}
        {account.kind === "codex" && !signedIn ? (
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
        {account.kind === "antigravity" && !signedIn ? (
          <>
            <Button
              data-testid={`account-login-code-${account.id}`}
              variant="secondary"
              size="sm"
              title={LOGIN_CODE_HINT}
              onClick={() => openAccountTerminal(account.id, "login-code")}
            >
              Sign in with a code
            </Button>
            <Button
              data-testid={`account-install-${account.id}`}
              variant="secondary"
              size="sm"
              title={INSTALL_AGY_HINT}
              onClick={() => openAccountTerminal(account.id, "install")}
            >
              Install Antigravity CLI
            </Button>
          </>
        ) : null}
        <Button
          data-testid={`account-check-${account.id}`}
          variant="ghost"
          size="sm"
          className="font-normal text-text-muted"
          disabled={busy}
          onClick={() => void run("check", () => call((c) => c.CheckAccountLogin({ accountId: account.id })))}
        >
          {pending === "check" ? "Checking…" : "Check"}
        </Button>
        {/* Empty only for a default account that needs a sign-in: its Sign in button is the action. */}
        {signedIn || !account.isDefault ? (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button data-testid={`account-more-${account.id}`} aria-label={`More for ${label}`} variant="ghost" size="icon-xs" className="text-text-muted">
              <Icon name="more" size="sm" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {signedIn ? (
              <DropdownMenuItem data-testid={`account-login-${account.id}`} onSelect={askRelogin}>
                Sign in again
              </DropdownMenuItem>
            ) : null}
            {account.isDefault ? null : (
              <DropdownMenuItem
                data-testid={`account-default-${account.id}`}
                aria-label={`Use ${label} as the default ${ACCOUNT_KIND_INFO[account.kind].label} account`}
                disabled={busy}
                onSelect={setDefault}
              >
                Set default
              </DropdownMenuItem>
            )}
            {signedIn ? (
              <DropdownMenuItem data-testid={`account-logout-${account.id}`} onSelect={() => openAccountTerminal(account.id, "logout")}>
                Sign out
              </DropdownMenuItem>
            ) : null}
            {removable ? (
              <DropdownMenuItem
                data-testid={`account-remove-${account.id}`}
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
        ) : null}
      </div>
      {/* Under the name, past the avatar (32 px + the 12 px gap). */}
      <div className="flex min-w-0 flex-col gap-2 pl-11 empty:hidden">{details}</div>
    </div>
  );
});
