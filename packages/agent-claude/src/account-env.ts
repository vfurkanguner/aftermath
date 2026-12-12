import type { AccountContext, AccountRecipe } from "@aftermath/contracts";
import { SANDBOX_ENV_KEYS, SHARED_SETUP_ENTRIES } from "@aftermath/contracts";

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
 * The CLI's Anthropic profile store (default `$XDG_CONFIG_HOME/anthropic`, else
 * `~/.config/anthropic`). `CLAUDE_CONFIG_DIR` does not move it, and `auth login` removes a
 * credential it finds there, so every non-default account gets its own one inside its config dir:
 * one account's login never touches another's (as claude-swap's scratch sign-in does).
 */
export const ANTHROPIC_PROFILE_DIR_ENV = "ANTHROPIC_CONFIG_DIR";
const ANTHROPIC_PROFILE_SUBDIR = "anthropic";

/**
 * Coordinator rulings R9-6 and R9-6b: deny by prefix. No account's child (or account terminal)
 * inherits ANY key with these prefixes: every `ANTHROPIC_*` and every `CLAUDE_*` (base URLs such
 * as `CLAUDE_CODE_API_BASE_URL`, OAuth/session/refresh tokens and their file descriptors, host
 * credential hand-offs, provider switches, client certs, cert stores, the CLI's own proxies…),
 * and the AWS / Google / Vertex credential, project and metadata variables.
 */
export const ROUTING_ENV_PREFIXES = [
  "ANTHROPIC_",
  "CLAUDE_",
  "AWS_",
  "GOOGLE_",
  "GCLOUD_",
  "CLOUDSDK_",
  "GCE_METADATA_",
  "VERTEX_",
  // R9-6b extension: the bundled CLI is a Bun executable. `BUN_OPTIONS` (`--preload <file>`)
  // runs code inside it, beside the token, like `NODE_OPTIONS`; the CLI itself treats every
  // `BUN_*` / `NODE_*` key as dangerous. Nothing the child needs uses either prefix.
  "BUN_",
  "NODE_",
] as const;

/**
 * Exact keys stripped likewise: the Vertex region, and every trust-store override or TLS key log.
 * With none able to reach the child, TLS stays pinned to the system trust store, so the owner's
 * `HTTP(S)_PROXY` / `NO_PROXY` (which still pass) cannot read a login's token.
 */
export const ROUTING_ENV_KEYS = [
  "CLOUD_ML_REGION",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "NODE_OPTIONS",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "SSLKEYLOGFILE",
  "NIX_SSL_CERT_FILE",
] as const;

/**
 * Ruling R9-6c: harmless privacy switches the owner may set, passed through from the parent env
 * even where a stripped prefix would drop them (they can only reduce traffic).
 */
export const PASS_THROUGH_ENV_KEYS = [
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "DISABLE_TELEMETRY",
  "DISABLE_ERROR_REPORTING",
  "DISABLE_AUTOUPDATER",
] as const;

/**
 * The allowlist: the only `CLAUDE_*` / `ANTHROPIC_*` keys a child ever has, all written by
 * Aftermath itself AFTER the strip, never inherited: the account recipe's `CLAUDE_CONFIG_DIR` and
 * `ANTHROPIC_CONFIG_DIR`,
 * and on the test-API tier (non-default accounts only) its loopback base URL, fake key and
 * nonessential-traffic switch. (The SDK then adds its own entrypoint keys.)
 */
export const ADAPTER_SET_ENV_KEYS = [
  CONFIG_DIR_ENV,
  ANTHROPIC_PROFILE_DIR_ENV,
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
] as const;

/**
 * True for a key no account's child (or account terminal: `terminal/env.ts` `withoutCredentials`
 * filters with this) inherits: a credential key (R13), a stripped prefix or key (R9-6/R9-6b).
 * An inherited `ADAPTER_SET_ENV_KEYS` value is stripped too (only Aftermath's own value is set
 * afterwards), except a `PASS_THROUGH_ENV_KEYS` switch (R9-6c). The AFTERMATH_* filter is
 * separate (phase 8).
 */
export const isAccountStrippedEnvKey = (key: string): boolean =>
  !(PASS_THROUGH_ENV_KEYS as ReadonlyArray<string>).includes(key) && hasStrippedName(key);

/** The name alone matches a stripped key or prefix (pass-through not considered). */
const hasStrippedName = (key: string): boolean =>
  (CREDENTIAL_ENV_KEYS as ReadonlyArray<string>).includes(key) ||
  (ROUTING_ENV_KEYS as ReadonlyArray<string>).includes(key) ||
  ROUTING_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));

