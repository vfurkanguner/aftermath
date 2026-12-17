/*
 * The Muse adapter: Meta's own, unmodified Muse CLI (`muse`, on PATH) run as an ACP agent
 * (`muse acp`) through the generic ACP client (`@aftermath/agent-acp`). Aftermath never ships
 * or patches the CLI, never reads its credentials (the Meta login sits in the OS keychain,
 * Muse's own), and never talks to Meta's models other than through `muse acp`.
 *
 * Sign-in is the CLI's own: `muse login` (a device code approved in the browser), kept in the
 * keychain. The seeded default account is that login; an account adds nothing of its own. An
 * inherited `META_API_KEY` never reaches the child: it would take priority over the login, so
 * the account alone decides how a turn is billed.
 *
 * Modes: Muse's own ACP modes decide when it asks (`allowAll` never asks, so no call would
 * reach Aftermath's gate). Every turn therefore runs `promptUnmatched`: Muse applies its own
 * permission rules first and asks Aftermath for the rest. As agy's, those rules can let a call
 * past the gate, so `ownRulesBypassGate` is set: a turn no owner watches (a card's, a review's,
 * a remote non-owner's) runs only sandboxed.
 */
import { type AcpAdapterOptions, type AcpAgentSpec, makeAcpAdapter } from "@aftermath/agent-acp";
import {
  type AccountContext,
  type AccountRecipe,
  type AgentAdapter,
  type AgentInfo,
  isAccountStrippedEnvKey,
  isAgentChildDeniedEnvKey,
  MUSE_MODELS,
  PRIVATE_ENV_PREFIX,
  SANDBOX_ENV_KEYS,
  type SandboxPolicy,
  type TurnContext,
} from "@aftermath/contracts";

/** Meta's Muse CLI (on PATH). */
export const MUSE_COMMAND = "muse";
export const MUSE_ACP_ARGS = ["acp"] as const;

export const MUSE_INFO: AgentInfo = {
  id: "muse",
  label: "Muse",
  models: MUSE_MODELS,
  scripted: false,
};

/**
 * Env names that would bill a turn to something other than the account's login: stripped from
 * every Muse child, as Antigravity's are from its children (`META_API_KEY` beats the login).
 */
export const MUSE_CREDENTIAL_ENV_KEYS = ["META_API_KEY"] as const;

export const museAccountRecipe: AccountRecipe = {
  // Muse keeps its login in the OS keyring, not a config dir: an account adds no env of its own.
  env: () => ({}),
  // `muse login` shows a code to approve in the browser; there is no separate code-only or
  // status command, so `login-code` and `status` have no argv (the account stays `unknown`
  // until a turn runs; a turn that needs a login asks for one below).
  authArgv: (action) => (action === "login" ? ["login"] : action === "logout" ? ["logout"] : null),
  // Nothing of `~/.config/muse` is shared: Muse reads its own settings there.
  sharedEntries: [],
};

export const MUSE_MISSING_MESSAGE = "The Muse CLI (muse) is not installed.";
export const MUSE_SIGN_IN_MESSAGE = "Muse is not signed in. Run `muse login` in a terminal, then send again.";

const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];
const isCredentialKey = (key: string): boolean => (MUSE_CREDENTIAL_ENV_KEYS as ReadonlyArray<string>).includes(key);

/**
 * The child's env, as Antigravity's: the owner's env on an owner chat, an allowlist on a
 * sandboxed card or review turn; never an `AFTERMATH_*` setting, a stripped credential or
 * routing key, an inherited `GIT_*` key, or an inherited `META_API_KEY`. Then the project's
 * own vars (minus those names) and the turn's `agentEnv`.
 */
export const museEnv = (
  ctx: Pick<TurnContext, "agentEnv" | "agentEnvAllow" | "projectEnv">,
  base: Readonly<Record<string, string | undefined>>,
): Record<string, string> => {
  const env: Record<string, string> = {};
  const allow = ctx.agentEnvAllow === undefined ? null : new Set<string>([...SANDBOX_ENV_KEYS, ...PROXY_ENV_KEYS, ...ctx.agentEnvAllow]);
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (allow !== null && !allow.has(key)) continue;
    if (isAgentChildDeniedEnvKey(key) || isCredentialKey(key)) continue;
    env[key] = value;
  }
  const project = Object.fromEntries(
    Object.entries(ctx.projectEnv ?? {}).filter(([key]) => !isCredentialKey(key) && !key.startsWith(PRIVATE_ENV_PREFIX) && !isAccountStrippedEnvKey(key)),
  );
  return { ...env, ...project, ...ctx.agentEnv };
};

export interface MuseAdapterOptions extends AcpAdapterOptions {
  /** Confines a sandboxed turn's `muse acp` (seatbelt, bubblewrap); null where it cannot. */
  readonly confine?: AcpAgentSpec["confine"];
  /** The process env the child env is built from (tests). */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
}

export const makeMuseAdapter = (opts: MuseAdapterOptions = {}): AgentAdapter => {
  const baseEnv = opts.baseEnv ?? process.env;
  const spec: AcpAgentSpec = {
    info: MUSE_INFO,
    accountRecipe: museAccountRecipe,
    command: MUSE_COMMAND,
    args: MUSE_ACP_ARGS,
    missingMessage: MUSE_MISSING_MESSAGE,
    signInMessage: MUSE_SIGN_IN_MESSAGE,
    env: async (ctx) => museEnv(ctx, baseEnv),
    // Aftermath's own MCP servers start with the same env (no credential of Muse's to withhold).
    upstreamEnv: (ctx) => museEnv(ctx, baseEnv),
    // Muse applies its own permission rules before asking: whatever they allow never reaches
    // the gate, so a turn no owner watches runs only confined (as Antigravity's).
    ownRulesBypassGate: true,
    // The CLI's cached keychain login is the account's; ACP cannot run its device-code login.
    authMethod: async () => null,
    // Never `allowAll` (the session's own default): Muse's rules answer first, the gate the rest.
    modeFor: () => "promptUnmatched",
    ...(opts.confine === undefined ? {} : { confine: opts.confine }),
  };
  return makeAcpAdapter(spec, opts);
};

export type { AccountContext, SandboxPolicy };
