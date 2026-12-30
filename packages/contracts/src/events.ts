import { Schema } from "effect";
import { AgentId, EndedJob, NonNegativeInt, PermissionMode, TURN_FAILURE_REASONS } from "./domain.js";
import { StoredAttachmentRef } from "./media.js";
import { BoundedName, CostUsd, UsageModelRow, UsageSnapshot } from "./usage-totals.js";
import { McpAppEvent, type McpAppResultSignal, type McpAppViewSignal } from "./mcp-apps.js";
import type { CommandsSignal } from "./commands.js";
import { BotCause } from "./bots.js";

/*
 * The stable, append-only thread event schema. Bodies are only ever added,
 * never changed, because persisted events are replayed forever.
 */

/** Lives in domain.ts so media.ts can use it without a cycle; re-exported here unchanged. */
export { NonNegativeInt };

export const UserMessage = Schema.Struct({
  type: Schema.Literal("user-message"),
  text: Schema.String,
  /**
   * Added in phase 3; optional so phase-2 rows still decode. `mime` decodes as a plain
   * string, so a later allow-list change never breaks replay of stored rows.
   */
  attachments: Schema.optionalKey(Schema.Array(StoredAttachmentRef)),
  /** A bot's own start: what set it off, shown as a line in place of a message. */
  cause: Schema.optionalKey(BotCause),
});
export const TurnStarted = Schema.Struct({
  type: Schema.Literal("turn-started"),
  agent: AgentId,
  model: Schema.String,
  permissionMode: PermissionMode,
  /**
   * UI v3: the account the turn ran with (the thread's when it started), for the chat's "account
   * changed" line. Absent on turns written before it existed and on imported ones.
   */
  accountId: Schema.optionalKey(Schema.String),
  /** AFT-642: the effort the turn ran with; absent: the model's default (and on older turns). */
  effort: Schema.optionalKey(Schema.String),
});
export const SessionEvent = Schema.Struct({
  type: Schema.Literal("session"),
  sessionId: Schema.String,
});
/**
 * Set on a subagent's own text, reasoning and tool events: the `toolCallId` of the tool call that
 * started that subagent (Claude's `Agent` / `Task`), so the chat groups its steps under that call.
 * Absent on the main agent's events and on every event written before it existed.
 */
const ParentToolCallId = Schema.optionalKey(Schema.String);

export const TextDelta = Schema.Struct({
  type: Schema.Literal("text-delta"),
  partId: Schema.String,
  text: Schema.String,
  parentToolCallId: ParentToolCallId,
});
export const ReasoningDelta = Schema.Struct({
  type: Schema.Literal("reasoning-delta"),
  partId: Schema.String,
  text: Schema.String,
  parentToolCallId: ParentToolCallId,
});
export const ToolCall = Schema.Struct({
  type: Schema.Literal("tool-call"),
  toolCallId: Schema.String,
  name: Schema.String,
  input: Schema.Json,
  parentToolCallId: ParentToolCallId,
});
export const ToolResult = Schema.Struct({
  type: Schema.Literal("tool-result"),
  toolCallId: Schema.String,
  output: Schema.String,
  isError: Schema.Boolean,
  parentToolCallId: ParentToolCallId,
});
/** `device-install` (Task 5b fix round 2): a sandboxed chat installing a build on its device; never "always". */
export const ApprovalReason = Schema.Literals(["ask-mode", "outside-cwd", "device-install"]);
export type ApprovalReason = typeof ApprovalReason.Type;
export const ApprovalRequest = Schema.Struct({
  type: Schema.Literal("approval-request"),
  requestId: Schema.String,
  toolCallId: Schema.String,
  toolName: Schema.String,
  input: Schema.Json,
  reason: ApprovalReason,
  path: Schema.NullOr(Schema.String),
  /**
   * `true`: "always allow this tool" (ask-mode). `"folder"` (auto-mode approvals): an outside-cwd
   * ask that offers "Always allow this folder" (`folder`). `false`: nothing can be remembered.
   */
  allowAlways: Schema.Union([Schema.Boolean, Schema.Literal("folder")]),
  /** The folder "Always allow this folder" would remember; present only with `allowAlways: "folder"`. */
  folder: Schema.optionalKey(Schema.String),
  /**
   * "Always allow all worktrees of this repo" (`approve-worktrees`): `<repo>/.claude/worktrees`, beside
   * `folder` when the path lies in a Claude Code worktree. Absent otherwise.
   */
  worktreesFolder: Schema.optionalKey(Schema.String),
  /**
   * MCP Apps (spec 2026-12-07 §3.4): a view's own tool call, asked outside any running turn; it stays
   * answerable after its turn ended. Absent on every agent's ask.
   */
  app: Schema.optionalKey(Schema.Literal(true)),
});
export const ApprovalResolution = Schema.Literals(["approve", "approve-always", "approve-folder", "deny", "cancelled"]);
export type ApprovalResolution = typeof ApprovalResolution.Type;
/**
 * The owner's answers to Claude's `AskUserQuestion`: question text → the chosen option's label
 * (several, comma-separated, for a multi-select), or what the owner typed under "Other".
 */