/**
 * The stripped-prefix keys the pinned SDK (0.3.332, `sdk.mjs` query setup) itself adds to the
 * child env for the options this adapter passes. Revisit on every SDK bump: an unknown SDK key
 * fails the turn closed. Deliberately absent: `CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH` /
 * `_HAS_HOST_AUTH_REFRESH` (auth hand-offs this adapter never asks for).
 */
export const SDK_SET_ENV_KEYS = [
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING",
  "CLAUDE_CODE_SDK_READS_SESSION_STATE",
  "CLAUDE_CODE_SDK_READS_STARTUP_MARKS",
  "CLAUDE_CODE_QUESTION_PREVIEW_FORMAT",
  "CLAUDE_CODE_QUESTION_EXTENDED",
  "CLAUDE_CODE_QUESTION_OPTIONAL_DESCRIPTIONS",
  "CLAUDE_CODE_AGENT_PROGRESS_SUMMARIES",
] as const;

/**
 * Stripped-prefix keys the pinned SDK sets to one fixed value, allowed in the spawned child's env
 * with exactly that value only. `sdk.mjs` sets `BUN_ENABLE_CRASH_REPORTING=0` (Bun's crash
 * reporter off) whenever the env carries no crash-reporting setting of its own, which, after the
 * `BUN_` strip (R9-6b), is every spawn. Any other value, or any other `BUN_*` key, still refuses.
 */
export const SDK_FIXED_ENV: Readonly<Record<string, string>> = { BUN_ENABLE_CRASH_REPORTING: "0" };

/**
 * The host's agent credential (Settings › Agent account): the only other stripped names a turn's
 * env may hold, set by Aftermath from the owner's sealed key (`agentCredentialEnvFor`), never
 * inherited. Equals the server's `CREDENTIAL_TURN_ENV_KEYS`.
 */
export const AGENT_CREDENTIAL_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_USE_BEDROCK",
  "AWS_REGION",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "CLAUDE_CODE_USE_VERTEX",
  "CLOUD_ML_REGION",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "GOOGLE_APPLICATION_CREDENTIALS",
] as const;

/**
 * The CLI's own switch that strips Anthropic and cloud-provider credentials from the env of every
 * subprocess it starts (Bash, hooks, stdio MCP servers): the CLI itself still authenticates with
 * them, the commands an agent runs never see them. Set on every turn that carries the host's
 * credential (`agentCredentialEnvFor`), so no one whose turn runs on the host (a remote member, a
 * card's repo code) can print the owner's key. Supported by the pinned CLI (0.3.332).
 */
export const SUBPROCESS_ENV_SCRUB = "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB";

/** What the adapter's own `options.env` may hold with a stripped name. */
const OWN_ENV_ALLOWED: ReadonlySet<string> = new Set<string>([
  ...ADAPTER_SET_ENV_KEYS,
  ...PASS_THROUGH_ENV_KEYS,
  ...AGENT_CREDENTIAL_ENV_KEYS,
  SUBPROCESS_ENV_SCRUB,
]);
/** What the spawned child's env may hold with a stripped name: the above plus the SDK's own. */
const SPAWN_ENV_ALLOWED: ReadonlySet<string> = new Set<string>([
  ...OWN_ENV_ALLOWED,
  ...SDK_SET_ENV_KEYS,
]);

