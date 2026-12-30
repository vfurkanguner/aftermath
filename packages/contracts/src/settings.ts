import { Effect, Schema } from "effect";
import { SESSION_SEARCH_DEFAULTS, SessionSearchPrefs } from "./session-search.js";
import { Rpc, RpcGroup } from "effect/rpc";
import type { AccountKind } from "./accounts.js";
import { SANDBOX_MODES, type SandboxMode } from "./domain.js";
import { BACKGROUND_DEFAULTS, BackgroundPrefs } from "./background.js";
import { OUTSIDE_DEFAULTS, OutsidePrefs } from "./outside-agents.js";
import { BROWSER_DEFAULTS, BrowserPrefs } from "./browser.js";
import { COMPUTER_DEFAULTS, ComputerPrefs } from "./computer.js";
import { DbError } from "./errors.js";
import { ATTACHMENT_DEFAULTS, AttachmentPrefs } from "./media.js";
import { NotifySettings, PRESENCE_THREADS_MAX, ProjectViewers, RemoteNotification, ShellEvent } from "./notify.js";

/*
 * App settings (phase 9): notifications and the Bash sandbox, kept in the phase-6 `settings`
 * table under `NOTIFY_SETTINGS_KEY` and `SANDBOX_SETTINGS_KEY`; the device panel's switch under
 * `DEVICE_SETTINGS_KEY`. Browser-safe: Schema and RPC definitions only.
 */

export const NOTIFY_SETTINGS_KEY = "notify";
export const SANDBOX_SETTINGS_KEY = "sandbox";
export const DEVICE_SETTINGS_KEY = "device";
export const POWER_SETTINGS_KEY = "power";
/** The settings key of the default account of `kind`. */
export const defaultAccountKey = (kind: AccountKind): string => `accounts.default.${kind}`;

export const NOTIFY_DEFAULTS: NotifySettings = {
  enabled: true,
  approval: true,
  turnCompleted: true,
  turnFailed: true,
  sound: true,
  when: "background-or-hidden",
};

/** The owner's extra sandbox write paths. */
export const SANDBOX_EXTRA_PATHS_MAX = 32;
export const SANDBOX_PATH_MAX = 1024;

/**
 * The sandbox a chat the owner opens starts with (its header menu changes it per chat after). Off
 * by default: the owner turns it on in Settings › Sandbox. The board's threads: `agentThreadSandbox`.
 */
export const NEW_CHAT_SANDBOX_DEFAULT: SandboxMode = "off";

/** The modes a new owner chat can start in (Plan is picked per chat, never by default). */
export const NEW_CHAT_MODES = ["auto", "ask"] as const;
export type NewChatMode = (typeof NEW_CHAT_MODES)[number];
/** `DEFAULT_PERMISSION_MODE`: new chats run on their own unless the owner asks for approvals. */
export const NEW_CHAT_MODE_DEFAULT: NewChatMode = "auto";

export const SandboxPrefs = Schema.Struct({
  extraWritePaths: Schema.Array(Schema.String).check(Schema.isMaxLength(SANDBOX_EXTRA_PATHS_MAX)),
  /** Absent in settings stored before it existed: `NEW_CHAT_SANDBOX_DEFAULT`. */
  newChats: Schema.optionalKey(Schema.Literals(SANDBOX_MODES)),
  /**
   * The sandbox the threads the board starts (a card's, its review's, a goal's planning) begin
   * with. Absent: what new threads start with (`agentThreadSandbox`).
   */
  agentThreads: Schema.optionalKey(Schema.Literals(SANDBOX_MODES)),
  /**
   * Approvals (onboarding's Preferences, Settings › Sandbox): the mode a chat the owner opens
   * starts in, `ask` (every edit and command asks) or `auto`. Absent: `NEW_CHAT_MODE_DEFAULT`.
   */
  newChatMode: Schema.optionalKey(Schema.Literals(NEW_CHAT_MODES)),
});
export type SandboxPrefs = typeof SandboxPrefs.Type;

