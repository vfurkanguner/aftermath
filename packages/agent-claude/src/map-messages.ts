import type { AgentEvent } from "@aftermath/contracts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Schema } from "effect";

/** Tool results longer than this many UTF-8 bytes are cut. */
export const TOOL_RESULT_MAX_BYTES = 64 * 1024;

/** Mutable per-turn mapping state. Create one per `query()` with {@link makeMapState}. */
export interface MapState {
  /** Session ids already reported with a `session` event. */
  readonly seenSessions: Set<string>;
  /** `tool_use` ids already reported with a `tool-call` event. */
  readonly seenToolCalls: Set<string>;
  /** The message id of the assistant message currently streaming, from `message_start`. */
  currentMessageId: string | null;
  /** Open parts of the current streaming message, keyed by content block index. */
  readonly openParts: Map<number, string>;
}

export const makeMapState = (): MapState => ({
  seenSessions: new Set(),
  seenToolCalls: new Set(),
  currentMessageId: null,
  openParts: new Map(),
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const capBytes = (text: string): string => {
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= TOOL_RESULT_MAX_BYTES) return text;
  // A cut in the middle of a multi-byte character decodes to U+FFFD; drop it.
  return decoder.decode(bytes.subarray(0, TOOL_RESULT_MAX_BYTES)).replace(/�+$/u, "");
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

const partIdFor = (state: MapState, index: number, fallbackId: string): string => {
  const open = state.openParts.get(index);
  if (open !== undefined) return open;
  const partId = `${state.currentMessageId ?? fallbackId}:${index}`;
  state.openParts.set(index, partId);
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

  switch (msg.type) {
    case "stream_event": {
      const event = msg.event;
      switch (event.type) {
        case "message_start": {
          state.currentMessageId = event.message.id || msg.uuid;
          state.openParts.clear();
          break;
        }
        case "content_block_start": {
          const block = event.content_block;
          if (block.type === "text") {
            const partId = partIdFor(state, event.index, msg.uuid);
            if (block.text !== "") events.push({ type: "text-delta", partId, text: block.text });
          } else if (block.type === "thinking") {
            const partId = partIdFor(state, event.index, msg.uuid);
            if (block.thinking !== "") {
              events.push({ type: "reasoning-delta", partId, text: block.thinking });
            }
          }
          break;
        }
        case "content_block_delta": {
          const delta = event.delta;
          if (delta.type === "text_delta") {
            const partId = partIdFor(state, event.index, msg.uuid);
            events.push({ type: "text-delta", partId, text: delta.text });
          } else if (delta.type === "thinking_delta") {
            const partId = partIdFor(state, event.index, msg.uuid);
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
      for (const block of msg.message.content) {
        if (block.type !== "tool_use") continue;
        if (state.seenToolCalls.has(block.id)) continue;
        state.seenToolCalls.add(block.id);
        events.push({
          type: "tool-call",
          toolCallId: block.id,
          name: block.name,
          input: (block.input ?? null) as Schema.Json,
        });
      }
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
      events.push({
        type: "usage",
        inputTokens: msg.usage.input_tokens,
        outputTokens: msg.usage.output_tokens,
        costUsd: msg.total_cost_usd,
      });
      if (msg.subtype === "success" && !msg.is_error) {
        events.push({ type: "turn-completed" });
      } else {
        const errors = msg.subtype === "success" ? [] : msg.errors;
        events.push({ type: "turn-failed", message: errors.join("\n") || msg.subtype });
      }
      break;
    }

    default:
      break;
  }

  return events;
};
