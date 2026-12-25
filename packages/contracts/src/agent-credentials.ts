import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { ACCOUNT_STATUSES } from "./accounts.js";
import {
  TERMINAL_MAX_COLS,
  TERMINAL_MAX_ROWS,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  TerminalInfo,
  TerminalUnavailable,
} from "./terminal.js";

/*
 * How a host's agents authenticate (Settings › Agent account). Two methods:
 *
 * - `api-key`: the owner's own Anthropic API key, or Bedrock / Vertex credentials. Stored on the
 *   host only, sealed with its data key; never sent back to any client, the auth Worker or a log.
 *   Every agent turn on the host gets it as the provider's env variables.
 * - `subscription`: the owner's own Claude subscription, signed in to the official Claude Code CLI
 *   on the host through the CLI's own login (a terminal running `claude auth login`). Aftermath
 *   shows that terminal and the CLI's `auth status` result, never builds a login form, and never
 *   reads, copies, stores or forwards the CLI's credential files or tokens. On a managed cloud host
 *   it is offered only when the control plane's switch says so (off by default); own servers and
 *   Macs always offer it.
 */

export const AGENT_AUTH_METHODS = ["subscription", "api-key"] as const;
export const AgentAuthMethod = Schema.Literals(AGENT_AUTH_METHODS);
export type AgentAuthMethod = typeof AgentAuthMethod.Type;

export const API_KEY_PROVIDERS = ["anthropic", "bedrock", "vertex"] as const;
export const ApiKeyProvider = Schema.Literals(API_KEY_PROVIDERS);
export type ApiKeyProvider = typeof ApiKeyProvider.Type;

export interface ApiKeyField {
  readonly name: string;
  readonly label: string;
  /** Secret fields are never shown back; non-secret ones (a region, a project id) are. */
  readonly secret: boolean;
  readonly optional?: boolean;
  /** A multi-line value (a service account's JSON). */
  readonly multiline?: boolean;
  readonly placeholder?: string;
}

export interface ApiKeyProviderInfo {
  readonly label: string;
  readonly fields: ReadonlyArray<ApiKeyField>;
}

/** The fields each provider takes, in form order (the UI and the server's checks share them). */
export const API_KEY_PROVIDER_INFO: Readonly<Record<ApiKeyProvider, ApiKeyProviderInfo>> = {
  anthropic: {
    label: "Anthropic API key",
    fields: [{ name: "apiKey", label: "API key", secret: true, placeholder: "sk-ant-…" }],
  },
  bedrock: {
    label: "Amazon Bedrock",
    fields: [
      { name: "region", label: "AWS region", secret: false, placeholder: "us-east-1" },
      { name: "accessKeyId", label: "Access key ID", secret: true },
      { name: "secretAccessKey", label: "Secret access key", secret: true },
      { name: "sessionToken", label: "Session token", secret: true, optional: true },
    ],
  },
  vertex: {
    label: "Google Vertex AI",
    fields: [
      { name: "projectId", label: "Project ID", secret: false },
      { name: "region", label: "Region", secret: false, placeholder: "us-east5" },
      { name: "serviceAccountJson", label: "Service account key (JSON)", secret: true, multiline: true },
    ],
  },
};

/** A value's longest accepted length (a service account JSON is a few KB). */
export const API_KEY_FIELD_MAX = 16_384;

/** The last Test's result. `message` is ready to show and never carries a key. */
export const AgentKeyTest = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.String,
  /** Epoch ms. */
  at: Schema.Number,
});
export type AgentKeyTest = typeof AgentKeyTest.Type;

/**
 * Whether the host's agents can sign in: `ready`, `needed` (the owner must act: `fix` says how), or
 * `unknown` (not checked yet).
 */
export const AGENT_SIGN_IN_STATES = ["ready", "needed", "unknown"] as const;
export type AgentSignInState = (typeof AGENT_SIGN_IN_STATES)[number];

/**
 * What the Machines list shows of a host's agent sign-in (carried in `HostHealth.agentAuth`). No
 * secret, no email: the method, the provider and whether it works.
 */
export const AgentAuthSummary = Schema.Struct({
  /** `null`: the owner has not chosen one. */
  method: Schema.NullOr(AgentAuthMethod),
  provider: Schema.NullOr(ApiKeyProvider),
  state: Schema.Literals(AGENT_SIGN_IN_STATES),
  /** When `state` is `needed`: what to do, ready to show. */
  fix: Schema.NullOr(Schema.String),
});
export type AgentAuthSummary = typeof AgentAuthSummary.Type;

