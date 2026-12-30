import { BoundedName, CostUsd } from "@aftermath/contracts";
import { Schema } from "effect";

/** Scripted-agent fixture schema. A bad fixture fails the turn with its decode error. */

export const DEFAULT_CHUNK_SIZE = 12;
export const DEFAULT_CHUNK_MS = 15;

const TextStep = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
  chunkSize: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  chunkMs: Schema.optionalKey(Schema.Number),
});
const ReasoningStep = Schema.Struct({
  type: Schema.Literal("reasoning"),
  text: Schema.String,
  chunkMs: Schema.optionalKey(Schema.Number),
});
/** Bounds the expanded size of a `repeat` write. */
export const REPEAT_MAX_COUNT = 1_000_000;

const WriteOp = Schema.Struct({
  op: Schema.Literal("write"),
  path: Schema.String,
  /** Exactly one of text / base64 / repeat, checked when the step runs. */
  text: Schema.optionalKey(Schema.String),
  base64: Schema.optionalKey(Schema.String),
  repeat: Schema.optionalKey(
    Schema.Struct({
      line: Schema.String,
      count: Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(REPEAT_MAX_COUNT),
      ),
    }),
  ),
});
const DeleteOp = Schema.Struct({ op: Schema.Literal("delete"), path: Schema.String });
const RenameOp = Schema.Struct({
  op: Schema.Literal("rename"),
  from: Schema.String,
  to: Schema.String,
});
export const FileOp = Schema.Union([WriteOp, DeleteOp, RenameOp]);
export type FileOp = typeof FileOp.Type;

