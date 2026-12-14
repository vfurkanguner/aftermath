/*
 * The env names no agent's child inherits from the server, whichever agent it is (Claude's,
 * Codex's) and the MCP servers Aftermath starts for it: one list, so the agents cannot drift apart
 * (C0 trust §2: the same rules for every agent). Moved here from `agent-claude/account-env.ts`,
 * which re-exports them unchanged.
 */

/** Credential keys (spec §10.6 ruling 13): a child's only credential source is its account. */
export const CREDENTIAL_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
] as const;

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

/** The name alone matches a stripped key or prefix (pass-through not considered). */
export const hasStrippedName = (key: string): boolean =>
  (CREDENTIAL_ENV_KEYS as ReadonlyArray<string>).includes(key) ||
  (ROUTING_ENV_KEYS as ReadonlyArray<string>).includes(key) ||
  ROUTING_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));

/**
 * True for a key no account's child (or account terminal: `terminal/env.ts` `withoutCredentials`
 * filters with this) inherits: a credential key (R13), a stripped prefix or key (R9-6/R9-6b).
 * An inherited adapter-set value is stripped too (only Aftermath's own value is set afterwards),
 * except a `PASS_THROUGH_ENV_KEYS` switch (R9-6c). The AFTERMATH_* filter is separate (phase 8).
 */
export const isAccountStrippedEnvKey = (key: string): boolean =>
  !(PASS_THROUGH_ENV_KEYS as ReadonlyArray<string>).includes(key) && hasStrippedName(key);

/** Aftermath's own settings and test switches (phase 8): never in an agent's child. */
export const PRIVATE_ENV_PREFIX = "AFTERMATH_";

/** The phase-8 denylist (not an allowlist: the CLI needs `PATH`, `HOME`, …). */
export const withoutPrivateEnv = (
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> =>
  Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith(PRIVATE_ENV_PREFIX)));

/**
 * Inherited `GIT_*` keys never reach the agent child (R9-8b), as the server's own git env
 * (`gitBaseEnv`) drops them: `GIT_DIR`, `GIT_COMMON_DIR`, `GIT_CONFIG_PARAMETERS` and the like
 * would point the agent's git at another repository or config. `GIT_EXEC_PATH` passes, as there:
 * a git installed outside its build prefix needs it to find its own helpers.
 */
export const GIT_ENV_KEPT = "GIT_EXEC_PATH";
export const isInheritedGitEnvKey = (key: string): boolean => key.startsWith("GIT_") && key !== GIT_ENV_KEPT;

/**
 * An inherited server env key no agent child gets, on any path (denylist or allowlist): an
 * `AFTERMATH_*` setting, a stripped credential or routing key, or an inherited `GIT_*` key.
 */
export const isAgentChildDeniedEnvKey = (key: string): boolean =>
  key.startsWith(PRIVATE_ENV_PREFIX) || isAccountStrippedEnvKey(key) || isInheritedGitEnvKey(key);