export const SANDBOX_DEFAULTS: SandboxPrefs = { extraWritePaths: [] };

/** The sandbox a new owner chat starts with under `prefs`. */
export const newChatSandbox = (prefs: SandboxPrefs): SandboxMode => prefs.newChats ?? NEW_CHAT_SANDBOX_DEFAULT;

/**
 * The sandbox a thread the board starts begins with: the owner's choice, else what new threads
 * start with (off as shipped). A team that locks new threads to "on" holds for these too.
 */
export const agentThreadSandbox = (prefs: SandboxPrefs, newChatsLocked: boolean): SandboxMode => {
  const newChats = newChatSandbox(prefs);
  return newChatsLocked && newChats === "on" ? "on" : (prefs.agentThreads ?? newChats);
};

/** The permission mode a new owner chat starts in under `prefs`. */
export const newChatMode = (prefs: SandboxPrefs | null | undefined): NewChatMode => prefs?.newChatMode ?? NEW_CHAT_MODE_DEFAULT;

/**
 * C0 trust §2: a project's extra env names its sandboxed card and review agents inherit from the
 * server env on top of the built-in allowlist (`agentEnvAllow.<projectId>`: names separated by
 * commas or whitespace). Default none. A credential or routing name the adapter always strips
 * stays stripped whatever this lists.
 */
export const AGENT_ENV_ALLOW_KEY_PREFIX = "agentEnvAllow";
export const AGENT_ENV_ALLOW_DEFAULT: ReadonlyArray<string> = [];
export const AGENT_ENV_ALLOW_MAX = 64;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const AGENT_ENV_ALLOW_SEPARATOR = /[\s,]+/;
const agentEnvAllowTokens = (raw: string): ReadonlyArray<string> =>
  raw.split(AGENT_ENV_ALLOW_SEPARATOR).filter((token) => token !== "");

/** The stored `agentEnvAllow` value as env names: invalid names dropped, duplicates once. */
export const parseAgentEnvAllow = (raw: string | undefined): ReadonlyArray<string> =>
  raw === undefined
    ? AGENT_ENV_ALLOW_DEFAULT
    : [...new Set(agentEnvAllowTokens(raw).filter((name) => ENV_NAME.test(name)))].slice(0, AGENT_ENV_ALLOW_MAX);

/**
 * Why an `agentEnvAllow` value the owner typed is refused: `invalid-name` (the first token that is
 * not an env name: letters, digits and `_`, not starting with a digit; no wildcards) or
 * `too-many` (more than `AGENT_ENV_ALLOW_MAX` distinct names). `null`: it is fine.
 */
export type AgentEnvAllowIssue =
  | { readonly kind: "invalid-name"; readonly name: string }
  | { readonly kind: "too-many" };

export const agentEnvAllowIssue = (raw: string): AgentEnvAllowIssue | null => {
  const tokens = agentEnvAllowTokens(raw);
  const invalid = tokens.find((token) => !ENV_NAME.test(token));
  if (invalid !== undefined) return { kind: "invalid-name", name: invalid };
  return new Set(tokens).size > AGENT_ENV_ALLOW_MAX ? { kind: "too-many" } : null;
};

/**
 * AFT-612: the plugins (`name@marketplace`) a project's board runs (implement, fix, review, test)
 * load (`boardPlugins.<projectId>`: keys separated by commas or whitespace). Default none: a board
 * run loads the project's own settings, CLAUDE.md and skills, and no plugin, hook or skill of the
 * owner's user config. Owner chats keep the full setup.
 */
export const BOARD_PLUGINS_KEY_PREFIX = "boardPlugins";
export const BOARD_PLUGINS_MAX = 64;
const BOARD_PLUGIN_KEY = /^[A-Za-z0-9_.-]{1,128}@[A-Za-z0-9_.-]{1,128}$/;

