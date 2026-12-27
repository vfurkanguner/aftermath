/*
 * ACP → Aftermath: a session's `session/update` notifications become the turn's `AgentEvent`s,
 * and a `session/request_permission` becomes the gate's asks (`ToolAsk`), read as Claude's tools
 * so the gate's modes, rules and outside-cwd checks judge an ACP agent's call as Claude's.
 */
import type { AgentEvent, ApproveOutcome, CommandsSignal, ToolAsk } from "@aftermath/contracts";
import type {
  PermissionOption,
  PromptResult,
  RequestPermissionOutcome,
  ToolCallFields,
} from "./protocol.js";

type Json = ToolAsk["input"];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** The tool name an ACP tool kind is shown and gated as. */
export const toolNameOf = (kind: unknown): string => {
  switch (kind) {
    case "execute":
      return "Bash";
    case "read":
      return "Read";
    case "edit":
    case "delete":
    case "move":
      return "Edit";
    case "search":
      return "Grep";
    case "fetch":
      return "WebFetch";
    case "think":
      return "Think";
    default:
      // Never the agent's own title: a title such as `Read` or `mcp__<server>__<tool>` would pass
      // as that tool (read-only, or under its allow rules). The title stays in the input, for display.
      return UNKNOWN_TOOL;
  }
};

/** The name every ACP tool kind with no Claude tool is shown and gated as (asked as a write). */
export const UNKNOWN_TOOL = "Tool";

const firstPath = (call: ToolCallFields): string | undefined => {
  const located = call.locations?.find((l) => isRecord(l) && typeof l.path === "string")?.path;
  if (located !== undefined) return located;
  const raw = call.rawInput;
  if (!isRecord(raw)) return undefined;
  return str(raw["file_path"]) ?? str(raw["path"]) ?? str(raw["filePath"]) ?? str(raw["absolute_path"]);
};

/** The command an `execute` call runs: its raw input's command, else its title. */
const commandOf = (call: ToolCallFields): string => {
  const raw = call.rawInput;
  if (isRecord(raw)) {
    const command = raw["command"] ?? raw["cmd"];
    if (typeof command === "string") return command;
    if (Array.isArray(command) && command.every((c) => typeof c === "string")) return command.join(" ");
  }
  return str(call.title) ?? "";
};

const jsonOf = (value: unknown): Json => {
  try {
    return JSON.parse(JSON.stringify(value ?? null)) as Json;
  } catch {
    return null;
  }
};

/** A tool call's input as the chat shows it (Claude's field names where the kind has them). */
export const toolInputOf = (call: ToolCallFields): Json => {
  const name = toolNameOf(call.kind);
  if (name === "Bash") return { command: commandOf(call), ...(str(call.title) === undefined ? {} : { description: str(call.title)! }) };
  const path = firstPath(call);
  if ((name === "Read" || name === "Edit") && path !== undefined) {
    return { file_path: path, ...(str(call.title) === undefined ? {} : { description: str(call.title)! }) };
  }
  if (isRecord(call.rawInput)) return jsonOf(call.rawInput);
  return str(call.title) === undefined ? {} : { description: str(call.title)! };
};

/**
 * What the chat is told of a call. One of no known kind is only named by its title, so that goes
 * along with the arguments; the gate never sees it (`permissionAsks`).
 */
const shownInputOf = (call: ToolCallFields): Json => {
  const input = toolInputOf(call);
  const title = str(call.title);
  return toolNameOf(call.kind) !== UNKNOWN_TOOL || title === undefined || !isRecord(input) || "description" in input ? input : { ...(input as Record<string, Json>), description: title };
};

/**
 * The gate's asks for a permission request: one per path for a change of files (each path is the
 * gate's to judge; all must be allowed), one otherwise. Empty: nothing the gate could classify (a
 * file change naming no path), which is refused without asking.
 */
