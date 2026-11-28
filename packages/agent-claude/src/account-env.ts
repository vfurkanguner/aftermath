import type { AccountContext, AccountRecipe } from "@aftermath/contracts";
import { SHARED_SETUP_ENTRIES } from "@aftermath/contracts";

/**
 * The Claude child's env per account (spec §10.6 rulings 10 and 13). The child's only credential
 * source is its account: every key below is dropped for EVERY account, the default included, and
 * then the account's own `CLAUDE_CONFIG_DIR` is set (none for the default account: `~/.claude`).
 *
 * The strip happens here, once (pre-flight A17). The spawn filter in `index.ts` stays
 * `AFTERMATH_*`-only: stripping `CLAUDE_CONFIG_DIR` there too would drop the account's own dir and
 * run the turn on the default login.
 */
export const CREDENTIAL_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
] as const;

export const CONFIG_DIR_ENV = "CLAUDE_CONFIG_DIR";

/** E2E and the server's test-API mode only: the fake key the loopback stand-in accepts. */
export const FAKE_API_KEY = "aftermath-e2e-fake-key";

/** Env variables the Claude child never inherits: the app's own settings and test switches. */
export const PRIVATE_ENV_PREFIX = "AFTERMATH_";

/** The phase-8 denylist (not an allowlist: the CLI needs `PATH`, `HOME`, …). */
export const withoutPrivateEnv = (
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith(PRIVATE_ENV_PREFIX)));

/** The bundled CLI's `auth` subcommand. */
const AUTH_COMMAND = "auth";

export const claudeAccountRecipe: AccountRecipe = {
  env: (account: AccountContext): Record<string, string> =>
    account.configDir === null ? {} : { [CONFIG_DIR_ENV]: account.configDir },
  authArgv: (action) => [AUTH_COMMAND, action],
  sharedEntries: SHARED_SETUP_ENTRIES,
};

/**
 * The fake-API tier (server test mode only, never packaged): the real CLI against a loopback
 * Messages-API stand-in. Only `http://127.0.0.1:<port>` is accepted; anything else is no test API.
 */
export interface TestApi {
  readonly url: string;
}

const LOOPBACK_TEST_API = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/;
const PORT_MAX = 65_535;

export const isLoopbackTestApi = (testApi: TestApi): boolean => {
  const match = LOOPBACK_TEST_API.exec(testApi.url);
  if (match === null) return false;
  const port = Number(match[1]);
  return port > 0 && port <= PORT_MAX;
};

/** The test-API tier's own keys: the stand-in's URL, the fake key, no nonessential traffic. */
const testApiEnv = (testApi: TestApi): Record<string, string> => ({
  ANTHROPIC_BASE_URL: testApi.url,
  ANTHROPIC_API_KEY: FAKE_API_KEY,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
});

/**
 * The child env for one turn: the server env minus `AFTERMATH_*` (phase 8), minus
 * `CREDENTIAL_ENV_KEYS`, plus the account recipe's keys; with `testApi`, plus the fake-API keys.
 * S1 needed no proxy variables (the CLI made no non-loopback call), so none are added; a test
 * that wants egress recorded sets `HTTPS_PROXY` in the server env, which passes through.
 *
 * The caller refuses the default account in test-API mode (`configDir === null`): without
 * `CLAUDE_CONFIG_DIR` the CLI's Keychain item is the owner's real one.
 */
export const childEnvFor = (
  account: AccountContext,
  testApi?: TestApi,
  serverEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> => {
  const credential = new Set<string>(CREDENTIAL_ENV_KEYS);
  const base = Object.fromEntries(
    Object.entries(withoutPrivateEnv(serverEnv)).filter(([key]) => !credential.has(key)),
  );
  return {
    ...base,
    ...claudeAccountRecipe.env(account),
    ...(testApi === undefined ? {} : testApiEnv(testApi)),
  };
};
