import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { claudeExecutablePath } from "@aftermath/agent-claude";
import { type AccountContext, type AccountIdentity, type AccountKind, type AccountRecipe, isMoreAgent } from "@aftermath/contracts";
import { MORE_AGENT_SPECS } from "@aftermath/agent-cli";
import { agentChildHooks } from "../agents/agent-pids.js";
import type { ServerConfig } from "../config.js";
import { shellEnv, withoutCredentials } from "../terminal/env.js";
import type { AccountCommand } from "../terminal/terminal-service.js";

/*
 * The agent CLI's auth actions for one account (spec §10.6 ruling 11): `login` and `logout` run in
 * an account terminal, `status` runs here: its exit code says logged in or not, and its JSON
 * stdout says who (`AccountIdentity`, memory only). Its stderr is never read.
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
/** The Codex CLI, found on PATH (Settings offers to install it when missing). */
const PATH_CODEX = "codex";
/** Google's Antigravity CLI, found on PATH (Settings offers Google's own installer when missing). */
const PATH_ANTIGRAVITY = "agy";
/** Meta's Muse CLI, found on PATH. */
const PATH_MUSE = "muse";

export type AuthAction = "login" | "login-code" | "logout" | "status" | "install";

/**
 * The CLI's install command per agent (the owner's own npm, in a terminal they watch). Claude's
 * CLI ships with the app's SDK: none.
 */
const INSTALL_COMMANDS: Partial<Record<AccountKind, { readonly file: string; readonly args: ReadonlyArray<string> }>> = {
  codex: { file: "npm", args: ["install", "-g", "@openai/codex"] },
  // Google's own installer (https://antigravity.google/docs/getting-started?tab=cli): the
  // unmodified runtime into `~/.local/bin/agy`; Aftermath never ships or repackages it.
  antigravity: { file: "/bin/sh", args: ["-c", "curl -fsSL https://antigravity.google/cli/install.sh | bash"] },
};

const installCommand = (kind: AccountKind): { readonly file: string; readonly args: ReadonlyArray<string> } | undefined => {
  if (!isMoreAgent(kind)) return INSTALL_COMMANDS[kind];
  const { npm } = MORE_AGENT_SPECS[kind];
  return npm === undefined ? undefined : { file: "npm", args: ["install", "-g", ...npm] };
};

type CliConfig = Pick<ServerConfig, "profile" | "scriptedAgentDir" | "diagnostics" | "testClaudeApi" | "testAccountCli">;

/** Any test switch: then only the stand-in CLI may run. */
export const testSwitchesActive = (config: CliConfig): boolean =>
  config.profile === "dev" &&
  (config.scriptedAgentDir !== undefined ||
    config.diagnostics ||
    config.testClaudeApi !== undefined ||
    config.testAccountCli !== undefined);

/** A path's realpath, or the path itself when it cannot be resolved. */
const realOrSelf = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
};

/**
 * Review P9-M4: `HOME` is a scratch home, not the owner's real one. The real home comes from the
 * OS user database (`userInfo`), never from the env a launch can set. Unknown (no user database
 * entry) counts as real: fail closed.
 */
export const homeIsScratch = (): boolean => {
  let real: string;
  try {
    real = userInfo().homedir;
  } catch {
    return false;
  }
  if (real === "") return false;
  return realOrSelf(homedir()) !== realOrSelf(real);
};

/**
 * The executable for `kind`'s CLI, or `null` when none may run. In `dev` (review P9-M4):
 * - under a test switch, only the stand-in, and only while `HOME` is a scratch home (a test that
 *   kept the owner's real home runs nothing, the stand-in included);
 * - with no switch but a scratch `HOME` (a dev launch made by a test harness), nothing: a scratch
 *   home does not isolate the Keychain, so the real CLI would read the owner's login.
 */
export type AgentCliConfig = CliConfig;

/**
 * P8c (Plugins' "Add from a repo"): the Claude CLI that may run for the owner's own `~/.claude`, by
 * the same rules as an account's auth actions (`cliFile`): the stand-in under a test switch (only
 * while `HOME` is a scratch home), nothing for a dev launch on a scratch home, else the CLI.
 */
export const claudeCliFile = (config: CliConfig): string | null => cliFile("claude", config);