export const QuestionAnswers = Schema.Record(Schema.String, Schema.String);
export type QuestionAnswers = typeof QuestionAnswers.Type;
/** The tool Claude asks the owner questions with: the gate always asks, and the answer carries `answers`. */
export const QUESTION_TOOL = "AskUserQuestion";
/** The tool Claude hands its plan over with (plan mode): the gate always asks; the answer picks the mode to go on in. */
export const PLAN_TOOL = "ExitPlanMode";

/**
 * The decisions the owner can send; `cancelled` is server-only.
 * `approve-always` on a request whose `allowAlways` is false (e.g. an
 * outside-cwd write) is treated as a single `approve`: nothing is remembered. `approve-folder`
 * (auto-mode approvals) remembers the request's `folder` when its `allowAlways` is `"folder"`.
 * `approve-worktrees` remembers its `worktreesFolder` (all Claude Code worktrees of the repo), else
 * is a single `approve`; it is recorded as `approve-folder`.
 */
export const ApprovalDecision = Schema.Literals(["approve", "approve-always", "approve-folder", "approve-worktrees", "deny"]);
export type ApprovalDecision = typeof ApprovalDecision.Type;

/** An answer to a pending request, as the owner gives it. */
export const ApprovalAnswer = Schema.Struct({
  requestId: Schema.String,
  decision: ApprovalDecision,
  /** A question's answers (`approve` on an `AskUserQuestion` request); ignored on any other request. */
  answers: Schema.optionalKey(QuestionAnswers),
  /** A plan's approval (`ExitPlanMode`): the mode to go on in (`auto` or `ask`). */
  mode: Schema.optionalKey(PermissionMode),
  /** A plan sent back (`deny` on `ExitPlanMode`): what to change, handed to Claude. */
  feedback: Schema.optionalKey(Schema.String),
});
export type ApprovalAnswer = typeof ApprovalAnswer.Type;

export const ApprovalResolved = Schema.Struct({
  type: Schema.Literal("approval-resolved"),
  requestId: Schema.String,
  decision: ApprovalResolution,
  /** A question's answers (`QUESTION_TOOL`); absent on every other resolution and on a skipped question. */
  answers: Schema.optionalKey(QuestionAnswers),
  /** An approved plan (`PLAN_TOOL`): the mode the thread went on in. */
  mode: Schema.optionalKey(PermissionMode),
  /** A plan sent back (`PLAN_TOOL`, `deny`): what the owner asked to change. */
  feedback: Schema.optionalKey(Schema.String),
});

/**
 * Answers as the tool result reads them (the scripted agent's, and the chat's summary line):
 * `"question"="answer"`, one per question, in order.
 */