const ToolStep = Schema.Struct({
  type: Schema.Literal("tool"),
  name: Schema.String,
  input: Schema.Json,
  output: Schema.String,
  isError: Schema.optionalKey(Schema.Boolean),
  /**
   * The Claude SDK's order: the adapter asks for approval in the same tick as it emits the
   * call, before the engine has pulled the call from the adapter's stream.
   */
  raceApproval: Schema.optionalKey(Schema.Boolean),
  /**
   * Strings in `input`, `output`, `blockedPath` and the `apply` paths may hold the `turnTool`
   * placeholders `{{promptLast}}` and `{{promptWord.<n>}}`, filled before the call.
   *
   * File ops run in order after the gate ALLOWS this step, before its tool-result. The gate
   * judges the step by its own tool name, so name write steps `Write`/`Edit`: a step named
   * with a read-only tool (e.g. `Read`) is auto-allowed and may still write inside the cwd.
   */
  apply: Schema.optionalKey(Schema.Array(FileOp)),
  /**
   * The agent's own "outside the allowed dirs" flag, sent to the gate as `ToolAsk.blockedPath`
   * (the Claude SDK's `canUseTool` option: a sandboxed Read or Bash that left the cwd).
   * Auto-mode approvals: a read with one goes through in Auto.
   */
  blockedPath: Schema.optionalKey(Schema.String),
  /** C1 §4: the tool runs this long (its result comes `holdMs` after its call; nothing streams meanwhile). */
  holdMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
const FailStep = Schema.Struct({
  type: Schema.Literal("fail"),
  message: Schema.String,
  /**
   * C1 §2: only the first turn (of any thread, this server) to reach a `fail` step with this key
   * fails; every later one goes on past it (a transient error that a retry gets through).
   */
  once: Schema.optionalKey(Schema.String),
});
/** The adapter stream itself FAILS here (an `AgentError`, as a crashed CLI would), not a `turn-failed` event. */
const CrashStep = Schema.Struct({
  type: Schema.Literal("crash"),
  message: Schema.String,
});
const HangStep = Schema.Struct({
  type: Schema.Literal("hang"),
});
/**
 * An adapter's `notice` (a note the owner must see in the chat), as the Codex adapter sends when
 * the account's own Codex MCP servers run without the gate asking.
 */
const NoticeStep = Schema.Struct({
  type: Schema.Literal("notice"),
  text: Schema.String,
});
/**
 * AFT-571: a background `Bash` command as Claude runs one (`run_in_background`): its call and
 * launch result, and the adapter's `job` signal. It keeps running until the agent's session ends
 * (a Stop of the turn ends it here, as the CLI's session closes): then `sessionEnded` is said.
 */
const BackgroundBashStep = Schema.Struct({
  type: Schema.Literal("backgroundBash"),
  command: Schema.String,
});
/**
 * Phase 13: starts the turn's own MCP server `server` (`TurnContext.turnMcpServers`) the way the
 * agent CLI does (stdio, the turn's cwd, the server's env without `AFTERMATH_*` plus the server's
 * `env`), runs the MCP handshake, lists its tools and calls `call` (no arguments) when given,
 * then closes its stdin and waits for it to exit. Emits a tool call and a result naming the tools.
 */
const McpProbeStep = Schema.Struct({
  type: Schema.Literal("mcpProbe"),
  server: Schema.String,
  call: Schema.optionalKey(Schema.String),
});

/**
 * Phase 13 (agent card tools): calls `tool` of the turn's in-process server `server`
 * (`TurnContext.turnToolServers`) the way the Claude adapter's SDK server does: the approval
 * gate first (`ctx.approve`, as the adapter's `canUseTool`; a denial is the tool error
 * "Denied by the user."), then the handler's text as the tool result. Emits the call as
 * `mcp__<server>__<tool>`. Input strings may hold placeholders, filled before the call:
 * `{{promptLast}}` (the prompt's last whitespace-separated word) and `{{saved.<key>.<path>}}`
 * (a dotted path into the JSON result an earlier step of this turn saved with `saveAs`) and
 * `{{promptWord.<n>}}` (the prompt's n-th whitespace-separated word, 0 = the first).
 * Without that server or tool on the turn the result is an error naming what is missing.
 * `imageTo` (phase 12, `device_screenshot`): the result's picture, if any, is written to this
 * path inside the turn's cwd (what a model would see), and the result text names its size.
 */
const TurnToolStep = Schema.Struct({
  type: Schema.Literal("turnTool"),
  server: Schema.String,
  tool: Schema.String,
  input: Schema.Record(Schema.String, Schema.String),
  saveAs: Schema.optionalKey(Schema.String),
  imageTo: Schema.optionalKey(Schema.String),
});
/**
 * Final review I2: a `Bash` call the way the agent CLI runs one: a child of the turn (its cwd; the
 * server's env without `AFTERMATH_*` plus the turn's `agentEnv`, as the CLI's own env is) running
 * `/usr/bin/env`. The result lists `keys` as `KEY=value` (or `KEY unset`), nothing else.
 */
const BashEnvStep = Schema.Struct({
  type: Schema.Literal("bashEnv"),
  keys: Schema.Array(Schema.String),
});
/**
 * Computer use (decision 2026-12-12): runs `command` (an absolute path, `{{promptWord.N}}` filled)
 * as a child of the server, as an agent's Bash runs: its stdout is the tool result. Test-only, like
 * every scripted step: it proves what Aftermath's children may do (e.g. macOS permissions).
 */
const ExecStep = Schema.Struct({
  type: Schema.Literal("exec"),
  command: Schema.String,
  args: Schema.Array(Schema.String),
});
/** Phase 13: the names of the turn's in-process tools, as one tool result (`none` without any). */
const TurnToolsStep = Schema.Struct({
  type: Schema.Literal("turnTools"),
});
/**
 * Phase 13: waits until `count` turns (of any thread, this server) reached the barrier `name`,
 * then all of them go on in the same tick. The wait ends anyway after `timeoutMs` (default 60 s).
 */
const BarrierStep = Schema.Struct({
  type: Schema.Literal("barrier"),
  name: Schema.String,
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

/**
 * MCP Apps (spec 2026-12-07): plays the agent CLI's part for a tool that has a view. Starts the
 * stdio server `command args` (cwd: the turn's; `{{node}}` is this process's Node, run as Node;
 * `{{fixtures}}` in an arg is the fixtures dir), lists its tools, reads `tool`'s `ui://` resource,
 * calls `tool` with `input`, and emits the call, the view (`mcp-app-view`, its connection `null`
 * when `unreachable`), then the result (`mcp-app-result` and `tool-result`) after `holdMs`. The
 * call goes through the gate first, as the model's would. The server is named `server`.
 */
const McpAppStep = Schema.Struct({
  type: Schema.Literal("mcpApp"),
  server: Schema.String,
  command: Schema.String,
  args: Schema.Array(Schema.String),
  tool: Schema.String,
  input: Schema.Json,
  holdMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  unreachable: Schema.optionalKey(Schema.Boolean),
  /**
   * The view's connection names a command that cannot start, as for a server that refuses a second
   * connection: the host has a config but its own dial fails.
   */
  brokenConnection: Schema.optionalKey(Schema.Boolean),
});

export const Step = Schema.Union([
  TextStep,
  ReasoningStep,
  ToolStep,
  FailStep,
  CrashStep,
  HangStep,
  NoticeStep,
  BackgroundBashStep,
  McpProbeStep,
  McpAppStep,
  BashEnvStep,
  ExecStep,
  TurnToolStep,
  TurnToolsStep,
  BarrierStep,
]);
export type Step = typeof Step.Type;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** This turn's own usage, emitted exactly; `uncachedInputTokens` + both cache counts make `inputTokens`. */
const FixtureUsage = Schema.Struct({
  uncachedInputTokens: Count,
  cacheReadTokens: Count,
  cacheCreationTokens: Count,
  outputTokens: Count,
  costUsd: Schema.NullOr(CostUsd),
  model: BoundedName,
  durationMs: Count,
});
export type FixtureUsage = typeof FixtureUsage.Type;

/**
 * The session's running totals, reported the way Claude reports them. The adapter differences
 * them against `TurnContext.usageBaseline` with the same rule the Claude adapter uses.
 */
const FixtureCumulativeUsage = Schema.Struct({
  costUsd: CostUsd,
  uncachedInputTokens: Count,
  cacheReadTokens: Count,
  cacheCreationTokens: Count,
  outputTokens: Count,
  model: BoundedName,
});
export type FixtureCumulativeUsage = typeof FixtureCumulativeUsage.Type;

/** An ISO 8601 UTC instant; a typo fails the fixture instead of reaching the panel. */
const IsoUtc = Schema.String.check(
  Schema.isPattern(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,3})?Z$/),
);

const FixtureRateLimit = Schema.Struct({
  window: BoundedName,
  status: Schema.Literals(["allowed", "warning", "rejected", "unknown"]),
  /** Percent; clamped to 0–100 the way the Claude adapter clamps. */
  usedPct: Schema.NullOr(Schema.Number),
  /** ISO 8601 UTC, e.g. `2099-01-01T15:40:00Z`. */
  resetsAt: Schema.NullOr(IsoUtc),
});

/** The longest `echoDelayMs` a fixture may ask for. */
export const ECHO_DELAY_MAX_MS = 60_000;

/** The SDK assistant errors a `failWith` can replay: three login ones and two that are not. */
export const FAIL_WITH_ERRORS = [
  "authentication_failed",
  "oauth_org_not_allowed",
  "verification_required",
  "billing_error",
  "rate_limit",
] as const;
export type FailWithError = (typeof FAIL_WITH_ERRORS)[number];

/**
 * How the failure arrives, both recorded from the bundled CLI 0.3.332:
 * - `api-retry` (default; Task 0's S3, a rejected key): `init`, then `system/api_retry` frames
 *   with the error and its HTTP status. A login error ends the turn on the second one (R9-2);
 *   for any other error the replay goes on with the assistant/result pair below.
 * - `assistant` (Task 3's fresh-config spike, no credential at all): `init` with
 *   `apiKeySource: "none"`, a synthetic assistant message carrying `error`, then an error result.
 */
const FailWith = Schema.Struct({
  assistantError: Schema.Literals(FAIL_WITH_ERRORS),
  via: Schema.optionalKey(Schema.Literals(["api-retry", "assistant"])),
});
export type FailWith = typeof FailWith.Type;

export const Fixture = Schema.Struct({
  steps: Schema.Array(Step),
  /** This turn's usage. Absent (and no `cumulativeUsage`): the fixed default usage. */
  usage: Schema.optionalKey(FixtureUsage),
  /** Cumulative session totals; wins over `usage` when both are set. */
  cumulativeUsage: Schema.optionalKey(FixtureCumulativeUsage),
  /**
   * Raw Claude Agent SDK messages (`SDKMessage` shapes: `assistant`, `stream_event`,
   * `rate_limit_event`, `conversation_reset`, `result`), replayed through the Claude adapter's
   * own mapping instead of `steps` and every other usage field. String placeholders, replaced
   * before the replay: `{{sessionId}}` (the turn's session, as for `steps`), `{{newSessionId}}`
   * (a session id this turn starts, e.g. after `/clear`), and `{{now+Ns}}` / `{{now+Nms}}`
   * (a JSON number: now plus N seconds, as epoch seconds or epoch ms; N may be negative).
   */
  sdkFrames: Schema.optionalKey(Schema.Array(Schema.Json)),
  /**
   * With `sdkFrames`: hold this many ms after each mapped `tool-call` (at most
   * `ECHO_DELAY_MAX_MS`), so the turn is visibly mid-tool meanwhile (a running subagent, say).
   */
  sdkToolHoldMs: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(ECHO_DELAY_MAX_MS)),
  ),
  /** Rate-limit signals, emitted right after `session`. */
  rateLimits: Schema.optionalKey(Schema.Array(FixtureRateLimit)),
  /** End the stream with no `turn-completed` (usage only): the engine must still close the turn. */
  omitTerminal: Schema.optionalKey(Schema.Boolean),
  /**
   * AFT-530: the suggested next message this agent reports a moment after the turn completed (as
   * Claude's CLI sends its `prompt_suggestion` after the result). Only for a turn with
   * `suggestNext`, and only when the scripted agent stands in for one that suggests.
   */
  suggestion: Schema.optionalKey(Schema.String),
  /**
   * Simulates a pruned transcript: a turn that resumes a session fails, before any
   * event, the way the Claude CLI does for a missing `--resume` id. A fresh turn
   * (no resume) plays the steps normally.
   */
  missingResume: Schema.optionalKey(Schema.Boolean),
  /**
   * Phase 9 (spec R9 tier a): the turn runs the Claude adapter's real option code through the SDK
   * replay with a capturing `query()`, and replies with one text, `OPTIONS ` + JSON of
   * `{ sandbox, envKeys, configDir, settingSources, pathDirs, mcp }` as the adapter built them
   * (`envKeys`: the sorted `CLAUDE_*`/`ANTHROPIC_*` env key names only, never a value; `mcp`:
   * `null` without an `mcpServers` option, else `{ names, digest }`, the sorted server names and
   * the SHA-256 hex of the option's canonical JSON, keys sorted recursively, never a value, R24;
   * in-process SDK servers are left out of it), and `sdkMcp` (phase 13: `null`, or each in-process
   * server's name with its tool names), plus `systemAppend` and `disallowedTools` (kanban agent
   * pipeline: the `systemPrompt` option's `append` and the `disallowedTools` option, each `null`
   * when absent).
   * Wins over `steps`.
   */
  echoOptions: Schema.optionalKey(Schema.Boolean),
  /**
   * With `echoOptions`: hold the echo text this many ms (at most `ECHO_DELAY_MAX_MS`). The
   * options are captured when the turn starts (the adapter's `query()` call), before the hold,
   * so a change made while the turn runs shows only in the NEXT turn's echo.
   */
  echoDelayMs: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(ECHO_DELAY_MAX_MS)),
  ),
  /** Phase 9: replays a recorded login (or non-login) failure through the Claude mapping. */
  failWith: Schema.optionalKey(FailWith),
});
export type Fixture = typeof Fixture.Type;
