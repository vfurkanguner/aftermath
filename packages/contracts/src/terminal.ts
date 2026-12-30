import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { NonNegativeInt, PositiveInt } from "./domain.js";
import { DbError, NotFound, OwnerOnlySetting } from "./errors.js";
import { Actor } from "./events.js";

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
  /** `null` for an account terminal (phase 9), which belongs to no project. */
  projectId: Schema.NullOr(Schema.String),
  /** Set for an account terminal (phase 9): the account its `auth` command runs as. */
  accountId: Schema.optionalKey(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  pid: PositiveInt,
  /** The shell's basename only, never its path. */
  shell: Schema.String,
  /** Set when a remote account opened it (remote-access Task 11): who, as the host stored them. */
  actor: Schema.optionalKey(Actor),
});
export type TerminalInfo = typeof TerminalInfo.Type;

export const TerminalEvent = Schema.Union([
  /** Exactly one, first on every attach: the scrollback ring (at most `TERMINAL_SCROLLBACK_BYTES`). */
  Schema.Struct({
    type: Schema.Literal("replay"),
    data: Schema.String,
    truncated: Schema.Boolean,
    /**
     * The highest `WriteTerminal.seq` applied to this terminal so far (0 = none), across every
     * attachment and connection. A re-attaching client resends, in order, only its writes above it.
     */
    lastAppliedSeq: NonNegativeInt,
  }),
  Schema.Struct({ type: Schema.Literal("data"), data: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("exit"),
    exitCode: Schema.NullOr(Schema.Int),
    signal: Schema.NullOr(Schema.Int),
  }),
]);
export type TerminalEvent = typeof TerminalEvent.Type;

/** What a hold emits: nothing while the shell runs, then its `exit` once, then the stream ends. */
export const TerminalHoldEvent = Schema.Struct({
  type: Schema.Literal("exit"),
  exitCode: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Schema.Int),
});
export type TerminalHoldEvent = typeof TerminalHoldEvent.Type;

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
  /**
   * The shell starts in the project's workdir (`workdirFor`). `cols`/`rows` are bounded. Without a
   * `projectId` it is the thread's own (another machine knows the thread, not its project's id here).
   */
  Rpc.make("OpenTerminal", {
    payload: {
      projectId: Schema.optionalKey(Schema.String),
      threadId: Schema.optionalKey(Schema.String),
      cols: Cols,
      rows: Rows,
    },
    success: TerminalInfo,
    /** `OwnerOnlySetting` (Task 5b fix round 5): a remote non-owner opens no shell. */
    error: Schema.Union([NotFound, TerminalUnavailable, OwnerOnlySetting, DbError]),
  }),
  /**
   * Emits exactly one `replay` first, then live `data`, then `exit`. An exited terminal stays
   * attachable until its TTL runs out: attaching replays the scrollback, then emits `exit`.
   */
  Rpc.make("AttachTerminal", {
    payload: { terminalId: Schema.String },
    success: TerminalEvent,
    /** `OwnerOnlySetting` (remote final wave I3): a remote non-owner reads no shell. */
    error: Schema.Union([TerminalNotFound, OwnerOnlySetting, DbError]),
    stream: true,
  }),
  /**
   * Keeps a PTY alive without its output: while the stream is open the detached-TTL reaper skips
   * the terminal, and no data, no replay and no backpressure flow through it (output goes to the
   * scrollback ring only). The hold ends with its stream, so a closed or crashed client (its
   * connection's scope) lets go, and the TTL reaps an orphan as before. Emits `exit` once when the
   * shell ends, then ends. Any number of holds may coexist with the one attachment.
   */
  Rpc.make("HoldTerminal", {
    payload: { terminalId: Schema.String },
    success: TerminalHoldEvent,
    error: Schema.Union([TerminalNotFound, OwnerOnlySetting, DbError]),
    stream: true,
  }),
  /**
   * `seq` makes a retried write idempotent. The client keeps one counter per terminal (from 1,
   * one more per write) for the terminal's whole life, across re-attaches and reconnects. The
   * server keeps one monotonic `lastAppliedSeq` per terminal and ignores (succeeds without
   * applying) a write whose `seq` is at or below it. After a socket drop the client re-attaches,
   * reads `lastAppliedSeq` from the `replay` event and resends, in order, only the writes above
   * it. A write that failed (busy, too large) was not applied, so it is retried with the same
   * `seq`.
   */
  Rpc.make("WriteTerminal", {
    payload: {
      terminalId: Schema.String,
      data: Schema.String,
      seq: Schema.optionalKey(PositiveInt),
    },
    /** `OwnerOnlySetting` (Task 5b fix round 5): a remote non-owner types into no shell. */
    error: Schema.Union([TerminalNotFound, TerminalInputTooLarge, TerminalBusy, OwnerOnlySetting]),
  }),
  Rpc.make("ResizeTerminal", {
    payload: { terminalId: Schema.String, cols: Cols, rows: Rows },
    error: Schema.Union([TerminalNotFound, OwnerOnlySetting]),
  }),
  /** Idempotent: an unknown id is a no-op. `OwnerOnlySetting`: a remote non-owner closes no shell. */
  Rpc.make("CloseTerminal", { payload: { terminalId: Schema.String }, error: OwnerOnlySetting }),
  /** Live PTYs only. A remote non-owner gets none (remote final wave I3). */
  Rpc.make("ListTerminals", { payload: {}, success: Schema.Array(TerminalInfo) }),
);

/*
 * Card AFT-548: Claude's terminal tool, an in-process MCP server on an owner chat's turn. Its one
 * tool, `terminal_open`, opens a shell in the chat's folder in the chat's Terminal tab (side panel)
 * for the owner to watch or type into (a password, a 2FA code, an ssh host-key prompt). A command
 * it is given is typed at the prompt, never run: the owner reads it and presses Return. The agent
 * never reads the shell's output nor types into it afterwards.
 */
export const TERMINAL_SERVER_NAME = "aftermath-terminal";
export const TERMINAL_TOOL_NAMES = ["terminal_open"] as const;
/** The longest command `terminal_open` types at the prompt. */
export const TERMINAL_TOOL_COMMAND_MAX = 2000;
/** How a `terminal_open` result names its terminal, for the side panel to show it: `[terminal:<id>]`. */
export const terminalToolMarker = (terminalId: string): string => `[terminal:${terminalId}]`;
/** The terminal a `terminal_open` result names, or null. */
export const terminalIdOfToolResult = (text: string): string | null => /\[terminal:([A-Za-z0-9_-]{1,100})\]/.exec(text)?.[1] ?? null;
/** Text that may be typed at a prompt without running anything: no control characters at all (no Return, no escape). */
export const typeableAtPrompt = (text: string): boolean => !/[\u0000-\u001f\u007f-\u009f]/.test(text);

/** A terminal of another machine, as the machine that shows it names it. */
const AWAY_TERMINAL = /^away\.([A-Za-z0-9-]{1,80})\.(.+)$/;
export const awayTerminalId = (hostId: string, terminalId: string): string => `away.${hostId}.${terminalId}`;
export const awayTerminal = (terminalId: string): { readonly hostId: string; readonly terminalId: string } | null => {
  const m = AWAY_TERMINAL.exec(terminalId);
  return m === null ? null : { hostId: m[1]!, terminalId: m[2]! };
};
