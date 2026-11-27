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

export const Fixture = Schema.Struct({
  steps: Schema.Array(Step),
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