export const permissionAsks = (call: ToolCallFields, fallbackId: string): ReadonlyArray<ToolAsk> => {
  const id = str(call.toolCallId) ?? fallbackId;
  const name = toolNameOf(call.kind);
  if (name === "Edit") {
    const paths = [
      ...(call.locations ?? []).flatMap((l) => (isRecord(l) && typeof l.path === "string" ? [l.path] : [])),
    ];
    const fallback = firstPath(call);
    if (paths.length === 0 && fallback !== undefined) paths.push(fallback);
    const unique = [...new Set(paths)];
    return unique.map((path, index) => ({
      toolCallId: index === 0 ? id : `${id}#${index}`,
      toolName: "Edit",
      input: { file_path: path, ...(unique.length > 1 ? { paths: unique } : {}), ...(str(call.title) === undefined ? {} : { description: str(call.title)! }) },
    }));
  }
  return [{ toolCallId: id, toolName: name, input: toolInputOf(call) }];
};

/**
 * The option a gate outcome selects. Allowed: `allow_once` only (an `allow_always` would let the
 * agent skip the gate next time). Denied: `reject_once`, else `reject_always`, else the request is
 * answered as cancelled. An agent that offers no `allow_once` is refused.
 */
export const permissionOutcome = (options: ReadonlyArray<PermissionOption>, allowed: boolean): RequestPermissionOutcome => {
  const pick = (...kinds: string[]) => {
    for (const kind of kinds) {
      const option = options.find((o) => isRecord(o) && o.kind === kind && typeof o.optionId === "string");
      if (option !== undefined) return option.optionId;
    }
    return undefined;
  };
  const optionId = allowed ? (pick("allow_once") ?? pick("reject_once", "reject_always")) : pick("reject_once", "reject_always");
  return optionId === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId };
};

export const isAllowed = (outcome: ApproveOutcome): boolean =>
  outcome === "allow" || (typeof outcome === "object" && "answers" in outcome);

/** A tool call's content as text: its text blocks and diffs' paths, else its raw output. */
export const toolOutputOf = (call: ToolCallFields): string => {
  const parts: string[] = [];
  for (const item of call.content ?? []) {
    if (!isRecord(item)) continue;
    if (item["type"] === "content" && isRecord(item["content"]) && item["content"]["type"] === "text") {
      parts.push(String(item["content"]["text"] ?? ""));
    } else if (item["type"] === "diff" && typeof item["path"] === "string") {
      parts.push(`Edited ${item["path"]}`);
    } else if (item["type"] === "terminal") {
      parts.push("(terminal output)");
    }
  }
  if (parts.length > 0) return parts.join("\n");
  const raw = call.rawOutput;
  if (typeof raw === "string") return raw;
  if (raw === undefined || raw === null) return "";
  try {
    return JSON.stringify(raw);
  } catch {
    return "";
  }
};

const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

/**
 * One prompt's updates → events. Consecutive message (or thought) chunks share a part; any other
 * update starts the next one. A tool call is shown when it is first seen and its result when it
 * completes or fails (once each).
 */
export class UpdateMapper {
  private part = 0;
  private last: "text" | "reasoning" | null = null;
  private readonly shown = new Set<string>();
  private readonly finished = new Set<string>();
  private readonly calls = new Map<string, ToolCallFields>();

  constructor(private readonly prefix: string) {}

  feed(update: unknown): ReadonlyArray<AgentEvent> {
    if (!isRecord(update)) return [];
    const kind = update["sessionUpdate"];
    switch (kind) {
      case "agent_message_chunk":
        return this.chunk("text", update["content"]);
      case "agent_thought_chunk":
        return this.chunk("reasoning", update["content"]);
      case "tool_call":
      case "tool_call_update":
        this.last = null;
        return this.tool(update as ToolCallFields);
      case "available_commands_update": {
        const commands = commandsFromAcp(update);
        return commands === null ? [] : [commands];
      }
      default:
        // user_message_chunk (a replay), plan, mode and config updates.
        return [];
    }
  }

