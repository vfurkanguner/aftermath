import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import type { AgentId } from "./domain.js";
import { DbError } from "./errors.js";
import {
  TERMINAL_MAX_COLS,
  TERMINAL_MAX_ROWS,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  TerminalInfo,
  TerminalUnavailable,
} from "./terminal.js";

/*
 * Agent accounts (phase 9, spec §10.6 rulings 10-14). Browser-safe: Schema and RPC definitions
 * only. An account is `{ kind, name, config dir }`: Aftermath never stores a token, an email or
 * a Keychain item name, and never reads anything inside a config dir (moving a chat to another
 * account copies its session transcript between config dirs, unread). The login's identity
 * (`AccountIdentity`) is shown from the CLI's `auth status` output, kept in memory only.
 */

/** Equals `AgentId`'s literals; Codex adds `"codex"` to both. */
export const ACCOUNT_KINDS = ["claude"] as const;
export const AccountKind = Schema.Literals(ACCOUNT_KINDS);
export type AccountKind = typeof AccountKind.Type;
/** Compile-time guard: the kinds and the agent ids never drift apart. */
const _kindsEqualAgents: [AccountKind, AgentId] extends [AgentId, AccountKind] ? true : never = true;
void _kindsEqualAgents;

/**
 * What the UI and the server need to know of each account kind, so a new agent (Codex) adds one
 * entry here and its adapter's recipe, not new branches across Settings and the account service.
 */
export interface AccountKindInfo {
  /** The provider's name as Settings and the composer show it. */
  readonly label: string;
  /**
   * The agent's default home, relative to the owner's home dir: the default account's config, the
   * source of the setup an account may share, and a dir no account's config dir may overlap.
   */
  readonly homeDir: string;
  /** The env variable that points the agent at an account's config dir (shown in Settings). */
  readonly configDirEnv: string;
}

export const ACCOUNT_KIND_INFO: Readonly<Record<AccountKind, AccountKindInfo>> = {
  claude: { label: "Claude", homeDir: ".claude", configDirEnv: "CLAUDE_CONFIG_DIR" },
};

/** The seeded default Claude account: config dir `null`, i.e. `~/.claude` and today's login. */
export const DEFAULT_CLAUDE_ACCOUNT_ID = "claude-default";
export const DEFAULT_CLAUDE_ACCOUNT_NAME = "Claude (default)";

export const ACCOUNT_NAME_MAX = 40;
/** Non-removed accounts, all kinds. */
export const ACCOUNTS_MAX = 8;

export const ACCOUNT_STATUSES = ["unknown", "ok", "needs-login"] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

/** The `~/.claude` entries an account may share through symlinks (ruling 12). */
export const SHARED_SETUP_ENTRIES = [
  "CLAUDE.md",
  "settings.json",
  "agents",
  "commands",
  "skills",
  "hooks",
  "output-styles",
  "plugins",
] as const;
export type SharedSetupEntry = (typeof SHARED_SETUP_ENTRIES)[number];

/**
 * `linked`: the account's entry is our symlink. `missing-source`: `~/.claude` has no such entry.
 * `replaced`: a file now sits where our link was (e.g. the CLI rewrote it atomically).
 * `absent`: the source exists but the account has no entry for it.
 */
export const LINK_STATES = ["linked", "missing-source", "replaced", "absent"] as const;
export type LinkState = (typeof LINK_STATES)[number];

export const ACCOUNT_TERMINAL_ACTIONS = ["login", "logout"] as const;
export type AccountTerminalAction = (typeof ACCOUNT_TERMINAL_ACTIONS)[number];

export const AccountLink = Schema.Struct({
  entry: Schema.Literals(SHARED_SETUP_ENTRIES),
  state: Schema.Literals(LINK_STATES),
});
export type AccountLink = typeof AccountLink.Type;

/**
 * Why the default account's user-scope MCP servers are not shared with another account (spec
 * §11.9, R22): `~/.claude.json` is missing, unreadable (or not a regular file), over the size
 * cap, not JSON, not a JSON object (or its `mcpServers` is not one), or holds no valid server.
 */
