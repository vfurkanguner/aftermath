import { createHash } from "node:crypto";
import type { FailWith, FailWithError } from "./fixture.js";

/**
 * Raw Claude Agent SDK frames the scripted agent builds itself (phase 9), in the shapes the
 * bundled CLI 0.3.332 was recorded emitting. They are replayed through the Claude adapter's own
 * mapping (`replaySdkFrames`), never mapped here.
 */

/** The fields of the adapter's real `query()` options an echo turn reports. */
export interface EchoOptionsView {
  readonly sandbox: unknown;
  readonly env: Readonly<Record<string, string | undefined>> | undefined;
  readonly settingSources: unknown;
  /** The SDK `mcpServers` option (shared MCP servers, spec §11.9); echoed as names + digest only. */
  readonly mcpServers: Readonly<Record<string, unknown>> | undefined;
  /** Phase 13: the option's in-process (SDK) servers and their tool names; null without any. */
  readonly sdkMcp: Readonly<Record<string, ReadonlyArray<string>>> | null;
  /** Kanban agent pipeline: the `systemPrompt` option's `append` (a column preset); null without one. */
  readonly systemPromptAppend: string | null;
  /** Kanban agent pipeline: the `disallowedTools` option; null without one. */
  readonly disallowedTools: ReadonlyArray<string> | null;
  /** AFT-642: the `effort` option; null without one. */
  readonly effort: string | null;
}

/** The prefix of an echo turn's one reply. */
export const ECHO_OPTIONS_PREFIX = "OPTIONS ";
/** Only env key NAMES matching this are echoed; no value ever is (PATH's dirs aside, below). */
const ECHO_ENV_KEY = /^(CLAUDE_|ANTHROPIC_)/;
const CONFIG_DIR_ENV = "CLAUDE_CONFIG_DIR";

/** The model name the CLI gives its own synthetic (error) assistant messages. */
const SYNTHETIC_MODEL = "<synthetic>";
const RETRY_MAX = 10;
const RETRY_DELAY_MS = 500;

/** The HTTP status each replayed error arrives with on an `api_retry` frame. */
const RETRY_STATUS: Readonly<Record<FailWithError, number>> = {
  authentication_failed: 401,
  oauth_org_not_allowed: 403,
  verification_required: 403,
  billing_error: 400,
  rate_limit: 429,
};

/**
 * The synthetic assistant text per error. `authentication_failed` is the CLI's recorded wording
 * (fresh config dir, no credential); `rate_limit` is the CLI's 429 shape; the others are stand-ins
 * that never match a login pattern.
 */
const ERROR_TEXT: Readonly<Record<FailWithError, string>> = {
  authentication_failed: "Not logged in · Please run /login",
  oauth_org_not_allowed: "Your organization does not allow this login",
  verification_required: "Account verification required",
  billing_error: "Credit balance is too low",
  // The CLI's own wording for a 429, so the board classifies it `rate-limit`.
  rate_limit:
    'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}',
};

const zeroUsage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};

const initFrame = (sessionId: string, turnId: string, apiKeySource: string) => ({
  type: "system",
  subtype: "init",
  apiKeySource,
  session_id: sessionId,
  uuid: `${turnId}-init`,
});

const assistantText = (
  sessionId: string,
  id: string,
  text: string,
  error?: FailWithError,
) => ({
  type: "assistant",
  message: {
    id,
    type: "message",
    role: "assistant",
    model: SYNTHETIC_MODEL,
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: zeroUsage,
  },
  parent_tool_use_id: null,
  ...(error === undefined ? {} : { error }),
  session_id: sessionId,
  uuid: `${id}-uuid`,
});

const resultFrame = (sessionId: string, turnId: string, isError: boolean, text: string) => ({
  type: "result",
  subtype: "success",
  is_error: isError,
  result: text,
  duration_ms: 0,
  duration_api_ms: 0,
  num_turns: 1,
  total_cost_usd: 0,
  usage: zeroUsage,
  modelUsage: {},
  permission_denials: [],
  session_id: sessionId,
  uuid: `${turnId}-result`,
});

/** A failure replay (see `FailWith` in the fixture schema). */
export const failWithFrames = (failWith: FailWith, sessionId: string, turnId: string): unknown[] => {
  const error = failWith.assistantError;
  const text = ERROR_TEXT[error];
  const tail = [
    assistantText(sessionId, `${turnId}-error`, text, error),
    resultFrame(sessionId, turnId, true, text),
  ];
  if (failWith.via === "assistant") return [initFrame(sessionId, turnId, "none"), ...tail];
  const retry = (attempt: number) => ({
    type: "system",
    subtype: "api_retry",
    attempt,
    max_retries: RETRY_MAX,
    retry_delay_ms: RETRY_DELAY_MS,
    error_status: RETRY_STATUS[error],
    error,
    session_id: sessionId,
    uuid: `${turnId}-retry-${attempt}`,
  });
  return [initFrame(sessionId, turnId, "ANTHROPIC_API_KEY"), retry(1), retry(2), ...tail];
};

/** JSON with every object's keys sorted, recursively (arrays keep their order). */
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    const parts = Object.keys(obj)
      .filter((key) => obj[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`);
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};

/**
 * R24: the `mcpServers` option as its sorted names and the SHA-256 hex of its canonical JSON,
 * never a command, arg, env, url or header value. `null` when the option is absent.
 */
const mcpView = (
  mcpServers: EchoOptionsView["mcpServers"],
): { readonly names: ReadonlyArray<string>; readonly digest: string } | null =>
  mcpServers === undefined
    ? null
    : {
        names: Object.keys(mcpServers).sort(),
        digest: createHash("sha256").update(canonicalJson(mcpServers)).digest("hex"),
      };

/** The echo reply's JSON, from the options object the adapter handed `query()`. */
export const echoOptionsText = (options: EchoOptionsView): string => {
  const env = options.env ?? {};
  return `${ECHO_OPTIONS_PREFIX}${JSON.stringify({
    sandbox: options.sandbox ?? null,
    envKeys: Object.keys(env)
      .filter((key) => ECHO_ENV_KEY.test(key) && env[key] !== undefined)
      .sort(),
    configDir: env[CONFIG_DIR_ENV] ?? null,
    settingSources: options.settingSources ?? null,
    // The child's PATH dirs (not a credential): proves the login-shell PATH reaches the child.
    pathDirs: (env.PATH ?? "").split(":").filter((dir) => dir !== ""),
    mcp: mcpView(options.mcpServers),
    sdkMcp: options.sdkMcp,
    // Final review I2: the turn's agent env reached the child env (a non-secret flag).
    e2eTelemetryDisabled: env.E2E_TELEMETRY_DISABLED ?? null,
    // Kanban agent pipeline: the column preset (owner-written prompt text, e2e fixtures only) and
    // the turn's disallowed tools.
    systemAppend: options.systemPromptAppend,
    disallowedTools: options.disallowedTools,
    effort: options.effort,
  })}`;
};

/** An echo turn: one non-streamed text (one text delta), then a success result. */
export const echoOptionsFrames =
  (sessionId: string, turnId: string) =>
  (options: EchoOptionsView): unknown[] => [
    assistantText(sessionId, `${turnId}-echo`, echoOptionsText(options)),
    resultFrame(sessionId, turnId, false, ""),
  ];
