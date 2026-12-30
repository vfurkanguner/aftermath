/*
 * The agents beyond Claude, Codex, Antigravity and Muse: each is its maker's own, unmodified CLI
 * (on PATH), run as an ACP agent through the generic ACP client (`@aftermath/agent-acp`). One
 * table, one entry per agent. Aftermath never ships or patches a CLI, never reads its credentials
 * and never talks to its models other than through it.
 *
 * Sign-in is the CLI's own, in a terminal; an account adds nothing of its own, so each agent has
 * one account. Inherited API keys never reach the child: the login alone decides who pays.
 *
 * Every one of them applies permission rules of its own before asking, so `ownRulesBypassGate` is
 * set: a turn no owner watches runs only sandboxed. Pi never asks at all (`neverAsks`).
 */
import { type AcpAdapterOptions, type AcpAgentSpec, makeAcpAdapter } from "@aftermath/agent-acp";
import {
  ACCOUNT_KIND_INFO,
  type AccountRecipe,
  type AgentAdapter,
  type AgentInfo,
  DEFAULT_MODEL_ID,
  isAccountStrippedEnvKey,
  isAgentChildDeniedEnvKey,
  MORE_AGENTS,
  type MoreAgent,
  PRIVATE_ENV_PREFIX,
  SANDBOX_ENV_KEYS,
  type TurnContext,
} from "@aftermath/contracts";

export interface MoreAgentSpec {
  /** The executable that speaks ACP, and its argv. */
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** The CLI's own auth commands; one left out does not exist. */
  readonly auth: { readonly login: ReadonlyArray<string>; readonly "login-code"?: ReadonlyArray<string>; readonly logout?: ReadonlyArray<string> };
  /** npm packages that install it, all from its maker (Pi's ACP adapter aside); absent: `installUrl`. */
  readonly npm?: ReadonlyArray<string>;
  /** Inherited env names that would change who pays, or skip its questions: never passed on. */
  readonly strip: ReadonlyArray<string>;
  /** Env every turn's child starts with. */
  readonly env?: Readonly<Record<string, string>>;
  /** Its session mode ids: asks before it acts, and plans. */
  readonly modes?: { readonly ask: string; readonly plan: string };
  readonly neverAsks?: true;
  readonly worksWithoutTools?: true;
  /**
   * Under the owner's home, what a sandboxed turn may write: its sessions, logs and login only,
   * never its settings, plugins or skills, which a later unsandboxed run would load.
   */
  readonly write: ReadonlyArray<string>;
  /** The files among what it writes: its login, databases and locks. */
  readonly writeFiles: ReadonlyArray<string>;
  /**
   * Its own folder, where it also makes locks and temporary files. Linux: such writes go to a
   * throwaway copy; what is really there stays read-only except `write` and `writeFiles`.
   */
  readonly home?: string;
  /** Folders it makes on its first run, and could not in a sandbox. */
  readonly make?: ReadonlyArray<string>;
  /** Files it writes on its first run and stops without, by content. An existing one is left as it is. */
  readonly makeFiles?: Readonly<Record<string, string>>;
  /** Its login's files: no other agent's sandboxed turn reads them. */
  readonly secrets: ReadonlyArray<string>;
  /** Its login sits in the macOS login keychain. */
  readonly keychain?: true;
}

/**
 * OpenCode allows everything unless told otherwise. This is merged over the owner's and the
 * project's config (measured with 1.19.6), so its changes and commands reach Aftermath's gate.
 * Aftermath's own tools (`<server>_<tool>`) already pass the gate at the bridge: not asked twice.
 */
export const OPENCODE_PERMISSION = JSON.stringify({
  "*": "ask",
  read: "allow",
  list: "allow",
  glob: "allow",
  grep: "allow",
  todowrite: "allow",
  todoread: "allow",
  skill: "allow",
  task: "allow",
  edit: "ask",
  bash: "ask",
  webfetch: "ask",
  external_directory: "ask",
  "aftermath*": "allow",
});

const COPILOT_MODE = "https://agentclientprotocol.com/protocol/session-modes";
const PROVIDER_KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "XAI_API_KEY", "OPENROUTER_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY", "DEEPSEEK_API_KEY"];