/** The stored `boardPlugins` value as plugin keys: invalid keys dropped, duplicates once. */
export const parseBoardPlugins = (raw: string | undefined): ReadonlyArray<string> =>
  raw === undefined
    ? []
    : [...new Set(agentEnvAllowTokens(raw).filter((key) => BOARD_PLUGIN_KEY.test(key)))].slice(0, BOARD_PLUGINS_MAX);

/** Whether `keys` may be stored as a project's board plugins (each a plugin key, not too many). */
export const boardPluginsValid = (keys: ReadonlyArray<string>): boolean =>
  keys.every((key) => BOARD_PLUGIN_KEY.test(key)) && new Set(keys).size <= BOARD_PLUGINS_MAX;

/** The canonical stored form of a list of names: `, `-separated (empty: none). */
export const formatAgentEnvAllow = (names: ReadonlyArray<string>): string => names.join(", ");

/**
 * AFT-611 / AFT-617: what an agent turn may never do, because it cannot be taken back. Every agent
 * turn Aftermath starts (card runs, reviews, owner chats) gets these as harness deny rules, which
 * hold whatever the auto-mode classifier or the account's allow rules say. Bash rules match the
 * command's text only (`git -C dir reset --hard` is not caught); the `.env*` read is also a
 * macOS seatbelt file rule (`ENV_FILE_GLOB`) on Claude turns (Codex's permission profile takes
 * literal paths only; `.env*` also matches `.env.example`/`.env.sample` and a `.env/` directory).
 */
export const HARNESS_DENY_RULES: ReadonlyArray<string> = [
  // Discarding uncommitted work.
  "Bash(git reset --hard)",
  "Bash(git reset --hard *)",
  "Bash(git checkout --)",
  "Bash(git checkout -- *)",
  "Bash(git checkout * -- *)",
  "Bash(git checkout .)",
  "Bash(git checkout -f)",
  "Bash(git checkout -f *)",
  "Bash(git checkout * -f)",
  "Bash(git checkout * -f *)",
  "Bash(git checkout --force)",
  "Bash(git checkout --force *)",
  "Bash(git checkout * --force)",
  "Bash(git checkout * --force *)",
  "Bash(git switch -f *)",
  "Bash(git switch * -f)",
  "Bash(git switch * -f *)",
  "Bash(git switch --discard-changes)",
  "Bash(git switch --discard-changes *)",
  "Bash(git switch * --discard-changes*)",
  "Bash(git restore *)",
  "Bash(git clean *)",
  "Bash(git stash drop)",
  "Bash(git stash drop *)",
  "Bash(git stash clear)",
  // Force pushes.
  "Bash(git push --force)",
  "Bash(git push --force *)",
  "Bash(git push --force-with-lease)",
  "Bash(git push --force-with-lease *)",
  "Bash(git push --force-with-lease=*)",
  "Bash(git push -f)",
  "Bash(git push -f *)",
  "Bash(git push * --force)",
  "Bash(git push * --force *)",
  "Bash(git push * --force-with-lease*)",
  "Bash(git push * -f)",
  "Bash(git push * -f *)",
  "Bash(git push * +*)",
  // Merging outside the merge queue.
  "Bash(gh pr merge)",
  "Bash(gh pr merge *)",
  "Bash(glab mr merge)",
  "Bash(glab mr merge *)",
  "Bash(glab mr accept)",
  "Bash(glab mr accept *)",
  "Bash(tea pr merge *)",
  "Bash(fj pr merge *)",
  // Reading env files (secrets).
  "Read(**/.env*)",
  "Read(//**/.env*)",
];

/** AFT-611: the env files a sandboxed command may not read, under the turn's folder (a glob). */
export const ENV_FILE_GLOB = "**/.env*";

/**
 * AFT-611: a project's own deny rules on top of `HARNESS_DENY_RULES` (`agentDeny.<projectId>`:
 * one permission rule per line, e.g. `Bash(npm publish *)` or `Read(secrets/**)`). Default none.
 * The owner extends the list; the built-in rules cannot be removed.
 */
