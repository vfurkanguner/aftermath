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
   * File ops run in order after the gate ALLOWS this step, before its tool-result. The gate
   * judges the step by its own tool name, so name write steps `Write`/`Edit`: a step named
   * with a read-only tool (e.g. `Read`) is auto-allowed and may still write inside the cwd.
   */
  apply: Schema.optionalKey(Schema.Array(FileOp)),
});
const FailStep = Schema.Struct({
  type: Schema.Literal("fail"),
  message: Schema.String,
});
/** The adapter stream itself FAILS here (an `AgentError`, as a crashed CLI would), not a `turn-failed` event. */
const CrashStep = Schema.Struct({
  type: Schema.Literal("crash"),
  message: Schema.String,
});
const HangStep = Schema.Struct({
  type: Schema.Literal("hang"),
});

export const Step = Schema.Union([TextStep, ReasoningStep, ToolStep, FailStep, CrashStep, HangStep]);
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
  /** Rate-limit signals, emitted right after `session`. */
  rateLimits: Schema.optionalKey(Schema.Array(FixtureRateLimit)),
  /** End the stream with no `turn-completed` (usage only): the engine must still close the turn. */
  omitTerminal: Schema.optionalKey(Schema.Boolean),
  /**
   * Simulates a pruned transcript: a turn that resumes a session fails, before any
   * event, the way the Claude CLI does for a missing `--resume` id. A fresh turn
   * (no resume) plays the steps normally.
   */
  missingResume: Schema.optionalKey(Schema.Boolean),
});
export type Fixture = typeof Fixture.Type;