export const questionAnswersText = (answers: QuestionAnswers): string =>
  `User has answered your questions: ${Object.entries(answers)
    .map(([q, a]) => `"${q}"="${a}"`)
    .join(", ")}. You can now continue with the user's answers in mind.`;
export const Usage = Schema.Struct({
  type: Schema.Literal("usage"),
  inputTokens: Schema.Int,
  outputTokens: Schema.Int,
  /** With detail (`cacheReadTokens` present): this turn's own cost; null = unknown. Without detail: always unknown. */
  costUsd: Schema.NullOr(CostUsd),
  /** Present on events written since usage detail landed; its presence means "has detail". */
  cacheReadTokens: Schema.optionalKey(NonNegativeInt),
  cacheCreationTokens: Schema.optionalKey(NonNegativeInt),
  /** The primary model of the turn. */
  model: Schema.optionalKey(BoundedName),
  models: Schema.optionalKey(Schema.Array(UsageModelRow)),
  durationMs: Schema.optionalKey(NonNegativeInt),
  /** As the agent reported it; the next turn's baseline. */
  cumulative: Schema.optionalKey(UsageSnapshot),
  /** How full the agent's context was at the turn's end, and the model's window; both or neither. */
  contextTokens: Schema.optionalKey(NonNegativeInt),
  contextWindow: Schema.optionalKey(NonNegativeInt),
});
export const TurnCompleted = Schema.Struct({
  type: Schema.Literal("turn-completed"),
});
export const TurnFailed = Schema.Struct({
  type: Schema.Literal("turn-failed"),
  message: Schema.String,
  /** Added in phase 9; optional so older rows still decode. */
  reason: Schema.optionalKey(Schema.Literals(TURN_FAILURE_REASONS)),
  /** The account the failed turn ran on (phase 9), set with an account `reason`. */
  accountId: Schema.optionalKey(Schema.String),
  /**
   * A turn that failed on a rate limit: when the limit resets (ISO), as the agent's rate-limit
   * signal or its error text said. Absent for any other failure, or when no reset time is known.
   */
  resetsAt: Schema.optionalKey(Schema.String),
});
/** The notice that opens an unprompted turn (no user message stands above its reply). */
export const UNPROMPTED_TURN_NOTICE = "Background work finished.";
/** A server note shown inside the turn, e.g. that a stale agent session was replaced. */
export const Notice = Schema.Struct({
  type: Schema.Literal("notice"),
  text: Schema.String,
  /** The notice says a background job ended: the job, so the chat can draw it (`text` says it in words). */
  job: Schema.optionalKey(EndedJob),
});
/**
 * AFT-651: the chat switched agent (and model) before this turn. Written at the start of the first
 * turn on the new agent, under its id: the transcript shows it as a divider. `recentTurns` were
 * handed over verbatim and `summarizedTurns` as `summary`; both 0 when the chat had no turns yet.
 */
export const AgentSwitched = Schema.Struct({
  type: Schema.Literal("agent-switched"),
  fromAgent: AgentId,
  fromModel: Schema.String,
  toAgent: AgentId,
  toModel: Schema.String,
  recentTurns: NonNegativeInt,
  summarizedTurns: NonNegativeInt,
  summary: Schema.String,
});
/** AFT-651: the first line of a context handoff, ahead of the user's message. */
export const HANDOFF_HEADING = "Context handoff";
/** AFT-651: the line after the handoff; the user's own message follows it. */
export const HANDOFF_USER_MARKER = "User message:";
/** AFT-651: the user's own message in a prompt that may start with a context handoff. */
export const withoutHandoff = (text: string): string => {
  if (!text.startsWith(HANDOFF_HEADING)) return text;
  const at = text.lastIndexOf(`\n\n${HANDOFF_USER_MARKER}\n`);
  return at < 0 ? text : text.slice(at + HANDOFF_USER_MARKER.length + 3);
};
/**
 * Why a turn was cut. `watchdog-idle` / `watchdog-total` (C1 §4): the board's watchdog stopped a
 * hung card turn (no activity for the idle limit, or past its kind's total limit); the engine
 * ends its run as a failure (class transient), never as the owner's stop.
 */
