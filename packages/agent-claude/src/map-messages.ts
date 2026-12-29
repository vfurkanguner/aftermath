import {
  NAME_MAX,
  clampPct,
  type TurnFailureReason,
  differenceUsage,
  normalizeRateStatus,
  primaryModel,
  type AgentEvent,
  type RateLimitSignal,
  type SubagentSignal,
  type UsageModelRow,
  type UsageSnapshot,
} from "@aftermath/contracts";
import type {
  ModelUsage,
  SDKAssistantMessageError,
  SDKMessage,
  SDKRateLimitInfo,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { Schema } from "effect";
import { SANDBOX_UNAVAILABLE_MESSAGE, blockedHostsOf } from "./sandbox-option.js";
import { commandsFromInit, commandsFromSdk } from "./commands.js";
import { makeShellTracker, makeTaskTracker, subagentSignalOf, type ShellTracker, type TaskTracker } from "./subagents.js";

/** Tool results longer than this many UTF-8 bytes are cut. */
export const TOOL_RESULT_MAX_BYTES = 64 * 1024;

/** Appended to a tool result that was cut; counted inside the byte budget. */
export const TRUNCATION_MARKER = "\n… (truncated)";

/** Streaming state of one stream: the main loop, or one subagent. */
interface StreamSlot {
  /** The message id of the assistant message currently streaming, from `message_start`. */
  messageId: string | null;
  /** True while the current streaming message's `message_start` carried no id. */
  anonymous: boolean;
  /** Open parts of the current streaming message, keyed by content block index. */
  readonly openParts: Map<number, string>;
}

/** Mutable per-turn mapping state. Create one per `query()` with {@link makeMapState}. */
export interface MapState {
  /** Session ids already reported with a `session` event. */
  readonly seenSessions: Set<string>;
  /** `tool_use` ids already reported with a `tool-call` event. */
  readonly seenToolCalls: Set<string>;
  /** Streaming slots keyed by `parent_tool_use_id`; `null` is the main stream. */
  readonly streams: Map<string | null, StreamSlot>;
  /** Message ids whose content arrived through `stream_event`s (their text is already shown). */
  readonly streamedMessageIds: Set<string>;
  /**
   * Never-streamed assistant text, held back until the next content message so a
   * failed turn can drop the copy of its own error text (shown on `turn-failed`).
   */
  pendingText: AgentEvent[];
  /**
   * The snapshot the next result differences against: the previous turn's
   * (`TurnContext.usageBaseline`), then each emitted result's own, so a second result inside
   * one `query()` (streaming input) is differenced against the first.
   */
  usageBaseline: UsageSnapshot | null;
  /** True when the totals continue from earlier ones: a resumed session, or after a result. */
  resumed: boolean;
  /** The main agent's last request: its model, and the prompt with its answer (what is in context). */
  context: { readonly model: string; readonly tokens: number } | null;
  /** Set by a `conversation_reset` frame (`/clear` and the like): the running totals restarted. */
  conversationReset: boolean;
  /**
   * Set once the turn failed for an account or sandbox reason: nothing after that frame maps
   * (the CLI's own error result and retries repeat the same failure).
   */
  failedWith: TurnFailureReason | null;
  /** How often the credential was refused since the model last answered. */
  loginRefusals: number;
  /** The subagent tasks seen so far (a long-lived session keeps them across turns). */
  readonly tasks: TaskTracker;
  /** AFT-571: the session's background shells (they keep its child alive between turns). */
  readonly shells: ShellTracker;
  /** AFT-587: the session's skill names (the init frame's), to tell a skill from a command. */
  skills: ReadonlySet<string>;
  /** AFT-587: whether the chat's folder defines a command (a project command, not the owner's). */
  isProjectCommand?: (name: string) => boolean;
  /**
   * Task frames whose signal was already taken as they arrived (a long-lived session tracks
   * tasks then): mapped from here, never read into `tasks` a second time.
   */
  readonly routed: WeakMap<SDKMessage, SubagentSignal | null>;
}

export interface MapStateOptions {
  readonly usageBaseline: UsageSnapshot | null;
  readonly resumed: boolean;
}

export const makeMapState = (opts: MapStateOptions): MapState => ({
  seenSessions: new Set(),
  seenToolCalls: new Set(),
  streams: new Map(),
  streamedMessageIds: new Set(),
  pendingText: [],
  usageBaseline: opts.usageBaseline,
  resumed: opts.resumed,
  context: null,
  conversationReset: false,
  failedWith: null,
  loginRefusals: 0,
  tasks: makeTaskTracker(),
  shells: makeShellTracker(),
  routed: new WeakMap(),
  skills: new Set(),
});

/**
 * An internal map output, never a stored event: where the CLI says the turn's credential came
 * from (the init frame's `apiKeySource`). `notOwnLogin` is true for a source that is not the
 * account's own login (spec §10.6 ruling 13). Older frames without `apiKeySource` give none.
 */
export interface CredentialSourceSignal {
  readonly type: "credential-source";
  readonly notOwnLogin: boolean;
}

/** What one SDK frame maps to: adapter events, plus the internal credential signal. */
export type MapOutput = AgentEvent | CredentialSourceSignal;

/** `apiKeySource` values that are not the account's own login (`none`/`oauth`/`/login managed key` are). */
export const NOT_OWN_LOGIN_SOURCES: ReadonlySet<string> = new Set([
  "ANTHROPIC_API_KEY",
  "apiKeyHelper",
  "user",
  "project",
  "org",
  "temporary",
]);

/**
 * `SDKAssistantMessage.error` values that mean the account must log in. `billing_error`,
 * `rate_limit` and the rest are not login failures and keep the generic mapping.
 */
export const LOGIN_ERRORS: ReadonlySet<SDKAssistantMessageError> = new Set<SDKAssistantMessageError>([
  "authentication_failed",
  "oauth_org_not_allowed",
  "verification_required",
]);

/** A failed result's text that means the account must log in (the CLI's own wording). */
export const LOGIN_TEXT = /Not logged in|Please run \/login|Invalid API key/;

/** Ruling R9-2: an `api_retry` for this error or HTTP status is a login failure, from this many on. */
const LOGIN_REFUSALS = 2;
const RETRY_LOGIN_ERROR: SDKAssistantMessageError = "authentication_failed";
const HTTP_UNAUTHORIZED = 401;

/** The turn-failure message of a login failure (the fixed copy, never the CLI's text). */
export const LOGIN_REQUIRED_MESSAGE = "Account needs login";

/** The startup failure the SDK reports for a sandbox that cannot start (Task 0's S4). */
const SANDBOX_STARTUP_FAILURE = "sandbox_required_unavailable";

/**
 * Ends the turn for an account or sandbox reason. Held-back text received before the failure is
 * kept (e.g. a reply cut off by an expired token), except text that only repeats the CLI's own
 * error copy (`cliText`, or a login phrase).
 */
const reasonFailure = (
  state: MapState,
  reason: TurnFailureReason,
  message: string,
  cliText = "",
): AgentEvent[] => {
  const kept = state.pendingText.filter((pending) => {
    if (pending.type !== "text-delta") return true;
    const text = pending.text.trim();
    if (text === "") return true;
    return !(cliText.includes(text) || LOGIN_TEXT.test(text));
  });
  state.failedWith = reason;
  state.pendingText = [];
  return [...kept, { type: "turn-failed", message, reason }];
};

/** The text blocks of an assistant frame, joined (the CLI's synthetic error copy). */
const assistantText = (content: ReadonlyArray<{ readonly type: string }>): string =>
  content
    .flatMap((block) =>
      block.type === "text" && typeof (block as { text?: unknown }).text === "string"
        ? [(block as unknown as { text: string }).text]
        : [],
    )
    .join("\n");

/** Model rows when the SDK names no model at all (a crash/startup result); the server's own fallback name. */
const UNKNOWN_MODEL = "unknown";

/** `resetsAt` below this is in epoch seconds, at or above it in epoch milliseconds. */
const EPOCH_MS_THRESHOLD = 1e11;
const MS_PER_SECOND = 1000;
const PERCENT = 100;
const MS_PER_DAY = 86_400_000;
/** A `resetsAt` outside [now − 1 day, now + 30 days] is implausible and dropped (null). */
const RESETS_AT_PAST_MS = MS_PER_DAY;
const RESETS_AT_FUTURE_MS = 30 * MS_PER_DAY;
/** The window a `rejected` event without a `rateLimitType` is stored under. */
const UNKNOWN_WINDOW = "unknown";

/** The SDK's warning status; every other status string is normalised as named. */
const SDK_WARNING_STATUS = "allowed_warning";

const count = (n: number | undefined): number =>
  typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;

/** A cost the contracts accept: finite and non-negative, else unknown. */
const cost = (n: number | null | undefined): number | null =>
  typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;

/** Model ids and window names are capped at `NAME_MAX` characters. */
const bounded = (name: string): string => name.slice(0, NAME_MAX);

/** Adds `row` into `rows` under its model; a null cost on either side makes the sum unknown. */
const addRow = (rows: Map<string, UsageModelRow>, row: UsageModelRow): void => {
  const prev = rows.get(row.model);
  rows.set(
    row.model,
    prev === undefined
      ? row
      : {
          model: row.model,
          inputTokens: prev.inputTokens + row.inputTokens,
          outputTokens: prev.outputTokens + row.outputTokens,
          cacheReadTokens: prev.cacheReadTokens + row.cacheReadTokens,
          cacheCreationTokens: prev.cacheCreationTokens + row.cacheCreationTokens,
          costUsd:
            prev.costUsd === null || row.costUsd === null ? null : prev.costUsd + row.costUsd,
        },
  );
};

/**
 * The SDK's per-model running totals as rows, keyed by the SDK's own map key: the transcript's
 * stable key. `canonicalModel` is NOT the key: it reflects only the latest request, so a model
 * restored on resume but not called this turn can come back without it, and keying on it would
 * read as a regression. A row's `inputTokens` is the whole prompt: the SDK's `inputTokens` is the
 * uncached share (the API's meaning), so both cache counts are added to it.
 */
const snapshotModels = (modelUsage: Record<string, ModelUsage>): UsageModelRow[] => {
  const rows = new Map<string, UsageModelRow>();
  for (const [key, m] of Object.entries(modelUsage)) {
    const cacheRead = count(m.cacheReadInputTokens);
    const cacheWrite = count(m.cacheCreationInputTokens);
    addRow(rows, {
      model: bounded(key),
      inputTokens: count(m.inputTokens) + cacheRead + cacheWrite,
      outputTokens: count(m.outputTokens),
      cacheReadTokens: cacheRead,
      cacheCreationTokens: cacheWrite,
      costUsd: cost(m.costUSD),
    });
  }
  return [...rows.values()];
};

/**
 * The turn's rows renamed to the canonical (pricing) model id where this result names one, with
 * rows that share it summed. Applied only to emitted rows, never to the differencing key.
 */
const canonicalRows = (
  rows: ReadonlyArray<UsageModelRow>,
  modelUsage: Record<string, ModelUsage>,
): UsageModelRow[] => {
  const canonical = new Map<string, string>();
  for (const [key, m] of Object.entries(modelUsage)) {
    if (typeof m.canonicalModel === "string" && m.canonicalModel !== "") {
      canonical.set(bounded(key), bounded(m.canonicalModel));
    }
  }
  const out = new Map<string, UsageModelRow>();
  for (const r of rows) {
    const model = r.model === "" ? UNKNOWN_MODEL : (canonical.get(r.model) ?? r.model);
    addRow(out, { ...r, model, costUsd: cost(r.costUsd) });
  }
  return [...out.values()];
};

const isZeroSnapshot = (s: UsageSnapshot): boolean =>
  (s.costUsd === null || s.costUsd === 0) &&
  s.models.every(
    (r) =>
      r.inputTokens === 0 &&
      r.outputTokens === 0 &&
      r.cacheReadTokens === 0 &&
      r.cacheCreationTokens === 0 &&
      (r.costUsd === null || r.costUsd === 0),
  );

/** How full the context is, once a request ran and the CLI named that model's window. */
const contextOf = (state: MapState, modelUsage: Record<string, ModelUsage>): { contextTokens?: number; contextWindow?: number } => {
  const at = state.context;
  if (at === null) return {};
  // The key may be an alias, or carry a variant after the model's id (`…[1m]`).
  const row = Object.entries(modelUsage).find(([key, m]) => key.startsWith(at.model) || m.canonicalModel === at.model);
  const window = row?.[1].contextWindow ?? 0;
  return window > 0 ? { contextTokens: at.tokens, contextWindow: count(window) } : {};
};

/**
 * The turn's own usage. `total_cost_usd` and `modelUsage` are running totals of the session, so
 * the turn is their difference against the previous snapshot (`differenceUsage`).
 *
 * `null` in two cases only:
 * - a failed result whose totals are all zero: the startup failure of a stale resume, which the
 *   engine retries fresh (the failed attempt must leave no row and no baseline);
 * - a differenced turn that used nothing (its snapshot equals the stored baseline).
 *
 * A restart (a fresh session, a new id, `/clear`) or a fallback (totals that dropped without a
 * clear restart, or a resume without a baseline) is always emitted, even with zero usage: its
 * `cumulative` is the next turn's baseline. Dropping it would leave a stale baseline behind.
 */
const usageEvent = (msg: SDKResultMessage, state: MapState, failed: boolean): AgentEvent | null => {
  const modelUsage: Record<string, ModelUsage> = msg.modelUsage ?? {};
  const current: UsageSnapshot = {
    sessionId: msg.session_id,
    costUsd: cost(msg.total_cost_usd),
    models: snapshotModels(modelUsage),
  };
  if (failed && isZeroSnapshot(current)) return null;
  const u = msg.usage;
  const cacheRead = count(u.cache_read_input_tokens ?? 0);
  const cacheWrite = count(u.cache_creation_input_tokens ?? 0);
  // Only a clear restart resets the difference: a fresh session (not resumed, or a new id) or a
  // `conversation_reset` frame this turn. Any other drop gives the main-loop tokens, cost unknown.
  const turn = differenceUsage(
    current,
    state.usageBaseline,
    state.resumed,
    {
      // Whole prompt, like every row's `inputTokens`.
      inputTokens: count(u.input_tokens) + cacheRead + cacheWrite,
      outputTokens: count(u.output_tokens),
      cacheReadTokens: cacheRead,
      cacheCreationTokens: cacheWrite,
    },
    state.conversationReset,
  );
  const models = canonicalRows(turn.models, modelUsage);
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  for (const r of models) {
    inputTokens += r.inputTokens;
    outputTokens += r.outputTokens;
    cacheReadTokens += r.cacheReadTokens;
    cacheCreationTokens += r.cacheCreationTokens;
  }
  // A differenced cost is non-negative (a drop yields an unknown cost); guarded anyway.
  const costUsd = turn.costKnown ? cost(turn.costUsd) : null;
  if (
    turn.basis === "difference" &&
    inputTokens === 0 &&
    outputTokens === 0 &&
    cacheReadTokens === 0 &&
    cacheCreationTokens === 0 &&
    (costUsd === null || costUsd === 0)
  ) {
    return null;
  }
  // The next result of this `query()` continues from these totals.
  state.usageBaseline = current;
  state.resumed = true;
  state.conversationReset = false;
  return {
    type: "usage",
    inputTokens,
    outputTokens,
    costUsd,
    cacheReadTokens,
    cacheCreationTokens,
    model: primaryModel(models) || UNKNOWN_MODEL,
    models,
    durationMs: count(msg.duration_ms),
    cumulative: current,
    ...contextOf(state, modelUsage),
  };
};

/**
 * A subscription rate-limit observation. Without a window type it is skipped, except a
 * `rejected` one, which is kept under window `unknown`: the owner must see a block.
 * `usedPct` and `resetsAt` are null when this event does not report them (or reports an
 * implausible value); the store keeps an earlier known value rather than erasing it.
 */
const rateLimitSignal = (info: SDKRateLimitInfo, nowMs: number): RateLimitSignal | null => {
  // Any status string this SDK's types do not name becomes `unknown`.
  const status = normalizeRateStatus(
    info.status === SDK_WARNING_STATUS ? "warning" : String(info.status),
  );
  if (info.rateLimitType === undefined && status !== "rejected") return null;
  const u = info.utilization;
  // Ruling 3: a 0–1 utilization is a fraction; anything else is not a percentage we trust.
  const usedPct = clampPct(typeof u === "number" && u >= 0 && u <= 1 ? u * PERCENT : null);
  const r = info.resetsAt;
  let resetsAt: string | null = null;
  if (typeof r === "number" && Number.isFinite(r) && r > 0) {
    const ms = r < EPOCH_MS_THRESHOLD ? r * MS_PER_SECOND : r;
    // Only a plausible reset time is shown as fact.
    if (ms >= nowMs - RESETS_AT_PAST_MS && ms <= nowMs + RESETS_AT_FUTURE_MS) {
      resetsAt = new Date(ms).toISOString();
    }
  }
  return {
    type: "rate-limit",
    window: bounded(info.rateLimitType === undefined ? UNKNOWN_WINDOW : String(info.rateLimitType)),
    status,
    usedPct,
    resetsAt,
  };
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MARKER_BYTES = encoder.encode(TRUNCATION_MARKER).byteLength;

const capBytes = (text: string): string => {
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= TOOL_RESULT_MAX_BYTES) return text;
  // A cut in the middle of a multi-byte character decodes to U+FFFD; drop it.
  const kept = decoder
    .decode(bytes.subarray(0, TOOL_RESULT_MAX_BYTES - MARKER_BYTES))
    .replace(/�+$/u, "");
  return kept + TRUNCATION_MARKER;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Flattens a `tool_result` content (string or block array) to its text. */
const flattenToolResultContent = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block["type"] === "text" && typeof block["text"] === "string") {
      texts.push(block["text"]);
    }
  }
  return texts.join("\n");
};