const firstUnexpected = (
  env: Readonly<Record<string, string | undefined>>,
  allowed: ReadonlySet<string>,
  fixed: Readonly<Record<string, string>> = {},
): string | null =>
  Object.keys(env).find(
    (key) =>
      env[key] !== undefined &&
      hasStrippedName(key) &&
      !allowed.has(key) &&
      !(Object.hasOwn(fixed, key) && fixed[key] === env[key]),
  ) ?? null;

/**
 * Enforces `ADAPTER_SET_ENV_KEYS`: the first key in the adapter's own `options.env` with a
 * stripped name that is neither Aftermath's own nor a pass-through switch; `null` when none.
 */
export const unexpectedOwnEnvKey = (env: Readonly<Record<string, string | undefined>>): string | null =>
  firstUnexpected(env, OWN_ENV_ALLOWED);

/**
 * The same check on the env the child is actually spawned with: the SDK's own keys allowed, and
 * its fixed-value keys (`SDK_FIXED_ENV`) with exactly their value.
 */
export const unexpectedSpawnEnvKey = (
  env: Readonly<Record<string, string | undefined>>,
): string | null => firstUnexpected(env, SPAWN_ENV_ALLOWED, SDK_FIXED_ENV);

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
    account.configDir === null
      ? {}
      : {
          // Exactly the stored string: the CLI names the account's Keychain item after a hash of
          // this raw value, so any other spelling of the same dir reads as logged out.
          [CONFIG_DIR_ENV]: account.configDir,
          [ANTHROPIC_PROFILE_DIR_ENV]: `${account.configDir}/${ANTHROPIC_PROFILE_SUBDIR}`,
        },
  authArgv: (action) => [AUTH_COMMAND, action],
  sharedEntries: SHARED_SETUP_ENTRIES,
};

/**
 * A turn's `agentCredentialEnv` as the child gets it: only `AGENT_CREDENTIAL_ENV_KEYS`, plus the
 * CLI's subprocess scrub (`SUBPROCESS_ENV_SCRUB`) so the agent's tools never inherit them; nothing
 * on the test-API tier (its fake key must stay the only one, so no real key reaches the stand-in).
 */
export const agentCredentialEnvFor = (
  credentialEnv: Readonly<Record<string, string>> | undefined,
  testApi: TestApi | undefined,
): Record<string, string> => {
  if (testApi !== undefined) return {};
  const kept = Object.fromEntries(
    Object.entries(credentialEnv ?? {}).filter(([key]) => (AGENT_CREDENTIAL_ENV_KEYS as ReadonlyArray<string>).includes(key)),
  );
  return Object.keys(kept).length === 0 ? {} : { ...kept, [SUBPROCESS_ENV_SCRUB]: "1" };
};

/** The one stripped name a project environment may set: the BYOK key. */
const PROJECT_BYOK_KEY = "ANTHROPIC_API_KEY";

/**
 * A turn's `projectEnv` as the child gets it (project environments, cloud spec UX 2): every
 * `AFTERMATH_*` and stripped name dropped, except `ANTHROPIC_API_KEY` (BYOK), which is dropped too
 * on the test-API tier (its fake key must stay the only one, so no real key reaches the stand-in).
 */
export const projectEnvFor = (
  projectEnv: Readonly<Record<string, string>> | undefined,
  testApi: TestApi | undefined,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(projectEnv ?? {}).filter(
      ([key]) =>
        !key.startsWith(PRIVATE_ENV_PREFIX) &&
        (key === PROJECT_BYOK_KEY ? testApi === undefined : !isAccountStrippedEnvKey(key)),
    ),
  );

/**
 * The fake-API tier (server test mode only, never packaged): the real CLI against a loopback
 * Messages-API stand-in. Only `http://127.0.0.1:<port>` is accepted; anything else is no test API.
 */