export const MORE_AGENT_SPECS: Readonly<Record<MoreAgent, MoreAgentSpec>> = {
  opencode: {
    command: "opencode",
    args: ["acp"],
    auth: { login: ["auth", "login"], logout: ["auth", "logout"] },
    npm: ["opencode-ai"],
    strip: ["OPENCODE_API_KEY", "OPENCODE_CONFIG_CONTENT", "OPENCODE_PERMISSION", ...PROVIDER_KEYS],
    env: { OPENCODE_PERMISSION },
    modes: { ask: "build", plan: "plan" },
    write: [".local/share/opencode", ".local/state/opencode"],
    make: [".cache/opencode/bin", ".config/opencode"],
    makeFiles: { ".config/opencode/.gitignore": "node_modules\npackage.json\npackage-lock.json\nbun.lock\n.gitignore" },
    writeFiles: [],
    secrets: [".local/share/opencode/auth.json", ".local/share/opencode/mcp-auth.json", ".local/share/opencode/opencode.db", ".local/share/opencode/opencode.db-wal"],
  },
  copilot: {
    command: "copilot",
    args: ["--acp"],
    auth: { login: ["login"], "login-code": ["login", "--device-code"] },
    npm: ["@github/copilot"],
    // `GH_TOKEN` and `GITHUB_TOKEN` win over its login.
    strip: ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "COPILOT_ALLOW_ALL", "COPILOT_ASSISTED_APPROVAL", "COPILOT_PROVIDER_API_KEY", "COPILOT_PROVIDER_BEARER_TOKEN", "COPILOT_PROVIDER_BASE_URL"],
    env: { COPILOT_AUTO_UPDATE: "false" },
    modes: { ask: `${COPILOT_MODE}#agent`, plan: `${COPILOT_MODE}#plan` },
    home: ".copilot",
    write: [".copilot/session-state", ".copilot/logs"],
    writeFiles: [".copilot/session-store.db", ".copilot/session-store.db-wal", ".copilot/session-store.db-shm", ".copilot/settings.json.lock"],
    secrets: [".copilot/config.json"],
    keychain: true,
  },
  cursor: {
    command: "cursor-agent",
    args: ["acp"],
    auth: { login: ["login"], logout: ["logout"] },
    strip: ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"],
    modes: { ask: "agent", plan: "plan" },
    home: ".cursor",
    write: [".cursor/chats", ".cursor/projects", ".cursor/acp-sessions"],
    writeFiles: [".cursor/auth.json"],
    secrets: [".cursor/auth.json"],
    keychain: true,
  },
  grok: {
    command: "grok",
    // Never its shared leader process: that one would run outside this turn's sandbox.
    args: ["agent", "--no-leader", "stdio"],
    auth: { login: ["login"], "login-code": ["login", "--device-auth"], logout: ["logout"] },
    npm: ["@xai-official/grok"],
    strip: ["XAI_API_KEY", "GROK_CONFIG", "GROK_CONFIG_PATH"],
    modes: { ask: "default", plan: "plan" },
    home: ".grok",
    write: [".grok/sessions", ".grok/logs"],
    writeFiles: [".grok/auth.json", ".grok/auth.json.lock"],
    secrets: [".grok/auth.json", ".grok/mcp_credentials.json", ".grok/auth-xai-subscription-token.json"],
  },
  kiro: {
    command: "kiro-cli",
    args: ["acp"],
    auth: { login: ["login"], "login-code": ["login", "--use-device-flow"], logout: ["logout"] },
    strip: ["KIRO_API_KEY"],
    modes: { ask: "kiro_default", plan: "kiro_planner" },
    home: ".kiro",
    writeFiles: [],
    write: [".kiro/sessions", ".local/share/kiro-cli", "Library/Application Support/kiro-cli"],
    secrets: [".local/share/kiro-cli/data.sqlite3", "Library/Application Support/kiro-cli/data.sqlite3"],
    keychain: true,
  },
  pi: {
    // Pi speaks no ACP itself: `pi-acp` (MIT, by its community) starts the owner's `pi`.
    command: "pi-acp",
    args: [],
    auth: { login: ["--terminal-login"] },
    npm: ["@earendil-works/pi-coding-agent", "pi-acp"],
    strip: PROVIDER_KEYS,
    neverAsks: true,
    worksWithoutTools: true,
    home: ".pi/agent",
    write: [".pi/agent/sessions", ".pi/pi-acp"],
    // The locks are taken to read its settings and trust list too, which stay read-only.
    writeFiles: [".pi/agent/auth.json", ".pi/agent/models-store.json", ...["auth", "trust", "settings", "models-store"].map((name) => `.pi/agent/${name}.json.lock`)],
    secrets: [".pi/agent/auth.json"],
  },
};

