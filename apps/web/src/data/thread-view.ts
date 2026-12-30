import { UNPROMPTED_TURN_NOTICE } from "@aftermath/contracts";
import type { Actor, AgentId, ApprovalRequest, BotCause, EndedJob, InterruptReason, PeerAsked, StoredAttachmentRef, ThreadEvent, TurnChanges, TurnFailureReason } from "@aftermath/contracts";

export type TurnState = "running" | "completed" | "failed" | "interrupted";
export type Decision = "approve" | "approve-always" | "approve-folder" | "deny" | "cancelled";

/**
 * `parent`: the tool call that started the subagent this part belongs to (its `Agent` / `Task`
 * call); absent on the main agent's parts. The turn groups a subagent's parts under that call.
 * `at`: when the part began (its first event's time, epoch ms on the host's clock).
 */
export type PartView =
  | { kind: "text"; partId: string; text: string; parent?: string; at?: number }
  | { kind: "notice"; seq: number; text: string; job?: EndedJob }
  | { kind: "reasoning"; partId: string; text: string; parent?: string; at?: number }
  | {
      kind: "tool";
      toolCallId: string;
      name: string;
      input: unknown;
      output: string | null;
      isError: boolean;
      parent?: string;
      /** When the call was made and when its result came (epoch ms, the host's clock). */
      at?: number;
      endedAt?: number;
      /** MCP Apps: the call has a view (its server and `ui://` resource). */
      app?: { readonly server: string; readonly resourceUri: string };
    }
  | {
      kind: "approval";
      requestId: string;
      toolName: string;
      input: unknown;
      reason: "ask-mode" | "outside-cwd" | "device-install";
      path: string | null;
      allowAlways: boolean | "folder";
      /** The folder "Always allow this folder" would remember; null when none is offered. */
      folder: string | null;
      /** "Always allow all worktrees of this repo" (`<repo>/.claude/worktrees`); null when none is offered. */
      worktreesFolder: string | null;
      decision: Decision | null;
      /** The remote account that answered (remote-access Task 11); null for this Mac. */
      decidedBy: Actor | null;
      /** A question's answers (`AskUserQuestion`), once answered; null otherwise. */
      answers: Readonly<Record<string, string>> | null;
      /** An approved plan (`ExitPlanMode`): the mode the thread went on in; null otherwise. */
      planMode: "auto" | "ask" | "plan" | null;
      /** A plan sent back: what the owner asked to change; null otherwise. */
      feedback: string | null;
      /** MCP Apps: a view's own call, answerable after its turn ended. */
      app?: true;
    };

/** A request nobody answered yet. */
export const approvalPart = (body: typeof ApprovalRequest.Type): Extract<PartView, { kind: "approval" }> => ({
  kind: "approval",
  requestId: body.requestId,
  toolName: body.toolName,
  input: body.input,
  reason: body.reason,
  path: body.path,
  allowAlways: body.allowAlways,
  folder: body.folder ?? null,
  worktreesFolder: body.worktreesFolder ?? null,
  decision: null,
  decidedBy: null,
  answers: null,
  planMode: null,
  feedback: null,
  ...(body.app === true ? { app: true as const } : {}),
});

export interface TurnView {
  turnId: string;
  userText: string;
  /** The remote account that sent the message (remote-access Task 11); null for this Mac. */
  userActor: Actor | null;
  /** Attachments of the user message; `mime` is the stored (sniffed) type as a plain string. */
  userAttachments: StoredAttachmentRef[];
  /** What started a bot's turn, in place of a message; absent when somebody wrote. */
  cause?: BotCause;
  state: TurnState;
  error: string | null;
  /** Phase 9: why the turn failed, when the server said (account and sandbox failures). */
  failureReason: TurnFailureReason | null;
  /** The account an account failure ran on. */
  failureAccountId: string | null;
  /** A rate-limited failure: when the limit resets (ISO), when the server knew. */
  failureResetsAt: string | null;
  interruptedBy: InterruptReason | null;
  /** The remote account that stopped the turn; null for this Mac (or a restart). */
  interruptActor: Actor | null;
  parts: PartView[];
  usage: TurnUsageView | null;
  /** AFT-530: the agent's suggested next message, written after the turn ended; null when none. */
  suggestion: string | null;
  /** UI v3: the agent and model the turn ran with (`turn-started`); null before it arrives. */
  agent: AgentId | null;
  model: string | null;
  /** UI v3: the account the turn ran with; null when the event did not say (older turns). */
  accountId: string | null;
  /** The files the turn changed; absent when it changed none (or the thread's folder is no git checkout). */
  changes?: Pick<TurnChanges, "files" | "more" | "undo">;
  /** The owner undid the turn's changes: how many files went back. */
  undone?: number;
  /** The owner made room after this turn: older messages were summed up for the agent. */
  summedUp?: true;
  /** Other chats' questions about this one, answered while this turn was its last (apart from `parts`: never the agent's). */
  asked?: readonly PeerAskedView[];
  /** AFT-651: the chat switched agent before this turn (its divider); absent when it did not. */
  switched?: AgentSwitchedView;
  /** When the turn began and ended (epoch ms, the host's clock); absent until known. */
  startedAt?: number;
  endedAt?: number;
}