export const InterruptReason = Schema.Literals(["user", "app-restart", "watchdog-idle", "watchdog-total"]);
export type InterruptReason = typeof InterruptReason.Type;
export const TurnInterrupted = Schema.Struct({
  type: Schema.Literal("turn-interrupted"),
  reason: InterruptReason,
});

/** The longest suggestion kept (characters): one line in the composer. */
export const SUGGESTION_MAX_CHARS = 120;
/**
 * A suggested next message (AFT-530), written after its turn ended, under that turn's id: the
 * composer shows it as ghost text until the owner types, sends or dismisses it. Never sent by
 * itself; never shown as a part of the turn.
 */
export const Suggestion = Schema.Struct({
  type: Schema.Literal("suggestion"),
  text: Schema.String,
});

/**
 * The agent's suggestion as the composer may show it: one line, trimmed, at most
 * `SUGGESTION_MAX_CHARS` (cut at a word), quotes around the whole of it dropped; null when
 * nothing usable is left.
 */
export const cleanSuggestion = (raw: string): string | null => {
  let text = raw.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "") ?? "";
  if (/^(["'“‘`]).*(["'”’`])$/u.test(text) && text.length >= 2) text = text.slice(1, -1).trim();
  if (text.length > SUGGESTION_MAX_CHARS) {
    const cut = text.slice(0, SUGGESTION_MAX_CHARS);
    const space = cut.lastIndexOf(" ");
    text = (space > SUGGESTION_MAX_CHARS / 2 ? cut.slice(0, space) : cut).trimEnd();
  }
  return text === "" ? null : text;
};

/** Files listed in one `turn-changes` event; the rest is a count. */
export const TURN_CHANGES_MAX_FILES = 200;
/**
 * The files that differ in the thread's folder between the turn's start and its end, written just
 * before the turn's terminal event. `undo`: the server kept what it needs to put them back.
 */
export const TurnChanges = Schema.Struct({
  type: Schema.Literal("turn-changes"),
  files: Schema.Array(
    Schema.Struct({
      /** Relative to the thread's folder. */
      path: Schema.String,
      status: Schema.Literals(["added", "modified", "deleted"]),
      /** Lines; null for a file that is not text. */
      additions: Schema.NullOr(NonNegativeInt),
      deletions: Schema.NullOr(NonNegativeInt),
      /** The repository it is in, on a thread that may change several (`Thread.repos`); `path` is relative to it. */
      repo: Schema.optionalKey(Schema.String),
    }),
  ),
  /** Files past `TURN_CHANGES_MAX_FILES`. */
  more: Schema.optionalKey(NonNegativeInt),
  undo: Schema.Boolean,
});
export type TurnChanges = typeof TurnChanges.Type;
/** The owner undid this turn's file changes (under the id of the turn whose changes went). */
export const TurnUndone = Schema.Struct({
  type: Schema.Literal("turn-undone"),
  files: NonNegativeInt,
  /** The repositories it was undone in; absent: all of them. */
  repos: Schema.optionalKey(Schema.Array(Schema.String)),
});
/**
 * The owner edited an earlier message (or tried it again): written in the new turn, it takes back
 * every turn from `fromTurnId` up to this one. Those turns' events stay stored, but no client
 * shows them and the agent no longer has them.
 */
export const TurnsRewound = Schema.Struct({
  type: Schema.Literal("turns-rewound"),
  fromTurnId: Schema.String,
});

/**
 * The owner made room in the thread (`SumUpThread`), written under its last turn: the agent goes on
 * in a new session that gets the turns so far summed up. The owner still reads every message.
 */
export const ThreadSummedUp = Schema.Struct({
  type: Schema.Literal("thread-summed-up"),
});

/** The longest question and answer kept in a `peer-asked` note (characters), and why the answer is partial. */
export const PEER_ASKED_QUESTION_MAX = 2_000;
export const PEER_ASKED_ANSWER_MAX = 8_000;
export const PEER_ASKED_REASON_MAX = 200;
/**
 * Another chat asked about this one (`peer_ask`) and was answered: a note for the owner, under the
 * turn that was last then. The agent never gets it, and a guest is never sent it: it names, and
 * quotes, a chat they may not see. Question and answer are untrusted text.
 */
export const PeerAsked = Schema.Struct({
  type: Schema.Literal("peer-asked"),
  /** The chat that asked, its title and agent then: it may be gone since. */
  threadId: Schema.String,
  title: Schema.String,
  agent: AgentId,
  question: Schema.String,
  answer: Schema.String,
  /** The agent that answered. */
  answeredBy: AgentId,
  /** Why the answer is partial; absent on a whole one. */
  incomplete: Schema.optionalKey(Schema.String),
});
export type PeerAsked = typeof PeerAsked.Type;

/** What a remote account that does not own this Mac is never sent of a thread it may read. */
export const isOwnerOnlyEvent = (body: { readonly type: string }): boolean => body.type === "peer-asked";

export const EventBody = Schema.Union([
  UserMessage,
  TurnStarted,
  SessionEvent,
  TextDelta,
  ReasoningDelta,
  ToolCall,
  ToolResult,
  ApprovalRequest,
  ApprovalResolved,
  Usage,
  TurnCompleted,
  TurnFailed,
  TurnInterrupted,
  Notice,
  // AFT-651: the chat switched agent before this turn (the transcript's divider).
  AgentSwitched,
  // MCP Apps (spec 2026-12-07): a tool call's view; its HTML, input and result live in `mcp_app_views`.
  McpAppEvent,
  // AFT-530: the agent's suggested next message, after the turn ended.
  Suggestion,
  // The turn's changed files, their undo, and a message edited later on.
  TurnChanges,
  TurnUndone,
  TurnsRewound,
  ThreadSummedUp,
  PeerAsked,
]);
export type EventBody = typeof EventBody.Type;
export type EventType = EventBody["type"];

/** The turns a later edit took back (`turns-rewound`), from the thread's events, oldest first. */
export const rewoundTurnIds = (events: Iterable<{ readonly turnId: string; readonly body: EventBody }>): ReadonlySet<string> => {
  const order: string[] = [];
  const seen = new Set<string>();
  const gone = new Set<string>();
  for (const e of events) {
    if (!seen.has(e.turnId)) {
      seen.add(e.turnId);
      order.push(e.turnId);
    }
    if (e.body.type !== "turns-rewound") continue;
    const from = order.indexOf(e.body.fromTurnId);
    const to = order.indexOf(e.turnId);
    if (from !== -1) for (const id of order.slice(from, to)) gone.add(id);
  }
  return gone;
};

/**
 * Who did a remote action (remote-access spec, "Attribution"): a paired account, named as the host
 * stored it at approval (`remote_accounts.name`), never as the request said. Absent on everything
 * this Mac's own window and the agents do.
 */
export const Actor = Schema.Struct({
  accountId: Schema.String,
  name: Schema.String,
  remote: Schema.Literal(true),
});
export type Actor = typeof Actor.Type;

/** The chat's line under a remote action (spec, exact): `by {name} (remote)`. */
export const actorLine = (actor: Actor): string => `by ${actor.name} (remote)`;

/** A card activity line for a remote action (spec, exact): `{line} by {name} (remote)`. */
export const actorActivityLine = (line: string, actor: Actor): string => `${line} ${actorLine(actor)}`;

export const ThreadEvent = Schema.Struct({
  threadId: Schema.String,
  /** 1-based, per thread, gapless. */
  seq: NonNegativeInt,
  turnId: Schema.String,
  at: Schema.String,
  body: EventBody,
  /** Set on a remote caller's message, approval answer or stop (the `messages.actor` column). */
  actor: Schema.optionalKey(Actor),
});
export type ThreadEvent = typeof ThreadEvent.Type;

/**
 * A rate-limit observation from the agent. NOT an `EventBody`: the engine stores it in
 * `rate_limits` and drops it from the thread; it is never persisted to `messages`.
 */
export interface RateLimitSignal {
  readonly type: "rate-limit";
  /** At most `NAME_MAX` characters. */
  readonly window: string;
  readonly status: "allowed" | "warning" | "rejected" | "unknown";
  /** ASSUMPTION (live spec verifies): percent 0 to 100; normalise with `clampPct`. */
  readonly usedPct: number | null;
  /** ASSUMPTION (live spec verifies): ISO 8601 UTC. */
  readonly resetsAt: string | null;
}

/**
 * A subagent's lifecycle as the agent reports it (Claude's `task_started` / `task_updated` /
 * `task_notification` for a top-level subagent). NOT an `EventBody`: the engine hands it to the
 * sidebar's subagent runs and drops it from the thread. `background`: the subagent runs on its
 * own (launched in the background, moved there, or resumed), so its launch tool-result does not
 * end it; only a later signal with an ended `state` does.
 */
export interface SubagentSignal {
  readonly type: "subagent";
  /** The tool call that started it (its sidebar line's id); the task id when the agent gave none. */
  readonly toolCallId: string;
  /** The agent's own id for the task: the same across a resume. */
  readonly taskId: string;
  /** What it was asked, as the agent describes it; empty when the signal does not say. */
  readonly description: string;
  readonly state: "running" | "done" | "failed";
  readonly background: boolean;
}

/**
 * C1 §4: the agent is alive but has nothing for the thread (the CLI's `api_retry` backoff frames).
 * NOT an `EventBody`: the server only counts it as the turn's activity (the board's watchdog) and
 * drops it.
 */
export interface HeartbeatSignal {
  readonly type: "heartbeat";
}

/**
 * Hosts the agent's sandbox refused because they are not on the project's allowed hosts. NOT an
 * `EventBody`: the server writes them on the thread's card and drops it from the thread.
 */
export interface NetworkBlockedSignal {
  readonly type: "network-blocked";
  readonly hosts: ReadonlyArray<string>;
}

/**
 * MCP servers (Settings, per project): the MCP servers the agent's CLI started for the turn and
 * their status (Claude's `system/init` frame). NOT an `EventBody`: the server keeps the latest per
 * project in memory for Settings and drops it from the thread.
 */
export interface McpStatusSignal {
  readonly type: "mcp-status";
  readonly servers: ReadonlyArray<{ readonly name: string; readonly status: string }>;
}

/**
 * The bodies an adapter may emit. Only the server emits `user-message`,
 * `turn-started`, `approval-*` and `turn-interrupted`. An adapter's `notice` is a note the owner
 * must see in the chat (Codex: its own MCP servers run without the gate asking).
 */
export type AgentEvent = RateLimitSignal | SubagentSignal | HeartbeatSignal | NetworkBlockedSignal | McpStatusSignal | CommandsSignal | McpAppViewSignal | McpAppResultSignal | Extract<
  EventBody,
  {
    readonly type:
      | "session"
      | "text-delta"
      | "reasoning-delta"
      | "tool-call"
      | "tool-result"
      | "usage"
      | "turn-completed"
      | "turn-failed"
      | "notice";
  }
>;

export const TERMINAL_EVENTS = ["turn-completed", "turn-failed", "turn-interrupted"] as const;
export type TerminalEventType = (typeof TERMINAL_EVENTS)[number];