/** Every credential name of the table's agents, for a login terminal's env. */
export const MORE_AGENT_CREDENTIAL_ENV_KEYS: ReadonlyArray<string> = [...new Set(MORE_AGENTS.flatMap((id) => MORE_AGENT_SPECS[id].strip))];

/** Files no sandboxed turn but the agent's own may read. */
export const MORE_AGENT_SECRET_PATHS: ReadonlyArray<string> = MORE_AGENTS.flatMap((id) => MORE_AGENT_SPECS[id].secrets);

export const moreAgentInfo = (id: MoreAgent): AgentInfo => ({
  id,
  label: ACCOUNT_KIND_INFO[id].label,
  models: [{ id: DEFAULT_MODEL_ID, label: "Default" }],
  scripted: false,
});

export const moreAgentRecipe = (id: MoreAgent): AccountRecipe => ({
  env: () => ({}),
  // No status command whose answer is known to be reliable: `unknown` until a turn runs.
  authArgv: (action) => (action === "status" ? null : (MORE_AGENT_SPECS[id].auth[action] ?? null)),
  sharedEntries: [],
});

const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];

/** The child's env, as Muse's: the owner's (an allowlist on a sandboxed card) without any credential. */
export const moreAgentEnv = (
  id: MoreAgent,
  ctx: Pick<TurnContext, "agentEnv" | "agentEnvAllow" | "projectEnv">,
  base: Readonly<Record<string, string | undefined>>,
): Record<string, string> => {
  const { strip, env: own } = MORE_AGENT_SPECS[id];
  const env: Record<string, string> = {};
  const allow = ctx.agentEnvAllow === undefined ? null : new Set<string>([...SANDBOX_ENV_KEYS, ...PROXY_ENV_KEYS, ...ctx.agentEnvAllow]);
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || (allow !== null && !allow.has(key))) continue;
    if (isAgentChildDeniedEnvKey(key) || strip.includes(key)) continue;
    env[key] = value;
  }
  const project = Object.fromEntries(
    Object.entries(ctx.projectEnv ?? {}).filter(([key]) => !strip.includes(key) && !key.startsWith(PRIVATE_ENV_PREFIX) && !isAccountStrippedEnvKey(key)),
  );
  return { ...env, ...project, ...ctx.agentEnv, ...own };
};

export interface MoreAgentOptions extends AcpAdapterOptions {
  readonly confine?: AcpAgentSpec["confine"];
  /** The process env the child env is built from (tests). */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}

export const makeMoreAgentAdapter = (id: MoreAgent, opts: MoreAgentOptions = {}): AgentAdapter => {
  const spec = MORE_AGENT_SPECS[id];
  const { label } = ACCOUNT_KIND_INFO[id];
  const baseEnv = opts.baseEnv ?? process.env;
  const { modes } = spec;
  return makeAcpAdapter(
    {
      info: moreAgentInfo(id),
      accountRecipe: moreAgentRecipe(id),
      command: spec.command,
      args: spec.args,
      missingMessage: `${label} (${spec.command}) is not installed.`,
      signInMessage: `${label} is not signed in. Sign in under Settings › Accounts, then send again.`,
      env: async (ctx) => moreAgentEnv(id, ctx, baseEnv),
      upstreamEnv: (ctx) => moreAgentEnv(id, ctx, baseEnv),
      ownRulesBypassGate: true,
      ...(spec.neverAsks === true ? { neverAsks: true } : {}),
      ...(spec.worksWithoutTools === true ? { worksWithoutTools: true } : {}),
      // The CLI's own cached login: none of them signs in over ACP.
      authMethod: async () => null,
      ...(modes === undefined ? {} : { modeFor: (ctx: Pick<TurnContext, "planMode">) => (ctx.planMode === true ? modes.plan : modes.ask) }),
      ...(opts.confine === undefined ? {} : { confine: opts.confine }),
    },
    opts,
  );
};
