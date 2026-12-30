import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { DbError, NotFound } from "./errors.js";

/*
 * Outside agents: agents that do not run in Aftermath (Claude Code in a terminal, Codex, Cursor)
 * and the `aftermath` command, using the app over MCP on this Mac's loopback. Each one signs in
 * once and the owner approves it, says how far it may go and in which projects.
 */

export const OUTSIDE_SETTINGS_KEY = "outside";
/** Settings › Outside agents' switch. */
export const OutsidePrefs = Schema.Struct({ allowed: Schema.Boolean });
export type OutsidePrefs = typeof OutsidePrefs.Type;
export const OUTSIDE_DEFAULTS: OutsidePrefs = { allowed: false };

export const OUTSIDE_KINDS = ["claude-code", "codex", "cursor", "terminal", "other"] as const;
export const OutsideKind = Schema.Literals(OUTSIDE_KINDS);
export type OutsideKind = typeof OutsideKind.Type;

/** `look`: reads. `ask`: also starts work, whose risky steps wait for the owner. `own`: the same without asking. */
export const OutsidePermission = Schema.Literals(["look", "ask", "own"]);
export type OutsidePermission = typeof OutsidePermission.Type;
export const OUTSIDE_PERMISSION_DEFAULT: OutsidePermission = "ask";

/** An agent not heard from for this long signs in again. */
export const OUTSIDE_SIGN_IN_DAYS = 30;
/** The command's name when it signs in. */
export const OUTSIDE_TERMINAL_NAME = "Terminal";

export const OutsideActivity = Schema.Struct({
  at: Schema.Number,
  kind: Schema.Literals(["thread", "message", "card", "refused"]),
  /** A thread's title, the cards' project, or the step the owner said no to ("run “git push”"). */
  about: Schema.String,
  count: Schema.Number,
  threadId: Schema.NullOr(Schema.String),
});
export type OutsideActivity = typeof OutsideActivity.Type;

export const OutsideAgent = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: OutsideKind,
  permission: OutsidePermission,
  /** Null: every project. */
  projectIds: Schema.NullOr(Schema.Array(Schema.String)),
  connectedAt: Schema.Number,
  lastUsedAt: Schema.Number,
  /** Its sign-in ended (`OUTSIDE_SIGN_IN_DAYS`). */
  signedOut: Schema.Boolean,
  /** Newest first. */
  lately: Schema.Array(OutsideActivity),
});
export type OutsideAgent = typeof OutsideAgent.Type;

/** An agent that waits for the owner to let it in. */
export const OutsideRequest = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: OutsideKind,
  /** What it had before, when it was connected once. */
  permission: OutsidePermission,
  projectIds: Schema.NullOr(Schema.Array(Schema.String)),
});
export type OutsideRequest = typeof OutsideRequest.Type;

/** A message an outside agent sent, and whether it has read the answer. */
export const OutsideTurn = Schema.Struct({
  threadId: Schema.String,
  turnId: Schema.String,
  name: Schema.String,
  kind: OutsideKind,
  answered: Schema.Boolean,
});
export type OutsideTurn = typeof OutsideTurn.Type;

export const OutsideState = Schema.Struct({
  /** Where agents connect; null while it is off or could not start. */
  url: Schema.NullOr(Schema.String),
  /** On, but no port could be opened. */
  failed: Schema.Boolean,
  /** Another program holds the port agents were given: those connected before cannot reach it. */
  moved: Schema.optionalKey(Schema.Boolean),
  /** The `aftermath` command as typed in a terminal here; null when there is none. */
  command: Schema.NullOr(Schema.String),
  agents: Schema.Array(OutsideAgent),
  requests: Schema.Array(OutsideRequest),
  turns: Schema.Array(OutsideTurn),
});
export type OutsideState = typeof OutsideState.Type;
export const OUTSIDE_EMPTY: OutsideState = { url: null, failed: false, command: null, agents: [], requests: [], turns: [] };

/** Which agent a client is, by the name it gives itself when it connects. */
export const outsideKindOf = (name: string): OutsideKind =>
  /^claude[ -]?code/i.test(name) ? "claude-code" : /codex/i.test(name) ? "codex" : /cursor/i.test(name) ? "cursor" : name === OUTSIDE_TERMINAL_NAME ? "terminal" : "other";

const OUTSIDE_NAMES: Partial<Record<OutsideKind, string>> = { "claude-code": "Claude Code", codex: "Codex", cursor: "Cursor", terminal: OUTSIDE_TERMINAL_NAME };
/** A known agent by its own name, another by what it says, on one line. */
export const outsideNameOf = (name: string): string => OUTSIDE_NAMES[outsideKindOf(name)] ?? (name.replace(/[\p{C}\s]+/gu, " ").trim().slice(0, 40) || "An agent");

/** What the owner pastes to connect an agent; `null`: there is no command, only the address. */
export const outsideConnectLine = (kind: OutsideKind, url: string, command: string | null): string | null => {
  switch (kind) {
    case "claude-code":
      return `claude mcp add --scope user --transport http aftermath ${url}`;
    case "codex":
      return `codex mcp add aftermath --url ${url}`;
    case "terminal":
      return command === null ? null : `${command} connect`;
    default:
      return null;
  }
};

export const OutsideAgentRpcs = RpcGroup.make(
  Rpc.make("WatchOutsideAgents", { payload: {}, success: OutsideState, error: DbError, stream: true }),
  /** Lets a waiting agent in, or turns it away. */
  Rpc.make("AnswerOutsideRequest", {
    payload: { id: Schema.String, allow: Schema.Boolean, permission: OutsidePermission, projectIds: Schema.NullOr(Schema.Array(Schema.String)) },
    error: Schema.Union([NotFound, DbError]),
  }),
  Rpc.make("UpdateOutsideAgent", {
    payload: { id: Schema.String, permission: OutsidePermission, projectIds: Schema.NullOr(Schema.Array(Schema.String)) },
    error: Schema.Union([NotFound, DbError]),
  }),
  Rpc.make("DisconnectOutsideAgent", { payload: { id: Schema.String }, error: Schema.Union([NotFound, DbError]) }),
);