const slotFor = (state: MapState, parent: string | null): StreamSlot => {
  let slot = state.streams.get(parent);
  if (slot === undefined) {
    slot = { messageId: null, anonymous: false, openParts: new Map() };
    state.streams.set(parent, slot);
  }
  return slot;
};

const partIdFor = (slot: StreamSlot, index: number, fallbackId: string): string => {
  const open = slot.openParts.get(index);
  if (open !== undefined) return open;
  const partId = `${slot.messageId ?? fallbackId}:${index}`;
  slot.openParts.set(index, partId);
  return partId;
};

/** Pure mapping of one SDK message to zero or more adapter events (state aside). */
export const mapSdkMessage = (msg: SDKMessage, state: MapState): MapOutput[] => {
  const events: MapOutput[] = [];
  // After an account or sandbox failure nothing more counts (the error result, more retries).
  if (state.failedWith !== null) return events;

  if ("session_id" in msg && typeof msg.session_id === "string" && msg.session_id !== "") {
    if (!state.seenSessions.has(msg.session_id)) {
      state.seenSessions.add(msg.session_id);
      events.push({ type: "session", sessionId: msg.session_id });
    }
  }

  // A login failure on an assistant frame (e.g. the CLI's synthetic "Not logged in" message):
  // its own text is the CLI's error copy, never shown as the reply; earlier text is kept.
  if (msg.type === "assistant" && msg.error !== undefined && LOGIN_ERRORS.has(msg.error)) {
    events.push(
      ...reasonFailure(
        state,
        "account-login-required",
        LOGIN_REQUIRED_MESSAGE,
        assistantText(msg.message.content),
      ),
    );
    return events;
  }

  if (msg.type === "stream_event" || msg.type === "assistant") state.loginRefusals = 0;

  // Held-back text is released before the next content message, keeping order.
  if (msg.type === "stream_event" || msg.type === "assistant" || msg.type === "user") {
    events.push(...state.pendingText);
    state.pendingText = [];
  }

  // A subagent's own messages carry the tool call that started it: its events say so, so the chat
  // can group them under that call. The main agent's events carry nothing new.
  const parentId = "parent_tool_use_id" in msg ? msg.parent_tool_use_id : null;
  const parent = typeof parentId === "string" && parentId !== "" ? { parentToolCallId: parentId } : {};

  switch (msg.type) {
    case "stream_event": {
      const event = msg.event;
      const slot = slotFor(state, msg.parent_tool_use_id);
      switch (event.type) {
        case "message_start": {
          slot.openParts.clear();
          if (event.message.id) {
            slot.messageId = event.message.id;
            slot.anonymous = false;
            state.streamedMessageIds.add(event.message.id);
          } else {
            // No id to match the later `assistant` frame by: generate the part id
            // and mark the slot, so that frame's text counts as already streamed.
            slot.messageId = `stream-${msg.uuid}`;
            slot.anonymous = true;
          }
          break;
        }
        case "content_block_start": {
          const block = event.content_block;
          if (block.type === "text") {
            const partId = partIdFor(slot, event.index, msg.uuid);
            if (block.text !== "") events.push({ type: "text-delta", partId, text: block.text, ...parent });
          } else if (block.type === "thinking") {
            const partId = partIdFor(slot, event.index, msg.uuid);
            if (block.thinking !== "") {
              events.push({ type: "reasoning-delta", partId, text: block.thinking, ...parent });
            }
          }
          break;
        }
        case "content_block_delta": {
          const delta = event.delta;
          if (delta.type === "text_delta") {
            const partId = partIdFor(slot, event.index, msg.uuid);
            events.push({ type: "text-delta", partId, text: delta.text, ...parent });
          } else if (delta.type === "thinking_delta") {
            const partId = partIdFor(slot, event.index, msg.uuid);
            events.push({ type: "reasoning-delta", partId, text: delta.thinking, ...parent });
          }
          // input_json_delta and the rest are ignored: the whole tool input
          // arrives on the `assistant` message.
          break;
        }
        default:
          break;
      }
      break;
    }

    case "assistant": {
      // A synthetic message (the CLI's own error text) used nothing and says nothing of the context.
      if (msg.parent_tool_use_id === null && msg.message.usage != null) {
        const u = msg.message.usage;
        const tokens = count(u.input_tokens) + count(u.cache_read_input_tokens ?? 0) + count(u.cache_creation_input_tokens ?? 0) + count(u.output_tokens);
        if (tokens > 0) state.context = { model: msg.message.model, tokens };
      }
      // Text that never streamed (e.g. the CLI's synthetic API-error message) is shown here.
      const streamed =
        state.streamedMessageIds.has(msg.message.id) ||
        state.streams.get(msg.parent_tool_use_id)?.anonymous === true;
      msg.message.content.forEach((block, index) => {
        if (block.type === "text") {
          if (!streamed && block.text !== "") {
            const text: AgentEvent = { type: "text-delta", partId: `${msg.uuid}:${index}`, text: block.text, ...parent };
            // Held back only for the main agent (its failure's own error text may follow); a
            // subagent's text keeps its place before that message's tool calls.
            if ("parentToolCallId" in parent) events.push(text);
            else state.pendingText.push(text);
          }
          return;
        }
        if (block.type !== "tool_use") return;
        if (state.seenToolCalls.has(block.id)) return;
        state.seenToolCalls.add(block.id);
        events.push({
          type: "tool-call",
          toolCallId: block.id,
          name: block.name,
          input: (block.input ?? null) as Schema.Json,
          ...parent,
        });
      });
      break;
    }

    case "user": {
      const content = msg.message.content;
      if (!Array.isArray(content)) break;
      for (const block of content) {
        if (block.type !== "tool_result") continue;
        events.push({
          type: "tool-result",
          toolCallId: block.tool_use_id,
          output: capBytes(flattenToolResultContent(block.content)),
          isError: block.is_error === true,
          ...parent,
        });
      }
      const blocked = blockedHostsOf(msg.tool_use_result);
      if (blocked.length > 0) events.push({ type: "network-blocked", hosts: blocked });
      break;
    }

    case "system": {
      // A top-level subagent's lifecycle: the sidebar's line, never a thread event.
      const subagent = state.routed.has(msg) ? (state.routed.get(msg) ?? null) : subagentSignalOf(msg, state.tasks);
      if (subagent !== null) {
        events.push(subagent);
        break;
      }
      if (msg.subtype === "init") {
        // Absent on older frames: no signal, never a guess.
        const source: unknown = (msg as { apiKeySource?: unknown }).apiKeySource;
        if (typeof source === "string") {
          events.push({ type: "credential-source", notOwnLogin: NOT_OWN_LOGIN_SOURCES.has(source) });
        }
        // MCP servers (Settings): which servers the CLI started and how they are; names and statuses only.
        const mcp: unknown = (msg as { mcp_servers?: unknown }).mcp_servers;
        if (Array.isArray(mcp)) {
          const servers = mcp.flatMap((s: unknown) => {
            if (typeof s !== "object" || s === null) return [];
            const { name, status } = s as { name?: unknown; status?: unknown };
            return typeof name === "string" && typeof status === "string" ? [{ name, status }] : [];
          });
          if (servers.length > 0) events.push({ type: "mcp-status", servers });
        }
        // AFT-587: the session's command names (the composer's "/" menu); descriptions follow.
        const commands = commandsFromInit(msg);
        if (commands !== null) {
          state.skills = new Set(((msg as { skills?: unknown }).skills as string[] | undefined) ?? []);
          events.push(commands);
        }
      } else if ((msg.subtype as string) === "commands_changed") {
        const list: unknown = (msg as { commands?: unknown }).commands;
        if (Array.isArray(list)) events.push(commandsFromSdk(list, state.skills, state.isProjectCommand));
      } else if (msg.subtype === "api_retry") {
        // Task 0's S3: a rejected credential is retried for minutes with no other frame; the
        // second such retry ends the turn (ruling R9-2). Not the first: an access token that ran out
        // is refused once too, and the CLI renews it before it asks again (a cloud host after a
        // night's sleep). Other retries (rate limit, overload) wait.
        // Counted here, not by `attempt`: that one counts network errors and overloads too.
        if (msg.error === RETRY_LOGIN_ERROR || msg.error_status === HTTP_UNAUTHORIZED) state.loginRefusals += 1;
        if (state.loginRefusals >= LOGIN_REFUSALS) {
          events.push(...reasonFailure(state, "account-login-required", LOGIN_REQUIRED_MESSAGE));
        } else {
          // C1 §4: a backoff wait is the agent's activity (the board's watchdog), never stored.
          events.push({ type: "heartbeat" });
        }
      }
      break;
    }

    case "result": {
      // Task 0's S4: a sandbox that cannot start (or settings that fail validation) is reported
      // on a zeroed startup-failure result. It is never retried unsandboxed.
      if (msg.subtype !== "success" && msg.startup_failure_reason === SANDBOX_STARTUP_FAILURE) {
        const usage = usageEvent(msg, state, true);
        const failure = reasonFailure(
          state,
          "sandbox-unavailable",
          SANDBOX_UNAVAILABLE_MESSAGE,
          msg.errors.join("\n"),
        );
        // Kept text first, then usage, then the terminal.
        events.push(...failure.slice(0, -1));
        if (usage !== null) events.push(usage);
        events.push(...failure.slice(-1));
        break;
      }
      const failed = !(msg.subtype === "success" && !msg.is_error);
      // A success result with is_error carries the API error text in `result`.
      const joined = msg.subtype === "success" ? "" : msg.errors.join("; ");
      const resultText = msg.subtype === "success" ? msg.result : "";
      const failure = joined || resultText || msg.subtype;
      // Drop held-back text that only repeats the failure message.
      for (const pending of state.pendingText) {
        if (failed && pending.type === "text-delta" && failure.includes(pending.text.trim())) {
          continue;
        }
        events.push(pending);
      }
      state.pendingText = [];
      const usage = usageEvent(msg, state, failed);
      if (usage !== null) events.push(usage);
      if (failed && LOGIN_TEXT.test(failure)) {
        events.push(...reasonFailure(state, "account-login-required", LOGIN_REQUIRED_MESSAGE));
        break;
      }
      events.push(failed ? { type: "turn-failed", message: failure } : { type: "turn-completed" });
      break;
    }

    case "conversation_reset": {
      // The SDK restarts its running totals here: this turn's totals are the turn.
      state.conversationReset = true;
      break;
    }

    case "rate_limit_event": {
      const signal = rateLimitSignal(msg.rate_limit_info, Date.now());
      if (signal !== null) events.push(signal);
      break;
    }

    default:
      break;
  }

  return events;
};