export const MCP_SHARE_REASONS = ["missing", "unreadable", "too-large", "invalid-json", "not-object", "no-servers"] as const;
export type McpShareReason = (typeof MCP_SHARE_REASONS)[number];

/** Counts and a reason tag only: never a server name, command, url or value. */
export const AccountMcpShare = Schema.Struct({
  /** Shared servers this account's turns get (after its own same-named servers win). */
  count: Schema.Int,
  /** Entries skipped: invalid, of type `sdk` or unknown, a prototype key, or over the cap. */
  dropped: Schema.Int,
  /** `null` while sharing works; else why nothing is shared. */
  reason: Schema.NullOr(Schema.Literals(MCP_SHARE_REASONS)),
});
export type AccountMcpShare = typeof AccountMcpShare.Type;

/**
 * Who an account is logged in as, read from the CLI's `auth status` JSON at the last check. Memory
 * only on the server (never stored, never logged; the owner asked to see it, 2026-12-03) and host-only (`WatchAccounts` never reaches a
 * remote Mac). Each field is `null` when the CLI did not report it (an API-key login has no email).
 */
export const AccountIdentity = Schema.Struct({
  /**
   * The person's name on the login (Claude: the CLI's cached `oauthAccount.fullName`, read only
   * when that cache names the same email `auth status` reported); `null` when not known.
   */
  name: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  orgName: Schema.NullOr(Schema.String),
  /** The subscription, e.g. `max` or `pro`. */
  plan: Schema.NullOr(Schema.String),
  /** How it is logged in, e.g. `claude.ai` or `api_key`. */
  authMethod: Schema.NullOr(Schema.String),
});
export type AccountIdentity = typeof AccountIdentity.Type;

/**
 * How an account is named in the UI: who is logged in on it (name, else email), else its stored
 * name. Accounts are added without asking for a name; the login names them.
 */
export const accountLabel = (account: {
  readonly name: string;
  readonly identity: AccountIdentity | null;
}): string => account.identity?.name ?? account.identity?.email ?? account.name;

export const Account = Schema.Struct({
  id: Schema.String,
  kind: AccountKind,
  name: Schema.String,
  /** `null` for the default account (the agent's own default home). */
  configDir: Schema.NullOr(Schema.String),
  /** True when Aftermath created the config dir (under the data dir). */
  managed: Schema.Boolean,
  shareSetup: Schema.Boolean,
  status: Schema.Literals(ACCOUNT_STATUSES),
  /** When `status` was last set; `null` while `unknown`. */
  statusAt: Schema.NullOr(Schema.String),
  /** "Not this account's login": an init reported a credential source that is not the account's. */
  credentialWarning: Schema.Boolean,
  links: Schema.Array(AccountLink),
  /**
   * Shared MCP servers (§11.9): `null` on the default account, and on another account until its
   * first turn resolved them (the last state is kept in memory, never stored).
   */
  mcpShare: Schema.NullOr(AccountMcpShare),
  /** The login the last check saw; `null` before a check, or when it was not logged in. */
  identity: Schema.NullOr(AccountIdentity),
  isDefault: Schema.Boolean,
  createdAt: Schema.String,
});
export type Account = typeof Account.Type;

/** What a turn knows about its account (`TurnContext.account`). */
export interface AccountContext {
  readonly id: string;
  readonly kind: AccountKind;
  readonly configDir: string | null;
}

export class AccountNotFound extends Schema.TaggedError<AccountNotFound>()("AccountNotFound", {
  accountId: Schema.String,
}) {}

/**
 * `name`: empty or over `ACCOUNT_NAME_MAX`. `limit`: `ACCOUNTS_MAX` reached. `config-dir`: not
 * absolute, unusable, inside `~/.claude`, another account's dir or a sandbox allow-write root.
 * `kind`: not the agent's kind. `removed`: the account is soft-deleted. `in-use`: the account of
 * a card that already has a thread, or the default account on remove.
 */
export const ACCOUNT_INVALID_REASONS = ["name", "limit", "config-dir", "kind", "removed", "in-use"] as const;
export type AccountInvalidReason = (typeof ACCOUNT_INVALID_REASONS)[number];

export class AccountInvalid extends Schema.TaggedError<AccountInvalid>()("AccountInvalid", {
  reason: Schema.Literals(ACCOUNT_INVALID_REASONS),
}) {}