/** The owner's shell env for a CLI the app runs itself: no `AFTERMATH_*`/`ELECTRON_*`, no credential key. */
export const cliEnv = (): NodeJS.ProcessEnv => withoutCredentials(shellEnv(process.env));

const cliFile = (kind: AccountKind, config: CliConfig): string | null => {
  if (config.profile === "dev") {
    const scratch = homeIsScratch();
    if (testSwitchesActive(config)) return scratch ? (config.testAccountCli ?? null) : null;
    if (scratch) return null;
  }
  if (isMoreAgent(kind)) return MORE_AGENT_SPECS[kind].command;
  switch (kind) {
    case "claude":
      return claudeExecutablePath() ?? PATH_CLAUDE;
    case "codex":
      return PATH_CODEX;
    case "antigravity":
      return PATH_ANTIGRAVITY;
    case "muse":
      return PATH_MUSE;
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
  const file = cliFile(account.kind, config);
  if (action === "install") {
    const install = installCommand(account.kind);
    // A test run (no CLI may run, or only the stand-in) never installs anything.
    if (install === undefined || file === null || testSwitchesActive(config)) return null;
    return { file: install.file, args: [...install.args], env: withoutCredentials(shellEnv(process.env)) };
  }
  const args = recipe.authArgv(action);
  if (args === null || file === null) return null;
  return { file, args, env: { ...withoutCredentials(shellEnv(process.env)), ...recipe.env(account) } };
};

/** `auth status`'s JSON output (the CLI's default today, asked for explicitly). */
const JSON_FLAG = "--json";
/** How long after `auth status` exits its stdout may still take to close. */
const STDOUT_GRACE_MS = 1_000;
/** `auth status` prints a small JSON object; more than this is not it and is not parsed. */
const AUTH_STATUS_MAX_BYTES = 64 * 1024;

/** A non-empty string field of the status JSON, else `null`. */
const field = (json: Record<string, unknown>, key: string): string | null => {
  const value = json[key];
  return typeof value === "string" && value.length > 0 ? value : null;
};

/**
 * The login `auth status`'s JSON names (`email`, `orgName`, `subscriptionType`, `authMethod`);
 * `null` when the output is not that JSON or reports no login. Exported for tests.
 */
export const parseAuthIdentity = (stdout: string): AccountIdentity | null => {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return null;
  const record = json as Record<string, unknown>;
  if (record.loggedIn !== true) return null;
  return {
    // `auth status` reports no name; the account service fills it from the login's cached profile.
    name: null,
    email: field(record, "email"),
    orgName: field(record, "orgName"),
    plan: field(record, "subscriptionType"),
    authMethod: field(record, "authMethod"),
  };
};

/**
 * Parses `agy login --status` output, e.g. `Signed in as user@example.com (Google OAuth).`
 * (or a JSON object with `email`). Exported for tests.
 */
export const parseAntigravityAuthIdentity = (stdout: string): AccountIdentity | null => {
  const trimmed = stdout.trim();
  if (trimmed === "") return null;
  if (trimmed.startsWith("{")) {
    try {
      const json = JSON.parse(trimmed) as unknown;
      if (typeof json === "object" && json !== null && !Array.isArray(json)) {
        const record = json as Record<string, unknown>;
        const email = field(record, "email");
        const name = field(record, "name");
        const authMethod = field(record, "authMethod") ?? field(record, "method");
        if (email !== null || name !== null || authMethod !== null) {
          return { name, email, orgName: field(record, "orgName"), plan: field(record, "plan"), authMethod };
        }
      }
    } catch {
      // Fall through to text parsing.
    }
  }
  const match = trimmed.match(/signed in as\s+([^\s()]+)(?:\s*\(([^)]+)\))?/i);
  if (match === null) return null;
  const who = match[1]?.replace(/\.$/, "") ?? null;
  const method = match[2]?.trim() || null;
  if (who === null || who === "") return null;
  return {
    name: who.includes("@") ? null : who,
    email: who.includes("@") ? who : null,
    orgName: null,
    plan: null,
    authMethod: method,
  };
};

/**
 * Parses `codex login status` output, e.g. `Logged in using ChatGPT` or an email if reported.
 * Exported for tests.
 */