export interface TestApi {
  readonly url: string;
  /**
   * E2E only (remote final wave I4): a non-owner's turn is started without `strictMcpConfig`, so
   * an owner's plugin or user MCP server loads and the product's own guard must refuse its tools.
   */
  readonly looseForceAskMcp?: boolean;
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
 * Inherited `GIT_*` keys never reach the agent child (R9-8b), as the server's own git env
 * (`gitBaseEnv`) drops them: `GIT_DIR`, `GIT_COMMON_DIR`, `GIT_CONFIG_PARAMETERS` and the like
 * would point the agent's git at another repository or config. `GIT_EXEC_PATH` passes, as there:
 * a git installed outside its build prefix needs it to find its own helpers. Only inherited keys
 * are filtered here; the SDK's own spawn env is not affected.
 */
const GIT_ENV_PREFIX = "GIT_";
const GIT_ENV_KEPT = "GIT_EXEC_PATH";
const isInheritedGitEnvKey = (key: string): boolean => key.startsWith(GIT_ENV_PREFIX) && key !== GIT_ENV_KEPT;

/** The proxy variables, in both cases (C0 trust §2): TLS stays pinned (see `ROUTING_ENV_KEYS`). */
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"] as const;

/**
 * C0 trust §2: the server env keys a sandboxed agent's child inherits (one shared list): the
 * sandboxed suite's `SANDBOX_ENV_KEYS`, the owner's pass-through switches, the proxy variables,
 * and the adapter's own (`ADAPTER_SET_ENV_KEYS`, always written afresh after the strip, and
 * `GIT_EXEC_PATH`). A project's `agentEnvAllow` adds to it.
 */
export const SANDBOXED_AGENT_ENV_KEYS: ReadonlyArray<string> = [
  ...SANDBOX_ENV_KEYS,
  ...PASS_THROUGH_ENV_KEYS,
  ...PROXY_ENV_KEYS,
  ...ADAPTER_SET_ENV_KEYS,
  GIT_ENV_KEPT,
];

/**
 * How the server env is filtered: `denylist` (an owner chat) passes everything not stripped;
 * `allowlist` (a sandboxed card or review turn) passes only `SANDBOXED_AGENT_ENV_KEYS` and
 * `extraAllow`, still minus every stripped key.
 */
export interface ChildEnvOptions {
  readonly mode: "allowlist" | "denylist";
  readonly extraAllow: ReadonlyArray<string>;
}

const DENYLIST: ChildEnvOptions = { mode: "denylist", extraAllow: [] };

/** The env mode of a turn: an allowlist when the server sent `agentEnvAllow`, else the denylist. */
export const childEnvOptionsFor = (agentEnvAllow: ReadonlyArray<string> | undefined): ChildEnvOptions =>
  agentEnvAllow === undefined ? DENYLIST : { mode: "allowlist", extraAllow: agentEnvAllow };

/**
 * The child env for one turn: the server env minus `AFTERMATH_*` (phase 8), minus every
 * credential and routing key (`isAccountStrippedEnvKey`: R13, R9-6) and every inherited `GIT_*`
 * key but `GIT_EXEC_PATH` (R9-8b), plus the account recipe's
 * keys; with `testApi` and a NON-default account, plus the fake-API keys. S1 needed no proxy
 * variables (the CLI made no non-loopback call), so none are added. In `allowlist` mode (C0 trust
 * §2) only `SANDBOXED_AGENT_ENV_KEYS` and `opts.extraAllow` pass the server env.
 *
 * The adapter refuses the default account in test-API mode before this runs; the fake-API keys
 * are never added for it here either (without `CLAUDE_CONFIG_DIR` the CLI's Keychain item is the
 * owner's real one).
 */
export const childEnvFor = (
  account: AccountContext,
  testApi?: TestApi,
  opts: ChildEnvOptions = DENYLIST,
  serverEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> => {
  const allowed =
    opts.mode === "allowlist" ? new Set<string>([...SANDBOXED_AGENT_ENV_KEYS, ...opts.extraAllow]) : null;
  const base = Object.fromEntries(
    Object.entries(withoutPrivateEnv(serverEnv)).filter(
      ([key]) =>
        !isAccountStrippedEnvKey(key) && !isInheritedGitEnvKey(key) && (allowed === null || allowed.has(key)),
    ),
  );
  return {
    ...base,
    ...claudeAccountRecipe.env(account),
    ...(testApi === undefined || account.configDir === null ? {} : testApiEnv(testApi)),
  };
};