export const AGENT_DENY_KEY_PREFIX = "agentDeny";
export const AGENT_DENY_MAX = 64;
export const AGENT_DENY_RULE_MAX = 512;
/** A tool name, alone or with a non-empty `(specifier)`. */
const DENY_RULE = /^[A-Za-z][A-Za-z0-9_-]*(\(.+\))?$/s;

const agentDenyTokens = (raw: string): ReadonlyArray<string> =>
  raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");

const isDenyRule = (rule: string): boolean => rule.length <= AGENT_DENY_RULE_MAX && DENY_RULE.test(rule);

/** The stored `agentDeny` value as rules: invalid ones dropped, duplicates once. */
export const parseAgentDenyRules = (raw: string | undefined): ReadonlyArray<string> =>
  raw === undefined ? [] : [...new Set(agentDenyTokens(raw).filter(isDenyRule))].slice(0, AGENT_DENY_MAX);

/**
 * Why an `agentDeny` value the owner typed is refused: `invalid-rule` (the first line that is not
 * `Tool` or `Tool(specifier)`) or `too-many` (more than `AGENT_DENY_MAX` distinct rules).
 */
export type AgentDenyIssue = { readonly kind: "invalid-rule"; readonly rule: string } | { readonly kind: "too-many" };

export const agentDenyIssue = (raw: string): AgentDenyIssue | null => {
  const tokens = agentDenyTokens(raw);
  const invalid = tokens.find((token) => !isDenyRule(token));
  if (invalid !== undefined) return { kind: "invalid-rule", rule: invalid };
  return new Set(tokens).size > AGENT_DENY_MAX ? { kind: "too-many" } : null;
};

/** The canonical stored form of a list of rules: one per line (empty: none). */
export const formatAgentDenyRules = (rules: ReadonlyArray<string>): string => rules.join("\n");

/** A turn's whole deny list: the built-in rules, then the project's own (duplicates once). */
export const turnDenyRules = (projectRules: ReadonlyArray<string> = []): ReadonlyArray<string> => [
  ...new Set([...HARNESS_DENY_RULES, ...projectRules]),
];

/**
 * Names an owner may need to add (the built-in allowlist drops them), for the settings help.
 * Each is matched by its exact name: `XDG_*`, `MISE_*` stand for the specific ones the tools use.
 */
export const AGENT_ENV_ALLOW_SUGGESTIONS = [
  "SHELL",
  "TERM",
  "XDG_*",
  "DEVELOPER_DIR",
  "SDKROOT",
  "VOLTA_HOME",
  "NVM_DIR",
  "PNPM_HOME",
  "MISE_*",
  "COREPACK_HOME",
] as const;

/**
 * Plan 2026-11-30-device-panel: "Let Claude use the device" (default on). Off, no turn gets the
 * `aftermath-device` server and its tools refuse in a turn that started before; the Device tab
 * stays usable by hand.
 */
export const DevicePrefs = Schema.Struct({
  claudeUsesDevice: Schema.Boolean,
});
export type DevicePrefs = typeof DevicePrefs.Type;

export const DEVICE_DEFAULTS: DevicePrefs = { claudeUsesDevice: true };

/**
 * Settings › Chat (AFT-530). `suggestNext`: after a turn ends, the agent suggests the owner's next
 * message and the composer shows it as ghost text (default on). Off, no suggestion is asked for.
 */
export const CHAT_SETTINGS_KEY = "chat";
export const ChatPrefs = Schema.Struct({
  suggestNext: Schema.Boolean,
  /**
   * AFT-571: when a `board_run_job` job of a chat ends and no turn is running there, a short turn
   * starts for the agent to report it (absent: on). Off, the result is only posted to the chat.
   */
  reportJobs: Schema.optionalKey(Schema.Boolean),
});
export type ChatPrefs = typeof ChatPrefs.Type;
export const CHAT_DEFAULTS: ChatPrefs = { suggestNext: true };