export const parseCodexAuthIdentity = (stdout: string): AccountIdentity | null => {
  const trimmed = stdout.trim();
  if (trimmed === "") return null;
  const emailMatch = trimmed.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  const methodMatch = trimmed.match(/logged in(?: using| with)?\s+([^\n.]+)/i);
  const email = emailMatch?.[0] ?? null;
  const authMethod = methodMatch?.[1]?.trim() || null;
  if (email === null && authMethod === null) return null;
  return { name: null, email, orgName: null, plan: null, authMethod };
};

export interface AuthStatus {
  readonly ok: boolean;
  /** Who it is logged in as (`--json` output); `null` when not logged in or not reported. */
  readonly identity: AccountIdentity | null;
  /** True when the check timed out or failed to spawn (inconclusive — keep existing status). */
  readonly inconclusive?: boolean;
  /** With `inconclusive`: the CLI is not installed, so nothing is signed in through it. */
  readonly missing?: boolean;
}

/**
 * Runs `auth status --json`: logged in when it exits 0, and the identity from its JSON (memory
 * only; stderr is never read). Recorded in `<dataDir>/agent-pids` while it runs (the agent
 * children's record), so a hard-killed server's next boot sweeps it. A spawn failure, a non-zero
 * exit, a signal or the timeout all read as not logged in.
 */
/**
 * Runs the status check. Claude's `auth status --json` names the login; Codex's `login status`
 * (no JSON form) is read by its exit code only, so a Codex account shows logged in or not, and
 * no identity.
 */
export const runAuthStatus = (command: AccountCommand, kind: AccountKind = "claude"): Promise<AuthStatus> =>
  new Promise((resolve) => {
    let settled = false;
    const done = (status: AuthStatus): void => {
      if (settled) return;
      settled = true;
      resolve(status);
    };
    const out: Buffer[] = [];
    let outBytes = 0;
    try {
      const child = spawn(command.file, kind === "claude" ? [...command.args, JSON_FLAG] : [...command.args], {
        cwd: homedir(),
        env: command.env,
        stdio: ["ignore", "pipe", "ignore"],
        timeout: AUTH_STATUS_TIMEOUT_MS,
        killSignal: KILL_SIGNAL,
      });
      const pid = child.pid;
      if (pid !== undefined) agentChildHooks.onChildSpawned(pid);
      child.stdout?.on("data", (chunk: Buffer) => {
        outBytes += chunk.length;
        if (outBytes <= AUTH_STATUS_MAX_BYTES) out.push(chunk);
      });
      child.once("error", (error: NodeJS.ErrnoException) =>
        done({ ok: false, identity: null, inconclusive: true, ...(error.code === "ENOENT" ? { missing: true } : {}) }),
      );
      const finish = (code: number | null, signal: NodeJS.Signals | null = null): void => {
        // Timed-out or signal-killed check is inconclusive: do not flip a healthy account to needs-login.
        if (code === null || signal !== null) return done({ ok: false, identity: null, inconclusive: true });
        let ok = code === EXIT_OK;
        const raw = outBytes <= AUTH_STATUS_MAX_BYTES ? Buffer.concat(out).toString("utf8") : "";
        if (kind === "claude" && ok && raw.trim() !== "") {
          try {
            const parsed = JSON.parse(raw) as { loggedIn?: unknown };
            if (parsed.loggedIn === false) ok = false;
          } catch {
            // Non-JSON output: keep exit-code verdict.
          }
        }
        const identity = !ok
          ? null
          : kind === "claude"
            ? parseAuthIdentity(raw)
            : kind === "antigravity"
              ? parseAntigravityAuthIdentity(raw)
              : kind === "codex"
                ? parseCodexAuthIdentity(raw)
                : null;
        done({ ok, identity });
      };
      // `close` waits for stdout to end, which a descendant still holding the pipe could delay
      // forever: past a short grace after `exit`, settle with what was read and let the pipe go.
      child.once("exit", (code, signal) => {
        if (pid !== undefined) agentChildHooks.onChildExited(pid);
        const grace = setTimeout(() => {
          child.stdout?.destroy();
          finish(code, signal);
        }, STDOUT_GRACE_MS);
        child.once("close", () => {
          clearTimeout(grace);
          finish(code, signal);
        });
      });
    } catch {
      done({ ok: false, identity: null, inconclusive: true });
    }
  });
