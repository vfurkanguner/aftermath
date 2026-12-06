import type { EventBody } from "@aftermath/contracts";
import type { Schema } from "effect";
import type { ImportedTurn } from "../db/threads.js";
import { maskSecrets } from "../kanban/diff-gates.js";
import type { SessionMessage } from "./worker.js";

/*
 * Agent import (spec §4): an outside session's messages, as the SDK's `getSessionMessages` returns
 * them, become the chat's own events, grouped in turns, every string secret-masked. Pure.
 *
 * - A user message with text starts a turn: `user-message`, then `turn-started`.
 * - Assistant `text` → `text-delta`, `thinking` → `reasoning-delta`, `tool_use` → `tool-call`;
 *   a user `tool_result` → `tool-result` (capped like a live turn's).
 * - A subagent's messages (`parent_tool_use_id`) carry `parentToolCallId`.
 * - Any other block becomes a `notice` naming it: never dropped silently.
 * - Every turn ends `turn-completed`.
 */

/** Live turns cap a tool result at this many bytes (`agent-claude`'s `TOOL_RESULT_MAX_BYTES`). */
export const IMPORTED_TOOL_RESULT_MAX_BYTES = 64 * 1024;
const TRUNCATION_MARKER = "\n… (truncated)";

export const unsupportedEntryText = (kind: string): string => `Unsupported entry (${kind}) left out of the imported history.`;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const capBytes = (text: string): string => {
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= IMPORTED_TOOL_RESULT_MAX_BYTES) return text;
  const kept = decoder
    .decode(bytes.subarray(0, IMPORTED_TOOL_RESULT_MAX_BYTES - encoder.encode(TRUNCATION_MARKER).byteLength))
    .replace(/�+$/u, "");
  return kept + TRUNCATION_MARKER;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export interface MappedHistory {
  readonly turns: ReadonlyArray<ImportedTurn>;
  /** How many secrets were masked. */
  readonly masked: number;
}

export interface HistoryOptions {
  /** The model `turn-started` names (the thread's). */
  readonly model: string;
  /** When a message carries no timestamp. */
  readonly fallbackAt: string;
}

export const mapHistory = (messages: ReadonlyArray<SessionMessage>, opts: HistoryOptions): MappedHistory => {
  let masked = 0;
  const mask = (text: string): string => {
    const r = maskSecrets(text);
    masked += r.count;
    return r.text;
  };
  const maskJson = (value: unknown): unknown => {
    if (typeof value === "string") return mask(value);
    if (Array.isArray(value)) return value.map(maskJson);
    if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskJson(v)]));
    return value;
  };

  const turns: Array<{ turnId: string; at: string; bodies: EventBody[] }> = [];
  let current: { turnId: string; at: string; bodies: EventBody[] } | null = null;
  const started = (): EventBody => ({ type: "turn-started", agent: "claude", model: opts.model, permissionMode: "auto" });
  const open = (msg: SessionMessage, userText: string | null) => {
    if (current !== null) current.bodies.push({ type: "turn-completed" });
    current = { turnId: `imported-${msg.uuid}`, at: msg.timestamp ?? opts.fallbackAt, bodies: [] };
    if (userText !== null) current.bodies.push({ type: "user-message", text: userText });
    current.bodies.push(started());
    turns.push(current);
  };
  const push = (msg: SessionMessage, body: EventBody) => {
    if (current === null) open(msg, null);
    (current as unknown as { bodies: EventBody[] }).bodies.push(body);
  };

  for (const msg of messages) {
    const parentId = msg.parent_tool_use_id;
    const parent = typeof parentId === "string" && parentId !== "" ? { parentToolCallId: parentId } : {};
    const content: unknown = isRecord(msg.message) ? msg.message["content"] : undefined;

    if (msg.type === "user") {
      // A prompt: a plain string, or text blocks (and maybe images) without tool results.
      if (typeof content === "string") {
        if (parentId === null || parentId === "") open(msg, mask(content));
        continue;
      }
      if (!Array.isArray(content)) continue;
      const blocks = content.filter(isRecord);
      const hasToolResult = blocks.some((b) => b["type"] === "tool_result");
      if (!hasToolResult && (parentId === null || parentId === "")) {
        const text = blocks
          .flatMap((b) => (b["type"] === "text" && typeof b["text"] === "string" ? [b["text"]] : []))
          .join("\n");
        open(msg, mask(text));
        for (const b of blocks) {
          if (b["type"] !== "text") push(msg, { type: "notice", text: unsupportedEntryText(String(b["type"])) });
        }
        continue;
      }
      for (const b of blocks) {
        if (b["type"] === "tool_result" && typeof b["tool_use_id"] === "string") {
          const raw = b["content"];
          const text =
            typeof raw === "string"
              ? raw
              : Array.isArray(raw)
                ? raw.flatMap((x) => (isRecord(x) && x["type"] === "text" && typeof x["text"] === "string" ? [x["text"]] : [])).join("\n")
                : "";
          push(msg, { type: "tool-result", toolCallId: b["tool_use_id"], output: capBytes(mask(text)), isError: b["is_error"] === true, ...parent });
        } else if (b["type"] !== "text") {
          push(msg, { type: "notice", text: unsupportedEntryText(String(b["type"])) });
        }
      }
      continue;
    }

    if (msg.type === "assistant") {
      if (!Array.isArray(content)) continue;
      content.forEach((b, index) => {
        if (!isRecord(b)) return;
        const partId = `${msg.uuid}:${index}`;
        switch (b["type"]) {
          case "text":
            if (typeof b["text"] === "string" && b["text"] !== "") push(msg, { type: "text-delta", partId, text: mask(b["text"]), ...parent });
            return;
          case "thinking":
            if (typeof b["thinking"] === "string" && b["thinking"] !== "") {
              push(msg, { type: "reasoning-delta", partId, text: mask(b["thinking"]), ...parent });
            }
            return;
          case "redacted_thinking":
            return;
          case "tool_use":
            if (typeof b["id"] === "string" && typeof b["name"] === "string") {
              push(msg, { type: "tool-call", toolCallId: b["id"], name: b["name"], input: (maskJson(b["input"] ?? null) ?? null) as Schema.Json, ...parent });
            }
            return;
          default:
            push(msg, { type: "notice", text: unsupportedEntryText(String(b["type"])) });
        }
      });
    }
  }
  if (current !== null) (current as { bodies: EventBody[] }).bodies.push({ type: "turn-completed" });
  return { turns, masked };
};