/**
 * Keeping the Mac awake: `always` while the app runs, `while-working` while a turn or a card run
 * is going (and a short grace after), `off` never. While held, the display stays on too (no screen
 * saver); a closed lid on battery still sleeps (macOS does not let an app stop that).
 */
export const KEEP_AWAKE_MODES = ["always", "while-working", "off"] as const;
export type KeepAwakeMode = (typeof KEEP_AWAKE_MODES)[number];
export const PowerPrefs = Schema.Struct({
  keepAwake: Schema.Literals(KEEP_AWAKE_MODES),
});
export type PowerPrefs = typeof PowerPrefs.Type;
export const POWER_DEFAULTS: PowerPrefs = { keepAwake: "while-working" };

/**
 * The agents' own command-line tools (Codex, Antigravity): a CLI that is out of date hides new
 * models. `autoUpdate`: each is updated by its own `update` command at start and once a day, while
 * no thread uses it (default on). Claude and Muse need none: Claude ships with the app, Muse
 * updates itself.
 */
export const AGENT_CLI_SETTINGS_KEY = "agentCli";
export const AgentCliPrefs = Schema.Struct({ autoUpdate: Schema.Boolean });
export type AgentCliPrefs = typeof AgentCliPrefs.Type;
export const AGENT_CLI_DEFAULTS: AgentCliPrefs = { autoUpdate: true };

export const AGENT_CLI_STATES = ["updating", "current", "failed"] as const;
export const AgentCliStatus = Schema.Struct({
  clis: Schema.Array(
    Schema.Struct({
      agent: Schema.String,
      label: Schema.String,
      state: Schema.Literals(AGENT_CLI_STATES),
      version: Schema.optionalKey(Schema.String),
      /** `failed`: the last line the CLI's updater printed. */
      message: Schema.optionalKey(Schema.String),
    }),
  ),
  /** Grows each time an agent's model list changed: the apps then ask for the agents again. */
  modelsRevision: Schema.Number,
});
export type AgentCliStatus = typeof AgentCliStatus.Type;

/**
 * Release updates (owner decision 2026-12-15): the app's one update path, the public GitHub
 * Releases. `idle`: no newer published release (or none checked yet); `available`: `version` is
 * newer; once `downloaded` (and verified) it waits for the owner's Restart; `downloading`: it comes by
 * itself, in the background; `waiting` (cards are running, it installs once none is) and `installing`
 * follow the owner's Restart; `failed`: the download, its verification or the install was refused
 * (`cause`, and `message` in full), a click tries again. `checkedAt`: the last check that reached GitHub (ms since the epoch).
 */
export const RELEASE_UPDATE_STATES = ["idle", "available", "downloading", "waiting", "installing", "failed"] as const;
export const ReleaseUpdateView = Schema.Struct({
  state: Schema.Literals(RELEASE_UPDATE_STATES),
  version: Schema.optionalKey(Schema.String),
  checkedAt: Schema.optionalKey(Schema.Number),
  message: Schema.optionalKey(Schema.String),
  /** `available`: it is downloaded and verified, so only the restart is left. */
  downloaded: Schema.optionalKey(Schema.Boolean),
  /** `available`: this system's app does not replace itself; the owner downloads and installs it. */
  byHand: Schema.optionalKey(Schema.Boolean),
  /** `downloading`: the bytes so far, of how many. */
  received: Schema.optionalKey(Schema.Number),
  total: Schema.optionalKey(Schema.Number),
  /** `failed`: which step; absent from an older host. */
  cause: Schema.optionalKey(Schema.Literals(["download", "verify", "install"])),
});
export type ReleaseUpdateView = typeof ReleaseUpdateView.Type;

