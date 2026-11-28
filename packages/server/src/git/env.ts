/*
 * The one cleaned environment every git child of the server starts from (the diff and the card
 * worktrees). Callers add only what their own calls need on top (the diff: optional locks off
 * and literal pathspecs; worktree reads: optional locks off per call).
 */

const APP_ENV_PREFIX = "AFTERMATH_";
const GIT_ENV_PREFIX = "GIT_";
/**
 * Every inherited GIT_* variable is dropped (they redirect the repo, index, objects, config
 * or trace output to stderr/files) except GIT_EXEC_PATH: a git installed outside its build
 * prefix may need it to find its own helpers, and it cannot point git at other repo data.
 */
const GIT_ENV_ALLOW = new Set(["GIT_EXEC_PATH"]);

/**
 * The inherited env with the app's own variables and every GIT_* variable but the allowed one
 * removed; git never prompts, never lazily fetches a missing object (git >= 2.44) and speaks C.
 */
export const gitBaseEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith(APP_ENV_PREFIX)) continue;
    if (key.startsWith(GIT_ENV_PREFIX) && !GIT_ENV_ALLOW.has(key)) continue;
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_NO_LAZY_FETCH = "1";
  env.LC_ALL = "C";
  return env;
};
