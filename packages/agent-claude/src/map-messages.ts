import type { AgentEvent } from "@aftermath/contracts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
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
}

export const makeMapState = (): MapState => ({
  seenSessions: new Set(),
  seenToolCalls: new Set(),
  streams: new Map(),
  streamedMessageIds: new Set(),
  pendingText: [],
});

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
      const usage = msg.usage;
      events.push({
        type: "usage",
        // Cached prompt tokens are input tokens too.
        inputTokens:
          usage.input_tokens +
          (usage.cache_read_input_tokens ?? 0) +
          (usage.cache_creation_input_tokens ?? 0),
        outputTokens: usage.output_tokens,
        costUsd: msg.total_cost_usd,
      });
      events.push(failed ? { type: "turn-failed", message: failure } : { type: "turn-completed" });
      break;
    }

    default:
      break;
  }

  return events;
};