/**
 * Desktop onboarding (spec 2026-12-11, "Desktop"; UI v2 order): Welcome → sign-in (only when this
 * build has an auth Worker) → workspace → the agents on this Mac → machines → projects → preferences
 * (theme, approvals, notifications, computer use) → your phone, then a summary. `status`: `new` (never shown or offered),
 * `open` (shown and not finished: the next launch reopens it at `step`), `done` (finished, skipped
 * whole, or its one-time offer to an existing user dismissed). Settings → "Run setup again" sets
 * it `open` at the first step. `finished` lists the steps the owner went through (each step is
 * skippable, so a step absent here was skipped or never reached).
 */
export const ONBOARDING_SETTINGS_KEY = "onboarding";
export const ONBOARDING_STEPS = ["welcome", "sign-in", "workspace", "agents", "machines", "project", "prefs", "phone"] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];
export const ONBOARDING_STATUSES = ["new", "open", "done"] as const;
export type OnboardingStatus = (typeof ONBOARDING_STATUSES)[number];
/**
 * Where the owner's boards live (UI v2 onboarding, Workspace): `join` the organization matched by
 * their email's domain, `personal` ("Just me": boards stay local, in Personal), or `create` an
 * organization. Absent until the owner picks one.
 */
export const ONBOARDING_WORKSPACE_CHOICES = ["join", "personal", "create"] as const;
export type OnboardingWorkspaceChoice = (typeof ONBOARDING_WORKSPACE_CHOICES)[number];
export const OnboardingPrefs = Schema.Struct({
  status: Schema.Literals(ONBOARDING_STATUSES),
  step: Schema.Literals(ONBOARDING_STEPS),
  finished: Schema.Array(Schema.Literals(ONBOARDING_STEPS)).check(Schema.isMaxLength(ONBOARDING_STEPS.length)),
  workspace: Schema.optionalKey(Schema.Literals(ONBOARDING_WORKSPACE_CHOICES)),
});
export type OnboardingPrefs = typeof OnboardingPrefs.Type;
export const ONBOARDING_DEFAULTS: OnboardingPrefs = { status: "new", step: "welcome", finished: [] };
/** What a host from before onboarding answers with: nothing to show. */
const ONBOARDING_ABSENT: OnboardingPrefs = { status: "done", step: "welcome", finished: [] };

/**
 * Why a sandbox write path is refused: `empty`; `relative` (not absolute); `not-normalised`
 * (`.`/`..` segments, doubled or trailing separators); `too-long` (over `SANDBOX_PATH_MAX`);
 * `root` (`/` or a top-level dir); `home` (`$HOME` itself or above it); `protected` (is, holds or
 * sits in an R9-7 persistence or credential location: `~/.ssh`, shell startup files,
 * LaunchAgents…); `on-path` (is, holds or sits in a dir on the PATH children run with, R9-7c);
 * `claude-dir` (inside `~/.claude` or an account config dir); `duplicate`. The same checks re-run
 * on every composed policy entry at turn time.
 */
const SANDBOX_PATH_ISSUES_LIST = [
  "empty",
  "relative",
  "not-normalised",
  "too-long",
  "root",
  "home",
  "protected",
  "on-path",
  "claude-dir",
  "duplicate",
] as const;

/** Cloud 4d: what the apps need of a team policy (`team-policy.ts`). */
export const TeamPolicyView = Schema.Struct({
  teamId: Schema.String,
  version: Schema.Number,
  /** The locked `LOCKABLE_SETTINGS` keys. */
  locked: Schema.Array(Schema.String),
  allowedModels: Schema.NullOr(Schema.Array(Schema.String)),
  minAppVersion: Schema.NullOr(Schema.String),
});
export type TeamPolicyView = typeof TeamPolicyView.Type;

