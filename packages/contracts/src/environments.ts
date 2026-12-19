import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

/*
 * Project environments (cloud spec 2026-12-11, UX decision 2): per project, on the machine where
 * the project lives, a setup script, pinned runtimes, plain env vars and secrets. The vars reach
 * every agent run of the project; the secrets never reach an agent's env (AFT-610), only the setup
 * script and the harness's own runs (the Test stage, merge checks); a secret is sealed at rest
 * with the host's data key and never leaves the host: no RPC returns its value, only its name and
 * when it was set. Browser-safe: Schema and RPC definitions only.
 */

/** An env variable's name (POSIX-portable). */
export const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A runtime's tool name (`node`, `python`, `go`…), mise/asdf style. */
export const RUNTIME_TOOL_PATTERN = /^[a-z0-9_-]{1,32}$/;
/** A pinned version (`22`, `3.12`, `1.22.4`, `lts`…). */
export const RUNTIME_VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,32}$/;
/**
 * Names a project may not set: the shell's own (a run without its `PATH` or `HOME` breaks) and
 * Aftermath's (`AFTERMATH_*` never reaches an agent). The server refuses credential and routing
 * names too (agent-claude's strip list), except `ANTHROPIC_API_KEY` (BYOK).
 */
export const RESERVED_ENV_NAMES: ReadonlyArray<string> = ["PATH", "HOME", "USER", "SHELL"];
export const RESERVED_ENV_PREFIX = "AFTERMATH_";
/** Runtimes reach the setup script as `AFTERMATH_RUNTIME_<TOOL>` (tool upper-cased, `-` as `_`). */
export const RUNTIME_ENV_PREFIX = "AFTERMATH_RUNTIME_";

export const SETUP_SCRIPT_MAX_CHARS = 64_000;
export const ENV_VALUE_MAX_CHARS = 32_768;
/** Vars plus secrets plus runtimes, each at most this many. */
export const ENV_MAX_ENTRIES = 200;
/** The last bytes of a setup run's output kept with its result. */
export const SETUP_OUTPUT_TAIL_BYTES = 4096;

export const LastSetup = Schema.Struct({
  /** `null`: it never exited by itself (timed out, killed, or did not start). */
  exitCode: Schema.NullOr(Schema.Number),
  finishedAt: Schema.Number,
  durationMs: Schema.Number,
  timedOut: Schema.Boolean,
  /** The last `SETUP_OUTPUT_TAIL_BYTES` of stdout and stderr, every secret value masked. */
  outputTail: Schema.String,
});
export type LastSetup = typeof LastSetup.Type;

export const EnvironmentSecretInfo = Schema.Struct({ name: Schema.String, updatedAt: Schema.Number });
export type EnvironmentSecretInfo = typeof EnvironmentSecretInfo.Type;

export const ProjectEnvironment = Schema.Struct({
  projectId: Schema.String,
  setupScript: Schema.String,
  runtimes: Schema.Record(Schema.String, Schema.String),
  vars: Schema.Record(Schema.String, Schema.String),
  /** Names only, by name; never a value. */
  secrets: Schema.Array(EnvironmentSecretInfo),
  lastSetup: Schema.NullOr(LastSetup),
  setupRunning: Schema.Boolean,
  /** `null`: never set. */
  updatedAt: Schema.NullOr(Schema.Number),
});
export type ProjectEnvironment = typeof ProjectEnvironment.Type;

/**
 * Why an environment call failed: the database, a project that does not exist, a refused name or
 * value (`detail` names the field or variable, never a value), secrets on a host without a data
 * key (`unavailable`), or a setup run already going (`running`).
 */
export const ENVIRONMENT_FAILURE_REASONS = ["db", "not-found", "invalid", "unavailable", "running"] as const;
export type EnvironmentFailureReason = (typeof ENVIRONMENT_FAILURE_REASONS)[number];

export class EnvironmentFailed extends Schema.TaggedError<EnvironmentFailed>()("EnvironmentFailed", {
  reason: Schema.Literals(ENVIRONMENT_FAILURE_REASONS),
  detail: Schema.optionalKey(Schema.String),
}) {}

export const EnvironmentRpcs = RpcGroup.make(
  /** The project's environment (an empty one when never set). */
  Rpc.make("GetEnvironment", {
    payload: { projectId: Schema.String },
    success: ProjectEnvironment,
    error: EnvironmentFailed,
  }),
  /**
   * Changes what is given: `setupScript`, `runtimes` and `vars` replace the stored ones; `secrets`
   * patches by name (a value sets it, `null` removes it). Nothing is written when anything is
   * refused. Returns the stored environment.
   */
  Rpc.make("SetEnvironment", {
    payload: {
      projectId: Schema.String,
      setupScript: Schema.optionalKey(Schema.String),
      runtimes: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      vars: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      secrets: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
    },
    success: ProjectEnvironment,
    error: EnvironmentFailed,
  }),
  /**
   * Runs the setup script in the project's directory with its runtimes, vars and secrets, waits for
   * it, and returns the environment with its `lastSetup`. One run per project at a time.
   */
  Rpc.make("RunSetup", {
    payload: { projectId: Schema.String },
    success: ProjectEnvironment,
    error: EnvironmentFailed,
  }),
);
