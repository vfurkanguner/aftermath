import { isAccountStrippedEnvKey } from "@aftermath/agent-claude";
import { ANTIGRAVITY_CREDENTIAL_ENV_KEYS } from "@aftermath/agent-antigravity";
import { CODEX_CREDENTIAL_ENV_KEYS } from "@aftermath/agent-codex";
import { MORE_AGENT_CREDENTIAL_ENV_KEYS } from "@aftermath/agent-cli";
import { MUSE_CREDENTIAL_ENV_KEYS } from "@aftermath/agent-muse";

/**
 * Env variables a shell never inherits: the app's own settings, test switches and (in standalone
 * mode) the token, as the Claude child's `PRIVATE_ENV_PREFIX` rule in agent-claude (restated here
 * because packages do not import each other's internals); and Electron's own variables
 * (`ELECTRON_RUN_AS_NODE` and the like), which would change how `code` or any Electron CLI run in
 * the terminal behaves.
 */
const PRIVATE_ENV_PREFIXES = ["AFTERMATH_", "ELECTRON_"] as const;
const LOCALE_KEYS = ["LANG", "LC_ALL", "LC_CTYPE"] as const;
const DEFAULT_LANG = "en_US.UTF-8";

/** The owner's env minus every `AFTERMATH_*` and `ELECTRON_*` key, with a 256-colour terminal and a UTF-8 locale. */
export const shellEnv = (base: NodeJS.ProcessEnv): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) env[key] = value;
  }
  for (const key of Object.keys(env)) {
    if (PRIVATE_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) delete env[key];
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  // An app launched from Finder has no locale at all; zsh then mangles every non-ASCII byte.
  if (LOCALE_KEYS.every((key) => env[key] === undefined)) env.LANG = DEFAULT_LANG;
  return env;
};

/**
 * `env` without any credential or routing key (agent-claude's `isAccountStrippedEnvKey`, the same
 * rule as a turn's child env): no inherited API key, token, config dir, base URL, Bedrock/Vertex
 * or cloud-provider switch can send an account's `auth login|status` anywhere but the account's
 * own login. Applied to account terminals and login checks, for every account, before the
 * account's own env (its `CLAUDE_CONFIG_DIR` or `CODEX_HOME`) is added; Codex's own credential
 * keys (`CODEX_CREDENTIAL_ENV_KEYS`) and Google's (`ANTIGRAVITY_CREDENTIAL_ENV_KEYS`) go too. Project terminals keep the owner's env.
 */
export const withoutCredentials = (env: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter(
      ([key]) =>
        !isAccountStrippedEnvKey(key) &&
        !(CODEX_CREDENTIAL_ENV_KEYS as ReadonlyArray<string>).includes(key) &&
        !(ANTIGRAVITY_CREDENTIAL_ENV_KEYS as ReadonlyArray<string>).includes(key) &&
        !(MUSE_CREDENTIAL_ENV_KEYS as ReadonlyArray<string>).includes(key) &&
        !MORE_AGENT_CREDENTIAL_ENV_KEYS.includes(key),
    ),
  );