export const AppSettings = Schema.Struct({
  notify: NotifySettings,
  sandbox: SandboxPrefs,
  device: DevicePrefs,
  /** The browser pane (spec 2026-12-07); absent from an older host: the defaults. */
  browser: BrowserPrefs.pipe(Schema.withDecodingDefaultKey(Effect.succeed<BrowserPrefs>(BROWSER_DEFAULTS))),
  /** Computer use (card 2026-12-11); absent from an older host: off. */
  computer: ComputerPrefs.pipe(Schema.withDecodingDefaultKey(Effect.succeed<ComputerPrefs>(COMPUTER_DEFAULTS))),
  /** Absent from an older host: its keep-awake was the app's whole life ("always"). */
  power: PowerPrefs.pipe(Schema.withDecodingDefaultKey(Effect.succeed<PowerPrefs>({ keepAwake: "always" }))),
  /** AFT-657: the menu bar and the background; absent from an older host: the defaults. */
  background: BackgroundPrefs.pipe(Schema.withDecodingDefaultKey(Effect.succeed<BackgroundPrefs>(BACKGROUND_DEFAULTS))),
  /** Attachment size caps (owner request 2026-12-10); absent from an older host: the defaults. */
  attachments: AttachmentPrefs.pipe(Schema.withDecodingDefaultKey(Effect.succeed<AttachmentPrefs>(ATTACHMENT_DEFAULTS))),
  /** Agent session search's opt-in (card 2026-12-14); absent from an older host: off, not asked. */
  sessionSearch: SessionSearchPrefs.pipe(Schema.withDecodingDefaultKey(Effect.succeed<SessionSearchPrefs>(SESSION_SEARCH_DEFAULTS))),
  /** Settings › Chat (AFT-530); absent from an older host: the defaults. */
  chat: ChatPrefs.pipe(Schema.withDecodingDefaultKey(Effect.succeed<ChatPrefs>(CHAT_DEFAULTS))),
  /** Outside agents using the app; absent from an older host: off. */
  outside: OutsidePrefs.pipe(Schema.withDecodingDefaultKey(Effect.succeed<OutsidePrefs>(OUTSIDE_DEFAULTS))),
  /** The agent CLIs' updates; absent from an older host: the defaults. */
  agentCli: AgentCliPrefs.pipe(Schema.withDecodingDefaultKey(Effect.succeed<AgentCliPrefs>(AGENT_CLI_DEFAULTS))),
  /** The agent CLIs as last checked (absent: not a packaged app, or an older host). Not stored. */
  agentCliStatus: Schema.optionalKey(AgentCliStatus),
  /** Whether the Mac is being kept awake right now (the server's decision); absent from an older host. */
  keepingAwake: Schema.optionalKey(Schema.Boolean),
  /** Desktop onboarding's progress; absent from an older host: nothing to show. */
  onboarding: OnboardingPrefs.pipe(Schema.withDecodingDefaultKey(Effect.succeed<OnboardingPrefs>(ONBOARDING_ABSENT))),
  /** The release update's state (absent: not a packaged app, or an older host). Not stored. */
  releaseUpdate: Schema.optionalKey(ReleaseUpdateView),
  /**
   * Review P9-M2: each stored extra write path's issue as checked NOW (the login PATH and the
   * R9-7 lists as they stand), `null` when it is still valid; same order as `extraWritePaths`.
   * A path accepted earlier can stop being valid (a PATH dir appears inside it, it is swapped for
   * a symlink). Absent means "not checked yet".
   */
  sandboxPathIssues: Schema.optionalKey(Schema.Array(Schema.NullOr(Schema.Literals(SANDBOX_PATH_ISSUES_LIST)))),
  /**
   * Cloud 4d: the team policy in force on this host (its signature checked), absent when none.
   * Its locked settings already hold their locked values above; Settings disables their controls
   * and marks them "Managed by your team". Not stored.
   */
  policy: Schema.optionalKey(TeamPolicyView),
});
export type AppSettings = typeof AppSettings.Type;

/** The `SandboxPathIssue` list (see `SANDBOX_PATH_ISSUES_LIST`). */
export const SANDBOX_PATH_ISSUES = SANDBOX_PATH_ISSUES_LIST;
export type SandboxPathIssue = (typeof SANDBOX_PATH_ISSUES)[number];

