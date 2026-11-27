import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { NonNegativeInt, PositiveInt } from "./domain.js";
import { DbError, NotFound } from "./errors.js";

/*
 * The integrated terminal. Browser-safe: Schema and RPC definitions only. Terminal input and
 * output are never logged, and never appear in an error.
 */

/** The server's replay ring per terminal. */
export const TERMINAL_SCROLLBACK_BYTES = 262_144;
/** Unacked output that pauses the PTY. */
export const TERMINAL_PAUSE_BYTES = 131_072;
/** Unacked output below which a paused PTY resumes. */
export const TERMINAL_RESUME_BYTES = 32_768;
export const TERMINAL_INPUT_MAX_BYTES = 65_536;
/** Input accepted but not yet taken by the PTY; past it `WriteTerminal` fails `TerminalBusy`. */
export const TERMINAL_INPUT_QUEUE_MAX_BYTES = 1_048_576;
export const TERMINAL_MAX_OPEN = 16;
/** How long a PTY with no attached view survives before it is reaped. */
export const TERMINAL_DETACHED_TTL_MS = 60_000;
/** Between the polite signal and the kill of a closing PTY. */
export const TERMINAL_KILL_GRACE_MS = 500;
export const TERMINAL_MIN_COLS = 2;
export const TERMINAL_MAX_COLS = 1000;
export const TERMINAL_MIN_ROWS = 1;
export const TERMINAL_MAX_ROWS = 500;
/** The renderer's xterm scrollback. */
export const XTERM_SCROLLBACK_LINES = 5000;

const Cols = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(TERMINAL_MIN_COLS),
  Schema.isLessThanOrEqualTo(TERMINAL_MAX_COLS),
);
const Rows = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(TERMINAL_MIN_ROWS),
  Schema.isLessThanOrEqualTo(TERMINAL_MAX_ROWS),
);

export const TerminalInfo = Schema.Struct({
  terminalId: Schema.String,
  projectId: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  pid: PositiveInt,
  /** The shell's basename only, never its path. */
  shell: Schema.String,
});
export type TerminalInfo = typeof TerminalInfo.Type;

export const TerminalEvent = Schema.Union([
  /** Exactly one, first on every attach: the scrollback ring (at most `TERMINAL_SCROLLBACK_BYTES`). */
  Schema.Struct({
    type: Schema.Literal("replay"),
    data: Schema.String,
    truncated: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("data"), data: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("exit"),
    exitCode: Schema.NullOr(Schema.Int),
    signal: Schema.NullOr(Schema.Int),
  }),
]);
export type TerminalEvent = typeof TerminalEvent.Type;

export class TerminalNotFound extends Schema.TaggedError<TerminalNotFound>()("TerminalNotFound", {
  terminalId: Schema.String,
}) {}
export class TerminalUnavailable extends Schema.TaggedError<TerminalUnavailable>()(
  "TerminalUnavailable",
  {
    reason: Schema.Literals(["cwd-missing", "limit", "spawn-failed", "helper-not-executable"]),
  },
) {}
export class TerminalInputTooLarge extends Schema.TaggedError<TerminalInputTooLarge>()(
  "TerminalInputTooLarge",
  { bytes: NonNegativeInt, max: NonNegativeInt },
) {}

/** The shell is not reading its input fast enough: retry the same chunk once it drains. */
export class TerminalBusy extends Schema.TaggedError<TerminalBusy>()("TerminalBusy", {
  queuedBytes: NonNegativeInt,
  max: NonNegativeInt,
}) {}

export const TerminalRpcs = RpcGroup.make(
  /** The shell starts in the project's workdir (`workdirFor`). `cols`/`rows` are bounded. */
  Rpc.make("OpenTerminal", {
    payload: {
      projectId: Schema.String,
      threadId: Schema.optionalKey(Schema.String),
      cols: Cols,
      rows: Rows,
    },
    success: TerminalInfo,
    error: Schema.Union([NotFound, TerminalUnavailable, DbError]),
  }),
  /**
   * Emits exactly one `replay` first, then live `data`, then `exit`. An exited terminal stays
   * attachable until its TTL runs out: attaching replays the scrollback, then emits `exit`.
   */
  Rpc.make("AttachTerminal", {
    payload: { terminalId: Schema.String },
    success: TerminalEvent,
    error: Schema.Union([TerminalNotFound, DbError]),
    stream: true,
  }),
  /**
   * `seq` makes a retried write idempotent: per attachment, start at 1 and increase by one per
   * write. The server ignores (succeeds without applying) a write whose `seq` is at or below the
   * last one it applied for the terminal; the count restarts at each `AttachTerminal`. A write
   * that failed (busy, too large) was not applied, so it is retried with the same `seq`.
   */
  Rpc.make("WriteTerminal", {
    payload: {
      terminalId: Schema.String,
      data: Schema.String,
      seq: Schema.optionalKey(PositiveInt),
    },
    error: Schema.Union([TerminalNotFound, TerminalInputTooLarge, TerminalBusy]),
  }),
  Rpc.make("ResizeTerminal", {
    payload: { terminalId: Schema.String, cols: Cols, rows: Rows },
    error: TerminalNotFound,
  }),
  /** Idempotent: an unknown id is a no-op. */
  Rpc.make("CloseTerminal", { payload: { terminalId: Schema.String } }),
  /** Live PTYs only. */
  Rpc.make("ListTerminals", { payload: {}, success: Schema.Array(TerminalInfo) }),
);
