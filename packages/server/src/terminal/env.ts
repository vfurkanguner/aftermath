/**
 * Env variables a shell never inherits: the app's own settings, test switches and (in standalone
 * mode) the token. The same rule as the Claude child's `PRIVATE_ENV_PREFIX` in agent-claude,
 * restated here because packages do not import each other's internals.
 */
const PRIVATE_ENV_PREFIX = "AFTERMATH_";
const LOCALE_KEYS = ["LANG", "LC_ALL", "LC_CTYPE"] as const;
const DEFAULT_LANG = "en_US.UTF-8";

/** The owner's env minus every `AFTERMATH_*` key, with a 256-colour terminal and a UTF-8 locale. */
export const shellEnv = (base: NodeJS.ProcessEnv): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) env[key] = value;
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith(PRIVATE_ENV_PREFIX)) delete env[key];
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  // An app launched from Finder has no locale at all; zsh then mangles every non-ASCII byte.
  if (LOCALE_KEYS.every((key) => env[key] === undefined)) env.LANG = DEFAULT_LANG;
  return env;
};