  private chunk(type: "text" | "reasoning", content: unknown): ReadonlyArray<AgentEvent> {
    if (!isRecord(content) || content["type"] !== "text" || typeof content["text"] !== "string" || content["text"] === "") return [];
    if (this.last !== type) {
      this.part++;
      this.last = type;
    }
    const partId = `${this.prefix}-${this.part}`;
    return type === "text"
      ? [{ type: "text-delta", partId, text: content["text"] }]
      : [{ type: "reasoning-delta", partId, text: content["text"] }];
  }

  private tool(update: ToolCallFields): ReadonlyArray<AgentEvent> {
    const id = str(update.toolCallId);
    if (id === undefined) return [];
    // Updates carry only what changed: merged onto what was seen of the call.
    const merged: ToolCallFields = { ...this.calls.get(id), ...Object.fromEntries(Object.entries(update).filter(([, v]) => v !== undefined && v !== null)) };
    this.calls.set(id, merged);
    const events: AgentEvent[] = [];
    if (!this.shown.has(id)) {
      this.shown.add(id);
      events.push({ type: "tool-call", toolCallId: id, name: toolNameOf(merged.kind), input: shownInputOf(merged) });
    }
    if ((merged.status === "completed" || merged.status === "failed") && !this.finished.has(id)) {
      this.finished.add(id);
      events.push({ type: "tool-result", toolCallId: id, output: toolOutputOf(merged).slice(0, 100_000), isError: merged.status === "failed" });
    }
    return events;
  }

  /** Calls shown but never finished (the turn ended under them): closed as errors. */
  unfinished(): ReadonlyArray<AgentEvent> {
    const events: AgentEvent[] = [];
    for (const id of this.shown) {
      if (this.finished.has(id)) continue;
      this.finished.add(id);
      events.push({ type: "tool-result", toolCallId: id, output: "The turn ended before this tool call finished.", isError: true });
    }
    return events;
  }
}

/** The turn's usage event from a prompt's answer; null when the agent reported none. */
export const usageEvent = (result: PromptResult | undefined, model: string, durationMs: number): AgentEvent | null => {
  const usage = result?.usage;
  if (!isRecord(usage)) return null;
  const input = num(usage["inputTokens"]);
  const output = num(usage["outputTokens"]);
  if (input === undefined && output === undefined) return null;
  const cached = num(usage["cachedReadTokens"]) ?? 0;
  return {
    type: "usage",
    inputTokens: input ?? 0,
    outputTokens: (output ?? 0) + (num(usage["thoughtTokens"]) ?? 0),
    costUsd: null,
    cacheReadTokens: Math.min(cached, input ?? 0),
    cacheCreationTokens: num(usage["cachedWriteTokens"]) ?? 0,
    ...(model === "default" ? {} : { model: model.slice(0, 100) }),
    durationMs: Math.max(0, Math.round(durationMs)),
  };
};

/**
 * AFT-587: an ACP `available_commands_update` as the composer's catalog (name, description, the
 * input's hint), or null for any other update. The agent's commands are its own built-ins; it runs
 * one as a prompt that starts with `/name`.
 */
export const commandsFromAcp = (update: unknown): CommandsSignal | null => {
  if (!isRecord(update) || update["sessionUpdate"] !== "available_commands_update") return null;
  const list = update["availableCommands"];
  if (!Array.isArray(list)) return null;
  const commands = list.flatMap((c: unknown) => {
    if (!isRecord(c) || typeof c["name"] !== "string" || c["name"] === "") return [];
    const input = c["input"];
    const hint = isRecord(input) && typeof input["hint"] === "string" ? input["hint"] : "";
    return [{
      name: c["name"].replace(/^\//, ""),
      description: typeof c["description"] === "string" ? c["description"] : "",
      argumentHint: hint,
      source: "builtin" as const,
    }];
  });
  return { type: "commands", commands };
};
