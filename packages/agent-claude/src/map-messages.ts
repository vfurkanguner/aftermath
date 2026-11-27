import {
  NAME_MAX,
  clampPct,
  differenceUsage,
  normalizeRateStatus,
  primaryModel,
  type AgentEvent,
  type RateLimitSignal,
  type UsageModelRow,
  type UsageSnapshot,
} from "@aftermath/contracts";
import type {
  ModelUsage,
  SDKMessage,
  SDKRateLimitInfo,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { Schema } from "effect";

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
  /** The previous turn's cumulative snapshot for the resumed session (`TurnContext.usageBaseline`). */
  readonly usageBaseline: UsageSnapshot | null;
  /** True when this `query()` resumes a session: its totals then start from the transcript's. */
  readonly resumed: boolean;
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
});

/** Model rows when the SDK names no model at all (a crash/startup result); the server's own fallback name. */
const UNKNOWN_MODEL = "unknown";

/** `resetsAt` below this is in epoch seconds, at or above it in epoch milliseconds. */
const EPOCH_MS_THRESHOLD = 1e11;
const MS_PER_SECOND = 1000;
const PERCENT = 100;

/** The SDK's warning status; every other status string is normalised as named. */
const SDK_WARNING_STATUS = "allowed_warning";

const count = (n: number | undefined): number =>
  typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;

/** A cost the contracts accept: finite and non-negative, else unknown. */
const cost = (n: number | null | undefined): number | null =>
  typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;

/** Model ids and window names are capped at `NAME_MAX` characters. */
const bounded = (name: string): string => name.slice(0, NAME_MAX);

/**
 * The SDK's per-model running totals as rows, keyed by the canonical (pricing) model id; rows
 * sharing one are summed. A row's `inputTokens` is the whole prompt: the SDK's `inputTokens`
 * is the uncached share (the API's meaning), so both cache counts are added to it.
 */
const snapshotModels = (modelUsage: Record<string, ModelUsage>): UsageModelRow[] => {
  const rows = new Map<string, UsageModelRow>();
  for (const [key, m] of Object.entries(modelUsage)) {
    const model = bounded(m.canonicalModel ?? key);
    const cacheRead = count(m.cacheReadInputTokens);
    const cacheWrite = count(m.cacheCreationInputTokens);
    const rowCost = cost(m.costUSD);
    const prev = rows.get(model);
    const row: UsageModelRow = {
      model,
      inputTokens: (prev?.inputTokens ?? 0) + count(m.inputTokens) + cacheRead + cacheWrite,
      outputTokens: (prev?.outputTokens ?? 0) + count(m.outputTokens),
      cacheReadTokens: (prev?.cacheReadTokens ?? 0) + cacheRead,
      cacheCreationTokens: (prev?.cacheCreationTokens ?? 0) + cacheWrite,
      costUsd:
        prev === undefined
          ? rowCost
          : prev.costUsd === null || rowCost === null
            ? null
            : prev.costUsd + rowCost,
    };
    rows.set(model, row);
  }
  return [...rows.values()];
};

/**
 * The turn's own usage. `total_cost_usd` and `modelUsage` are running totals of the session, so
 * the turn is their difference against the previous turn's snapshot (`differenceUsage`). `null`
 * when the turn used nothing: the zeroed result of a startup failure (e.g. a stale resume,
 * which the engine then retries) is not recorded.
 */
const usageEvent = (msg: SDKResultMessage, state: MapState): AgentEvent | null => {
  const current: UsageSnapshot = {
    sessionId: msg.session_id,
    costUsd: cost(msg.total_cost_usd),
    models: snapshotModels(msg.modelUsage ?? {}),
  };
  const u = msg.usage;
  const cacheRead = count(u.cache_read_input_tokens ?? 0);
  const cacheWrite = count(u.cache_creation_input_tokens ?? 0);
  const turn = differenceUsage(current, state.usageBaseline, state.resumed, {
    // Whole prompt, like every row's `inputTokens`.
    inputTokens: count(u.input_tokens) + cacheRead + cacheWrite,
    outputTokens: count(u.output_tokens),
    cacheReadTokens: cacheRead,
    cacheCreationTokens: cacheWrite,
  });
  // A differenced cost is non-negative (a regression restarts from the totals); guarded anyway.
  const models = turn.models.map((r) => ({
    ...r,
    model: r.model === "" ? UNKNOWN_MODEL : r.model,
    costUsd: cost(r.costUsd),
  }));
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
  const costUsd = turn.costKnown ? cost(turn.costUsd) : null;
  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    cacheReadTokens === 0 &&
    cacheCreationTokens === 0 &&
    (costUsd === null || costUsd === 0)
  ) {
    return null;
  }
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
  };
};