/** A `peer-asked` note; `seq` names it. */
export type PeerAskedView = Omit<PeerAsked, "type"> & { readonly seq: number };

/** AFT-651: the `agent-switched` event, as the transcript's divider shows it. */
export interface AgentSwitchedView {
  readonly fromAgent: AgentId;
  readonly fromModel: string;
  readonly toAgent: AgentId;
  readonly toModel: string;
  readonly recentTurns: number;
  readonly summarizedTurns: number;
  readonly summary: string;
}

/** A turn's usage, retries added together. Cache fields are null unless every event had detail. */
export interface TurnUsageView {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  /** Sum of the known costs; null when none is known. */
  costUsd: number | null;
  /** Some event's cost is unknown, so `costUsd` is a lower bound. */
  costPartial: boolean;
  durationMs: number | null;
  models: string[];
}

export interface ThreadView {
  lastSeq: number;
  turns: TurnView[];
  sessionId: string | null;
  /** How full the agent's context was after its last request; absent when unknown (or just summed up). */
  room?: { readonly used: number; readonly window: number };
  /** Turns the owner took back by editing a message: not in `turns`, and later events of theirs stay out. */
  rewound?: ReadonlySet<string>;
}

const endsOnJob = (turn: TurnView | undefined): boolean => {
  const last = turn?.parts.at(-1);
  return last?.kind === "notice" && last.job !== undefined;
};

export const emptyThreadView: ThreadView = { lastSeq: 0, turns: [], sessionId: null };

const newTurn = (turnId: string): TurnView => ({
  turnId,
  userText: "",
  userActor: null,
  userAttachments: [],
  state: "running",
  error: null,
  failureReason: null,
  failureAccountId: null,
  failureResetsAt: null,
  interruptedBy: null,
  interruptActor: null,
  parts: [],
  usage: null,
  suggestion: null,
  agent: null,
  model: null,
  accountId: null,
});

const addNullable = (a: number | null, b: number | null): number | null =>
  a === null ? b : b === null ? a : a + b;

/** An event's time in epoch ms; undefined when it has none this window can read. */
const timeOf = (e: ThreadEvent): number | undefined => {
  const at = Date.parse(e.at);
  return Number.isNaN(at) ? undefined : at;
};
const setStart = (turn: TurnView, e: ThreadEvent): void => {
  const at = timeOf(e);
  if (at !== undefined && turn.startedAt === undefined) turn.startedAt = at;
};
const setEnd = (turn: TurnView, e: ThreadEvent): void => {
  const at = timeOf(e);
  if (at !== undefined) turn.endedAt = at;
};

type UsageBody = Extract<ThreadEvent["body"], { type: "usage" }>;

/** One usage event as a view; an event without detail has no cache split and an unknown cost. */
const usageOf = (body: UsageBody): TurnUsageView => {
  const detailed = body.cacheReadTokens !== undefined;
  const names = body.models?.map((m) => m.model) ?? (body.model === undefined ? [] : [body.model]);
  return {
    inputTokens: body.inputTokens,
    outputTokens: body.outputTokens,
    cacheReadTokens: detailed ? body.cacheReadTokens! : null,
    cacheCreationTokens: detailed ? (body.cacheCreationTokens ?? 0) : null,
    costUsd: detailed ? body.costUsd : null,
    costPartial: !detailed || body.costUsd === null,
    durationMs: body.durationMs ?? null,
    models: [...new Set(names)],
  };
};

/** The turn's usage with one more event added (a retry adds to the first, never replaces it). */
const addUsage = (prev: TurnUsageView | null, body: UsageBody): TurnUsageView => {
  const next = usageOf(body);
  if (prev === null) return next;
  const bothDetailed = prev.cacheReadTokens !== null && next.cacheReadTokens !== null;
  return {
    inputTokens: prev.inputTokens + next.inputTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
    cacheReadTokens: bothDetailed ? prev.cacheReadTokens! + next.cacheReadTokens! : null,
    cacheCreationTokens: bothDetailed
      ? (prev.cacheCreationTokens ?? 0) + (next.cacheCreationTokens ?? 0)
      : null,
    costUsd: addNullable(prev.costUsd, next.costUsd),
    costPartial: prev.costPartial || next.costPartial,
    durationMs: addNullable(prev.durationMs, next.durationMs),
    models: [...new Set([...prev.models, ...next.models])],
  };
};

