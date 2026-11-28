import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { claudeExecutablePath } from "@aftermath/agent-claude";
import type { AccountContext, AccountKind, AccountRecipe } from "@aftermath/contracts";
import { agentChildHooks } from "../agents/agent-pids.js";
import type { ServerConfig } from "../config.js";
import { shellEnv, withoutCredentials } from "../terminal/env.js";
import type { AccountCommand } from "../terminal/terminal-service.js";

/*
 * The agent CLI's auth actions for one account (spec §10.6 ruling 11): `login` and `logout` run in
 * an account terminal, `status` runs here and only its exit code is kept. The CLI's output is
 * never read: `status` runs with every stdio stream ignored.
 *
 * The owner's real profile is never touched by a test (Review Focus 5): whenever a test switch is
 * set (dev profile only; a packaged config has none), the real CLI is never run, for any account.
 * `AFTERMATH_TEST_ACCOUNT_CLI`'s stand-in runs instead, or nothing does. The default account's
 * login is the owner's own Keychain item, so this holds for it under every switch.
 */

/** `auth status` is killed past this and counts as not logged in. */
export const AUTH_STATUS_TIMEOUT_MS = 10_000;
const EXIT_OK = 0;
const KILL_SIGNAL = "SIGKILL";
/** The executable when the bundled CLI cannot be found: `claude` from the owner's `PATH`. */
const PATH_CLAUDE = "claude";

export type AuthAction = "login" | "logout" | "status";

type CliConfig = Pick<ServerConfig, "profile" | "scriptedAgentDir" | "diagnostics" | "testClaudeApi" | "testAccountCli">;

/** Any test switch: then only the stand-in CLI may run. */
const testSwitchesActive = (config: CliConfig): boolean =>
  config.profile === "dev" &&
  (config.scriptedAgentDir !== undefined ||
    config.diagnostics ||
    config.testClaudeApi !== undefined ||
    config.testAccountCli !== undefined);

/** The executable for `kind`'s CLI, or `null` when none may run (a test without the stand-in). */
const cliFile = (kind: AccountKind, config: CliConfig): string | null => {
  if (config.profile === "dev" && config.testAccountCli !== undefined) return config.testAccountCli;
  if (testSwitchesActive(config)) return null;
  switch (kind) {
    case "claude":
      return claudeExecutablePath() ?? PATH_CLAUDE;
  }
};

/**
 * `{ file, args, env }` for one auth action, or `null` when the agent has no such action or no
 * CLI may run. `args` come only from the recipe (never from the account's name); `env` is the
 * owner's shell env without `AFTERMATH_*`/`ELECTRON_*` and without any credential key, plus the
 * account's own (its config dir).
 */
export const authCommand = (
  account: AccountContext,
  action: AuthAction,
  recipe: AccountRecipe,
  config: CliConfig,
): AccountCommand | null => {
  const args = recipe.authArgv(action);
  const file = cliFile(account.kind, config);
  if (args === null || file === null) return null;
  return { file, args, env: { ...withoutCredentials(shellEnv(process.env)), ...recipe.env(account) } };
};

/**
 * Runs `auth status` and keeps only whether it exited 0. Recorded in `<dataDir>/agent-pids` while
 * it runs (the agent children's record), so a hard-killed server's next boot sweeps it. A spawn
 * failure, a non-zero exit, a signal or the timeout all read as not logged in.
 */
export const runAuthStatus = (command: AccountCommand): Promise<boolean> =>
  new Promise((resolve) => {
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const child = spawn(command.file, [...command.args], {
        cwd: homedir(),
        env: command.env,
        stdio: ["ignore", "ignore", "ignore"],
        timeout: AUTH_STATUS_TIMEOUT_MS,
        killSignal: KILL_SIGNAL,
      });
      const pid = child.pid;
      if (pid !== undefined) agentChildHooks.onChildSpawned(pid);
      child.once("error", () => done(false));
      child.once("exit", (code) => {
        if (pid !== undefined) agentChildHooks.onChildExited(pid);
        done(code === EXIT_OK);
      });
    } catch {
      done(false);
    }
  });