const Cols = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(TERMINAL_MIN_COLS),
  Schema.isLessThanOrEqualTo(TERMINAL_MAX_COLS),
);
const Rows = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(TERMINAL_MIN_ROWS),
  Schema.isLessThanOrEqualTo(TERMINAL_MAX_ROWS),
);

/**
 * The coding agents onboarding looks for on this Mac (UI v2, "Onboarding: workspace and agents").
 * Only Claude Code runs in Aftermath today; the others are listed so the owner sees what was found.
 */
export const DETECTABLE_AGENTS = ["claude", "codex", "gemini", "antigravity"] as const;
export type DetectableAgent = (typeof DETECTABLE_AGENTS)[number];

/**
 * One agent as found on this Mac: `found` when its command is on the PATH Aftermath runs agents
 * with (or, for Antigravity, its app is in Applications). Nothing is run and nothing is read:
 * only whether the file is there. `path` is where it was found, for the row's tooltip.
 */
export const DetectedAgent = Schema.Struct({
  id: Schema.Literals(DETECTABLE_AGENTS),
  found: Schema.Boolean,
  path: Schema.NullOr(Schema.String),
});
export type DetectedAgent = typeof DetectedAgent.Type;

export const AccountRpcs = RpcGroup.make(
  /** Which coding agents are installed on this Mac (a file check, nothing run). */
  Rpc.make("DetectAgents", {
    payload: {},
    success: Schema.Array(DetectedAgent),
    error: DbError,
  }),
  /** Emits on subscribe and on every change; never polls. Removed accounts are left out. */
  Rpc.make("WatchAccounts", {
    payload: {},
    success: Schema.Array(Account),
    error: DbError,
    stream: true,
  }),
  /** Without `configDir` the server creates `<data dir>/accounts/<id>/config` (mode 0700). */
  Rpc.make("CreateAccount", {
    payload: {
      kind: AccountKind,
      name: Schema.String,
      configDir: Schema.optionalKey(Schema.String),
      shareSetup: Schema.Boolean,
    },
    success: Account,
    error: Schema.Union([AccountInvalid, DbError]),
  }),
  Rpc.make("RenameAccount", {
    payload: { accountId: Schema.String, name: Schema.String },
    success: Account,
    error: Schema.Union([AccountNotFound, AccountInvalid, DbError]),
  }),
  Rpc.make("SetDefaultAccount", {
    payload: { kind: AccountKind, accountId: Schema.String },
    error: Schema.Union([AccountNotFound, AccountInvalid, DbError]),
  }),
  /** A soft delete: threads keep their history and a send fails `account-removed`. */
  Rpc.make("RemoveAccount", {
    payload: { accountId: Schema.String },
    error: Schema.Union([AccountNotFound, AccountInvalid, DbError]),
  }),
  /** Renames a replacing file to `<name>.aftermath-unlinked-<timestamp>` and relinks; deletes nothing. */
  Rpc.make("RelinkAccountSetup", {
    payload: { accountId: Schema.String, entry: Schema.Literals(SHARED_SETUP_ENTRIES) },
    success: Account,
    error: Schema.Union([AccountNotFound, AccountInvalid, DbError]),
  }),
  /**
   * Runs the agent's `auth status`: its exit code sets the status, its JSON the identity.
   * `identityOnly`: a background read (Settings opening) that fills in the identity but never
   * changes the status, so a slow or flaky check cannot mark a working account as needing login.
   */
  Rpc.make("CheckAccountLogin", {
    payload: { accountId: Schema.String, identityOnly: Schema.optionalKey(Schema.Boolean) },
    success: Account,
    error: Schema.Union([AccountNotFound, AccountInvalid, DbError]),
  }),
  /** A PTY running the agent's `auth login|logout` with the account's env. */
  Rpc.make("OpenAccountTerminal", {
    payload: {
      accountId: Schema.String,
      action: Schema.Literals(ACCOUNT_TERMINAL_ACTIONS),
      cols: Cols,
      rows: Rows,
    },
    success: TerminalInfo,
    error: Schema.Union([AccountNotFound, AccountInvalid, TerminalUnavailable, DbError]),
  }),
);