/**
 * Folds a batch of events into `view`. Pure and idempotent: an event with `seq <= lastSeq`
 * (counting the events of this batch already applied) is a replay and is skipped, and `view`
 * itself is returned when nothing applied.
 *
 * Within one call `turns` is copied at most once, and each touched turn, its `parts` and each
 * touched part at most once; the copies are then changed in place. Untouched turns and parts
 * keep their identity, so memoised rows skip them. Turns and parts are found from the end,
 * where a stream writes, so a batch costs O(batch) in the common case.
 */
export const foldEvents = (view: ThreadView, events: ReadonlyArray<ThreadEvent>): ThreadView => {
  let lastSeq = view.lastSeq;
  let sessionId = view.sessionId;
  let turns = view.turns;
  let rewound = view.rewound;
  let room = view.room;
  let turnsCopied = false;
  // Objects created by this call: safe to change in place, never shared with `view`.
  const ownTurns = new Set<TurnView>();
  const ownParts = new Set<PartView[]>();
  const ownPart = new Set<PartView>();

  const ownTurnList = (): TurnView[] => {
    if (!turnsCopied) {
      turns = turns.slice();
      turnsCopied = true;
    }
    return turns;
  };
  /** The event's turn, as this call's own copy (created when the turn is new). */
  const turnOf = (turnId: string): TurnView => {
    const list = ownTurnList();
    const i = list.findLastIndex((t) => t.turnId === turnId);
    if (i === -1) {
      const created = newTurn(turnId);
      list.push(created);
      ownTurns.add(created);
      return created;
    }
    let turn = list[i]!;
    if (!ownTurns.has(turn)) {
      turn = { ...turn };
      list[i] = turn;
      ownTurns.add(turn);
    }
    return turn;
  };
  /** The turn's parts, as this call's own copy. */
  const partsOf = (turn: TurnView): PartView[] => {
    if (!ownParts.has(turn.parts)) {
      turn.parts = turn.parts.slice();
      ownParts.add(turn.parts);
    }
    return turn.parts;
  };
  const pushPart = (turn: TurnView, part: PartView): void => {
    partsOf(turn).push(part);
    ownPart.add(part);
  };
  const appendText = (
    turn: TurnView,
    kind: "text" | "reasoning",
    partId: string,
    text: string,
    parent: string | undefined,
    at: number | undefined,
  ) => {
    const parts = partsOf(turn);
    const i = parts.findLastIndex((p) => p.kind === kind && p.partId === partId);
    if (i === -1) {
      pushPart(turn, { kind, partId, text, ...(parent === undefined ? {} : { parent }), ...(at === undefined ? {} : { at }) });
      return;
    }
    const found = parts[i]!;
    if (found.kind !== "text" && found.kind !== "reasoning") return;
    const part = ownPart.has(found) ? found : { ...found };
    if (part !== found) {
      parts[i] = part;
      ownPart.add(part);
    }
    part.text += text;
  };
  /** Changes every part `match` selects (as this call's own copy of it). */
  const changeParts = <P extends PartView>(
    turn: TurnView,
    match: (p: PartView) => p is P,
    change: (p: P) => void,
  ): void => {
    const parts = partsOf(turn);
    for (let i = 0; i < parts.length; i += 1) {
      const found = parts[i]!;
      if (!match(found)) continue;
      let part: P = found;
      if (!ownPart.has(found)) {
        part = { ...found };
        parts[i] = part;
        ownPart.add(part);
      }
      change(part);
    }
  };

  for (const e of events) {
    if (e.seq <= lastSeq) continue;
    lastSeq = e.seq;
    const body = e.body;
    if (body.type === "session") {
      sessionId = body.sessionId;
      continue;
    }
    if (rewound?.has(e.turnId) === true) continue;
    if (body.type === "turns-rewound") {
      const list = ownTurnList();
      const from = list.findIndex((t) => t.turnId === body.fromTurnId);
      const own = list.findLastIndex((t) => t.turnId === e.turnId);
      if (from === -1) continue;
      const gone = list.splice(from, (own === -1 ? list.length : own) - from);
      rewound = new Set([...(rewound ?? []), ...gone.map((t) => t.turnId)]);
      continue;
    }
    const turn = turnOf(e.turnId);
    switch (body.type) {
      case "user-message":
        setStart(turn, e);
        turn.userText = body.text;
        turn.userActor = e.actor ?? null;
        turn.userAttachments = [...(body.attachments ?? [])];
        if (body.cause !== undefined) turn.cause = body.cause;
        break;
      case "turn-started":
        setStart(turn, e);
        turn.agent = body.agent;
        turn.model = body.model;
        turn.accountId = body.accountId ?? null;
        break;
      case "text-delta":
        appendText(turn, "text", body.partId, body.text, body.parentToolCallId, timeOf(e));
        break;
      case "reasoning-delta":
        appendText(turn, "reasoning", body.partId, body.text, body.parentToolCallId, timeOf(e));
        break;
      case "tool-call":
        pushPart(turn, {
          kind: "tool",
          toolCallId: body.toolCallId,
          name: body.name,
          input: body.input,
          output: null,
          isError: false,
          ...(body.parentToolCallId === undefined ? {} : { parent: body.parentToolCallId }),
          ...(timeOf(e) === undefined ? {} : { at: timeOf(e)! }),
        });
        break;
      case "tool-result":
        changeParts(
          turn,
          (p): p is Extract<PartView, { kind: "tool" }> =>
            p.kind === "tool" && p.toolCallId === body.toolCallId,
          (p) => {
            p.output = body.output;
            p.isError = body.isError;
            const at = timeOf(e);
            if (at !== undefined) p.endedAt = at;
          },
        );
        break;
      case "approval-request":
        pushPart(turn, approvalPart(body));
        break;
      case "approval-resolved":
        changeParts(
          turn,
          (p): p is Extract<PartView, { kind: "approval" }> =>
            p.kind === "approval" && p.requestId === body.requestId,
          (p) => {
            p.decision = body.decision;
            p.decidedBy = e.actor ?? null;
            p.answers = body.answers ?? null;
            p.planMode = body.mode ?? null;
            p.feedback = body.feedback ?? null;
          },
        );
        break;
      case "usage":
        turn.usage = addUsage(turn.usage, body);
        if (body.contextTokens !== undefined && body.contextWindow !== undefined && body.contextWindow > 0) {
          room = { used: body.contextTokens, window: body.contextWindow };
        }
        break;
      case "turn-completed":
        turn.state = "completed";
        setEnd(turn, e);
        break;
      case "turn-failed":
        turn.state = "failed";
        setEnd(turn, e);
        turn.error = body.message;
        turn.failureReason = body.reason ?? null;
        turn.failureAccountId = body.accountId ?? null;
        turn.failureResetsAt = body.resetsAt ?? null;
        break;
      case "turn-interrupted":
        turn.state = "interrupted";
        setEnd(turn, e);
        turn.interruptedBy = body.reason;
        turn.interruptActor = e.actor ?? null;
        break;
      case "suggestion":
        turn.suggestion = body.text;
        break;
      case "turn-changes": {
        const { type: _type, ...changes } = body;
        turn.changes = changes;
        break;
      }
      case "turn-undone":
        turn.undone = body.files;
        break;
      case "agent-switched": {
        const { type: _type, ...switched } = body;
        turn.switched = switched;
        room = undefined;
        break;
      }
      case "thread-summed-up":
        turn.summedUp = true;
        room = undefined;
        break;
      case "peer-asked": {
        const { type: _type, ...asked } = body;
        turn.asked = [...(turn.asked ?? []), { ...asked, seq: e.seq }];
        break;
      }
      case "notice":
        // The job's own line says what finished: the bare notice beside it would say it twice.
        if (body.text === UNPROMPTED_TURN_NOTICE && endsOnJob(turns.at(-2))) break;
        if (body.job !== undefined) {
          const parts = partsOf(turn);
          const bare = parts.findIndex((p) => p.kind === "notice" && p.text === UNPROMPTED_TURN_NOTICE);
          if (bare !== -1) parts.splice(bare, 1);
        }
        pushPart(turn, { kind: "notice", seq: e.seq, text: body.text, ...(body.job === undefined ? {} : { job: body.job }) });
        break;
      case "mcp-app":
        changeParts(
          turn,
          (p): p is Extract<PartView, { kind: "tool" }> => p.kind === "tool" && p.toolCallId === body.toolCallId,
          (p) => {
            p.app = { server: body.server, resourceUri: body.resourceUri };
          },
        );
        break;
    }
  }
  if (lastSeq === view.lastSeq) return view;
  return { lastSeq, turns, sessionId, ...(room === undefined ? {} : { room }), ...(rewound === undefined ? {} : { rewound }) };
};

/** One event: `foldEvents(view, [e])`. */
export const foldThread = (view: ThreadView, e: ThreadEvent): ThreadView => foldEvents(view, [e]);
