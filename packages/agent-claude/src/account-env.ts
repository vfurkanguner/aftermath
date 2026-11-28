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

/**
 * Coordinator ruling R9-6: variables that route the CLI's requests (and so a login's token) to
 * another host or provider, dropped for EVERY account like the credential keys. Every
 * `ANTHROPIC_*` key goes (`ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`,
 * `ANTHROPIC_UNIX_SOCKET`, the Bedrock/Vertex/Foundry base URLs and ids, …), as do the provider
 * switches and skips (`CLAUDE_CODE_USE_*`, `CLAUDE_CODE_SKIP_*_AUTH`) and the AWS / Google
 * credential and project variables the CLI honours. Only the test-API tier, for a non-default
 * account, sets its own loopback base URL and fake key afterwards.
 */
export const ROUTING_ENV_PREFIXES = [
  "ANTHROPIC_",
  "CLAUDE_CODE_USE_",
  "CLAUDE_CODE_SKIP_",
  "AWS_",
  "GOOGLE_",
  "GCLOUD_",
  "CLOUDSDK_",
  "VERTEX_REGION_",
] as const;
export const ROUTING_ENV_KEYS = [
  "CLOUD_ML_REGION",
  "CLAUDE_CODE_API_KEY_HELPER_TTL_MS",
  "CLAUDE_CODE_CLIENT_CERT",
  "CLAUDE_CODE_CLIENT_KEY",
  "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
] as const;

/**
 * True for a key no account's child (or account terminal) inherits: a credential key (R13) or a
 * routing variable (R9-6). The AFTERMATH_* filter is separate (phase 8).
 */
export const isAccountStrippedEnvKey = (key: string): boolean =>
  (CREDENTIAL_ENV_KEYS as ReadonlyArray<string>).includes(key) ||
  (ROUTING_ENV_KEYS as ReadonlyArray<string>).includes(key) ||
  ROUTING_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));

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
 * The child env for one turn: the server env minus `AFTERMATH_*` (phase 8), minus every
 * credential and routing key (`isAccountStrippedEnvKey`: R13, R9-6), plus the account recipe's
 * keys; with `testApi` and a NON-default account, plus the fake-API keys. S1 needed no proxy
 * variables (the CLI made no non-loopback call), so none are added.
 *
 * The adapter refuses the default account in test-API mode before this runs; the fake-API keys
 * are never added for it here either (without `CLAUDE_CONFIG_DIR` the CLI's Keychain item is the
 * owner's real one).
 */
export const childEnvFor = (
  account: AccountContext,
  testApi?: TestApi,
  serverEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> => {
  const base = Object.fromEntries(
    Object.entries(withoutPrivateEnv(serverEnv)).filter(([key]) => !isAccountStrippedEnvKey(key)),
  );
  return {
    ...base,
    ...claudeAccountRecipe.env(account),
    ...(testApi === undefined || account.configDir === null ? {} : testApiEnv(testApi)),
  };
};