export const AgentCredentialState = Schema.Struct({
  method: Schema.NullOr(AgentAuthMethod),
  /** The stored key's provider; `null` when no key is stored. */
  provider: Schema.NullOr(ApiKeyProvider),
  /** The stored key's non-secret fields (a region, a project id); never a secret one. */
  details: Schema.Record(Schema.String, Schema.String),
  lastTest: Schema.NullOr(AgentKeyTest),
  /** A managed cloud host (its control plane runs it). */
  managed: Schema.Boolean,
  /** Whether "Sign in with your Claude account" is offered here (always on an own server or Mac). */
  subscriptionAllowed: Schema.Boolean,
  /** The CLI's own login on this host, from its `auth status` (the default agent account). */
  subscriptionStatus: Schema.Literals(ACCOUNT_STATUSES),
  /** False on a host without a data key: no key can be stored. */
  canStoreKey: Schema.Boolean,
  summary: AgentAuthSummary,
});
export type AgentCredentialState = typeof AgentCredentialState.Type;

/**
 * `db`; `invalid` (`detail` names the field, never a value); `unavailable` (no data key, so no key
 * can be sealed); `not-allowed` (the subscription sign-in is switched off on this managed host);
 * `no-key` (Test with no key stored); `no-account` (the account is gone, or is not a Claude account).
 */
export const AGENT_CREDENTIAL_FAILURE_REASONS = ["db", "invalid", "unavailable", "not-allowed", "no-key", "no-account"] as const;
export type AgentCredentialFailureReason = (typeof AGENT_CREDENTIAL_FAILURE_REASONS)[number];

export class AgentCredentialFailed extends Schema.TaggedError<AgentCredentialFailed>()("AgentCredentialFailed", {
  reason: Schema.Literals(AGENT_CREDENTIAL_FAILURE_REASONS),
  detail: Schema.optionalKey(Schema.String),
}) {}

const Cols = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(TERMINAL_MIN_COLS),
  Schema.isLessThanOrEqualTo(TERMINAL_MAX_COLS),
);
const Rows = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(TERMINAL_MIN_ROWS),
  Schema.isLessThanOrEqualTo(TERMINAL_MAX_ROWS),
);

/** Whose sign-in: a Claude account's id; left out, the host's default agent account. */
const ForAccount = { accountId: Schema.optionalKey(Schema.String) };

export const AgentCredentialRpcs = RpcGroup.make(
  Rpc.make("GetAgentCredential", {
    payload: ForAccount,
    success: AgentCredentialState,
    error: AgentCredentialFailed,
  }),
  /** Seals and stores the key (replacing any stored one) and makes `api-key` the method. */
  Rpc.make("SetAgentApiKey", {
    payload: { ...ForAccount, provider: ApiKeyProvider, fields: Schema.Record(Schema.String, Schema.String) },
    success: AgentCredentialState,
    error: AgentCredentialFailed,
  }),
  /** Deletes the stored key; the method becomes unset when it was `api-key`. */
  Rpc.make("ClearAgentApiKey", {
    payload: ForAccount,
    success: AgentCredentialState,
    error: AgentCredentialFailed,
  }),
  /** `subscription` is refused (`not-allowed`) where the switch is off. */
  Rpc.make("SetAgentAuthMethod", {
    payload: { ...ForAccount, method: AgentAuthMethod },
    success: AgentCredentialState,
    error: AgentCredentialFailed,
  }),
  /** Checks the stored key with its provider; the result is kept as `lastTest`. */
  Rpc.make("TestAgentApiKey", {
    payload: ForAccount,
    success: AgentCredentialState,
    error: AgentCredentialFailed,
  }),
  /** Runs the CLI's `auth status` again (the subscription's signed in / not). */
  Rpc.make("CheckAgentSignIn", {
    payload: ForAccount,
    success: AgentCredentialState,
    error: AgentCredentialFailed,
  }),
  /**
   * A terminal running the official CLI's own `auth login` (or `logout`) on this host: the CLI's
   * flow and Anthropic's pages; Aftermath only shows the terminal. Refused (`not-allowed`) where
   * the subscription sign-in is switched off.
   */
  Rpc.make("OpenAgentSignInTerminal", {
    payload: { action: Schema.Literals(["login", "logout"]), cols: Cols, rows: Rows },
    success: TerminalInfo,
    error: Schema.Union([AgentCredentialFailed, TerminalUnavailable]),
  }),
);