/** `SettingsInvalid` reasons: a sandbox path issue, or `locked` (Cloud 4d: the team locked that setting). */
export const SETTINGS_INVALID_REASONS = [...SANDBOX_PATH_ISSUES, "locked"] as const;
export type SettingsInvalidReason = (typeof SETTINGS_INVALID_REASONS)[number];

/** `index` names the offending `extraWritePaths` entry; `key` the locked setting (`locked`). */
export class SettingsInvalid extends Schema.TaggedError<SettingsInvalid>()("SettingsInvalid", {
  reason: Schema.Literals(SETTINGS_INVALID_REASONS),
  index: Schema.optionalKey(Schema.Int),
  key: Schema.optionalKey(Schema.String),
}) {}

export const SettingsRpcs = RpcGroup.make(
  /** Emits on subscribe and on every change. */
  Rpc.make("WatchSettings", { payload: {}, success: AppSettings, error: DbError, stream: true }),
  /** Each given section replaces the stored one whole. */
  Rpc.make("UpdateSettings", {
    payload: {
      notify: Schema.optionalKey(NotifySettings),
      sandbox: Schema.optionalKey(SandboxPrefs),
      device: Schema.optionalKey(DevicePrefs),
      browser: Schema.optionalKey(BrowserPrefs),
      computer: Schema.optionalKey(ComputerPrefs),
      power: Schema.optionalKey(PowerPrefs),
      background: Schema.optionalKey(BackgroundPrefs),
      attachments: Schema.optionalKey(AttachmentPrefs),
      onboarding: Schema.optionalKey(OnboardingPrefs),
      sessionSearch: Schema.optionalKey(SessionSearchPrefs),
      chat: Schema.optionalKey(ChatPrefs),
      agentCli: Schema.optionalKey(AgentCliPrefs),
      outside: Schema.optionalKey(OutsidePrefs),
    },
    success: AppSettings,
    error: Schema.Union([SettingsInvalid, DbError]),
  }),
  /**
   * The thread panels visible right now, and (Cloud 4b) the cards whose drawer is open and the
   * projects whose board is shown. Sent only on change (debounced), never on a timer.
   */
  Rpc.make("ReportPresence", {
    payload: {
      visibleThreadIds: Schema.Array(Schema.String).check(Schema.isMaxLength(PRESENCE_THREADS_MAX)),
      visibleCardIds: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(PRESENCE_THREADS_MAX))),
      visibleBoardProjectIds: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(PRESENCE_THREADS_MAX))),
    },
    error: DbError,
  }),
  /**
   * Cloud 4b (presence): who is viewing the project's chats, cards and board, now and on every
   * change (`ProjectViewers`). The caller's own presence is included.
   */
  Rpc.make("WatchViewers", {
    payload: { projectId: Schema.String },
    success: ProjectViewers,
    error: DbError,
    stream: true,
  }),
  /** Notification clicks to act on; emits only on a click. */
  Rpc.make("WatchShellEvents", { payload: {}, success: ShellEvent, error: DbError, stream: true }),
  /** AFT-636: owner-scoped desktop notifications forwarded from this host (paired Mac or headless Linux). */
  Rpc.make("WatchRemoteNotifications", { payload: {}, success: RemoteNotification, error: DbError, stream: true }),
  /** Shows one fixed-text notification, ignoring the visibility rules. */
  Rpc.make("SendTestNotification", { payload: {}, error: DbError }),
  /**
   * The owner's Restart: installs the downloaded release and relaunches once no card runs. Without a
   * download (it failed): downloads it again. A no-op without a newer release.
   */
  Rpc.make("InstallReleaseUpdate", { payload: {}, error: DbError }),
  /** Checks GitHub Releases for a newer Aftermath version now (packaged app only; no-op in dev). */
  Rpc.make("CheckReleaseUpdate", { payload: {}, error: DbError }),
);