/** A subscription rate-limit observation; `null` when the event names no window. */
const rateLimitSignal = (info: SDKRateLimitInfo): RateLimitSignal | null => {
  if (info.rateLimitType === undefined) return null;
  // Any status string this SDK's types do not name becomes `unknown`.
  const status = normalizeRateStatus(
    info.status === SDK_WARNING_STATUS ? "warning" : String(info.status),
  );
  const u = info.utilization;
  // Ruling 3: a 0–1 utilization is a fraction; anything else is not a percentage we trust.
  const usedPct = clampPct(typeof u === "number" && u >= 0 && u <= 1 ? u * PERCENT : null);
  const r = info.resetsAt;
  let resetsAt: string | null = null;
  if (typeof r === "number" && Number.isFinite(r) && r > 0) {
    const date = new Date(r < EPOCH_MS_THRESHOLD ? r * MS_PER_SECOND : r);
    if (!Number.isNaN(date.getTime())) resetsAt = date.toISOString();
  }
  return {
    type: "rate-limit",
    window: bounded(String(info.rateLimitType)),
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
export const mapSdkMessage = (msg: SDKMessage, state: MapState): AgentEvent[] => {
  const events: AgentEvent[] = [];

  if ("session_id" in msg && typeof msg.session_id === "string" && msg.session_id !== "") {
    if (!state.seenSessions.has(msg.session_id)) {
      state.seenSessions.add(msg.session_id);
      events.push({ type: "session", sessionId: msg.session_id });
    }
  }

  // Held-back text is released before the next content message, keeping order.
  if (msg.type === "stream_event" || msg.type === "assistant" || msg.type === "user") {
    events.push(...state.pendingText);
    state.pendingText = [];
  }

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
            if (block.text !== "") events.push({ type: "text-delta", partId, text: block.text });
          } else if (block.type === "thinking") {
            const partId = partIdFor(slot, event.index, msg.uuid);
            if (block.thinking !== "") {
              events.push({ type: "reasoning-delta", partId, text: block.thinking });
            }
          }
          break;
        }
        case "content_block_delta": {
          const delta = event.delta;
          if (delta.type === "text_delta") {
            const partId = partIdFor(slot, event.index, msg.uuid);
            events.push({ type: "text-delta", partId, text: delta.text });
          } else if (delta.type === "thinking_delta") {
            const partId = partIdFor(slot, event.index, msg.uuid);
            events.push({ type: "reasoning-delta", partId, text: delta.thinking });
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
      // Text that never streamed (e.g. the CLI's synthetic API-error message) is shown here.
      const streamed =
        state.streamedMessageIds.has(msg.message.id) ||
        state.streams.get(msg.parent_tool_use_id)?.anonymous === true;
      msg.message.content.forEach((block, index) => {
        if (block.type === "text") {
          if (!streamed && block.text !== "") {
            state.pendingText.push({
              type: "text-delta",
              partId: `${msg.uuid}:${index}`,
              text: block.text,
            });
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
        });
      }
      break;
    }

    case "result": {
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
      const usage = usageEvent(msg, state);
      if (usage !== null) events.push(usage);
      events.push(failed ? { type: "turn-failed", message: failure } : { type: "turn-completed" });
      break;
    }

    case "rate_limit_event": {
      const signal = rateLimitSignal(msg.rate_limit_info);
      if (signal !== null) events.push(signal);
      break;
    }

    default:
      break;
  }

  return events;
};
