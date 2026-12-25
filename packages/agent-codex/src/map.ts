/*
 * Pure mapping between the app-server protocol and Aftermath's agent contract: a turn's
 * notifications → `AgentEvent`s, a `TurnContext`'s sandbox and mode → Codex's sandbox and approval
 * policy, and Codex's approval requests → the server's `ToolAsk`. No I/O here.
 */
import { type AgentEvent, isHostName, type RateLimitSignal, type TurnContext } from "@aftermath/contracts";
import type { Schema } from "effect";
import type {
  ApprovalPolicy,
  CommandApprovalParams,
  FileChangeApprovalParams,
  RateLimitSnapshot,
  RateLimitWindow,
  SandboxMode,
  SandboxPolicy,
  ThreadItem,
  TokenUsageBreakdown,
  TurnInfo,
} from "./protocol.js";

type Json = Schema.Json;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** The tool names the gate and the chat know, for Codex's own tools. */
export const CODEX_TOOL_NAMES = { command: "Bash", fileChange: "Edit", webSearch: "WebSearch" } as const;

const WRITE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"];

/** The per-thread permission profile Aftermath defines for a sandboxed turn. */
export const CODEX_PROFILE = "aftermath";

/** The Codex feature that enforces a profile's `network.domains`. */
export const NETWORK_PROXY_FEATURE = "network_proxy";

export interface CodexPolicy {
  readonly approvalPolicy: ApprovalPolicy;
  /**
   * The older sandbox settings (`sandbox` / `sandboxPolicy`), for a turn with no read denies (an
   * unsandboxed thread). Absent on a sandboxed turn: those settings would win over its profile.
   */
  readonly legacy?: { readonly sandbox: SandboxMode; readonly sandboxPolicy: SandboxPolicy };
  /** A sandboxed turn's config overrides: `default_permissions` and its `[permissions]` profile. */
  readonly profile?: Readonly<Record<string, unknown>>;
}

/**
 * A sandboxed thread's `SandboxPolicy` as a Codex permission profile (Codex 0.138+): extends
 * `:workspace` (or `:read-only`), `allowWrite` writable, `denyWrite` read-only, `denyRead` denied
 * (credential locations: C0 §2), `allowRead` readable again inside them; network on, as for
 * Claude's sandboxed turns. Codex refuses a command its platform sandbox cannot enforce.
 *
 * With the project's allowed hosts on, `domains` lists them and the `network_proxy` feature is
 * turned on: without the feature Codex ignores `domains` and leaves the network open (seen on
 * 0.180.0), so the adapter also checks that it is on (`host-limit.ts`). `allow_local_binding`
 * keeps loopback working, which Codex refuses otherwise.
 */
export const permissionProfile = (sandbox: NonNullable<TurnContext["sandbox"]>, readOnly: boolean): Record<string, unknown> => {
  const filesystem: Record<string, string> = {};
  if (!readOnly) for (const path of sandbox.allowWrite) filesystem[path] = "write";
  for (const path of sandbox.denyWrite) filesystem[path] = "read";
  for (const path of sandbox.denyRead) filesystem[path] = "deny";
  for (const path of sandbox.allowRead) if (filesystem[path] === undefined) filesystem[path] = "read";
  const hosts = sandbox.allowedHosts;
  return {
    default_permissions: CODEX_PROFILE,
    permissions: {
      [CODEX_PROFILE]: {
        description: "Aftermath: this turn's sandbox",
        extends: readOnly ? ":read-only" : ":workspace",
        filesystem,
        network:
          hosts === undefined
            ? { enabled: true }
            : { enabled: true, allow_local_binding: true, domains: Object.fromEntries(hosts.map((host) => [host, "allow"])) },
      },
    },
    ...(hosts === undefined ? {} : { features: { [NETWORK_PROXY_FEATURE]: true } }),
  };
};

/**
 * How a turn runs under Codex. Aftermath's ApprovalGate stays the one authority: Codex runs with
 * `untrusted`, so every command it does not itself know to be read-only and every file change
 * comes to the gate (`ctx.approve`), which allows by policy (auto mode inside the cwd) or asks the
 * owner, exactly as for Claude's tool calls. Sandbox: a sandboxed thread runs under its own
 * permission profile (`permissionProfile`: its write roots, its read denies), read-only for a
 * plan-mode or review turn; an unsandboxed thread is not sandboxed (as Claude's is not), and reads
 * only in plan mode or review.
 */
export const codexPolicy = (ctx: Pick<TurnContext, "planMode" | "sandbox" | "disallowedTools">): CodexPolicy => {
  const readOnly =
    ctx.planMode === true ||
    (ctx.disallowedTools !== undefined && ctx.disallowedTools.some((tool) => WRITE_TOOLS.includes(tool)));
  if (ctx.sandbox !== null) return { approvalPolicy: "untrusted", profile: permissionProfile(ctx.sandbox, readOnly) };
  return readOnly
    ? { approvalPolicy: "untrusted", legacy: { sandbox: "read-only", sandboxPolicy: { type: "readOnly" } } }
    : { approvalPolicy: "untrusted", legacy: { sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" } } };
};

const present = (value: unknown): boolean =>
  value !== undefined && value !== null && !(isRecord(value) && Object.values(value).every((v) => v === undefined || v === null));

/**
 * What in a command approval asks to go beyond the turn's sandbox, or null for a plain command:
 * extra filesystem or network permissions (`additionalPermissions`), a managed-network prompt
 * (`networkApprovalContext`), or a kind that is not a command (input to a running terminal, a
 * human checkpoint). Schema: codex-cli 0.177.3 `CommandExecutionRequestApprovalParams`.
 */
export const commandEscalation = (params: unknown): string | null => {
  if (!isRecord(params)) return "malformed";
  if (present(params["additionalPermissions"])) return "additionalPermissions";
  if (present(params["networkApprovalContext"])) return "networkApprovalContext";
  const kind = params["kind"];
  if (kind !== undefined && kind !== null && kind !== "command") return `kind:${String(kind)}`;
  return null;
};

/** A file change approval asking to write under a root for the rest of the session (`grantRoot`). */
export const fileChangeEscalation = (params: unknown): string | null => {
  if (!isRecord(params)) return "malformed";
  return present(params["grantRoot"]) ? "grantRoot" : null;
};

/** A command approval as the gate reads it: a `Bash` call. */
export const commandAsk = (params: CommandApprovalParams) => ({
  toolCallId: params.itemId,
  toolName: CODEX_TOOL_NAMES.command,
  input: {
    command: params.command ?? "",
    ...(params.cwd === undefined ? {} : { cwd: params.cwd }),
    ...(params.reason === undefined || params.reason === null ? {} : { description: params.reason }),
  } satisfies Json,
});

/**
 * One path of a file change approval as the gate reads it: an `Edit` of that file (the gate's
 * outside-cwd, rule-file and config checks read `file_path`), with every path of the change listed.
 * A change of several files is asked once per path (`index`); the first ask keeps the item's id.
 */
export const fileChangeAsk = (params: FileChangeApprovalParams, paths: ReadonlyArray<string>, index = 0) => ({
  toolCallId: index === 0 ? params.itemId : `${params.itemId}#${index}`,
  toolName: CODEX_TOOL_NAMES.fileChange,
  input: {
    file_path: paths[index] ?? "",
    paths: [...paths],
    ...(params.reason === undefined || params.reason === null ? {} : { description: params.reason }),
  } satisfies Json,
});

const toolCallOf = (item: ThreadItem): { name: string; input: Json } | null => {
  const record = item as Record<string, unknown>;
  switch (item.type) {
    case "commandExecution":
      return {
        name: CODEX_TOOL_NAMES.command,
        input: { command: str(record["command"]) ?? "", ...(str(record["cwd"]) === undefined ? {} : { cwd: str(record["cwd"])! }) },
      };
    case "fileChange": {
      const changes = Array.isArray(record["changes"]) ? record["changes"] : [];
      const paths = changes.flatMap((change) => (isRecord(change) && typeof change["path"] === "string" ? [change["path"]] : []));
      return { name: CODEX_TOOL_NAMES.fileChange, input: { file_path: paths[0] ?? "", paths } };
    }
    case "mcpToolCall": {
      const args = record["arguments"];
      return {
        name: `mcp__${str(record["server"]) ?? "unknown"}__${str(record["tool"]) ?? "unknown"}`,
        input: isRecord(args) ? (args as Json) : {},
      };
    }
    case "webSearch":
      return { name: CODEX_TOOL_NAMES.webSearch, input: { query: str(record["query"]) ?? "" } };
    default:
      return null;
  }
};

const FAILED_STATUSES = ["failed", "declined"];

const toolResultOf = (item: ThreadItem): { output: string; isError: boolean } | null => {
  const record = item as Record<string, unknown>;
  const status = str(record["status"]);
  const failed = status !== undefined && FAILED_STATUSES.includes(status);
  switch (item.type) {
    case "commandExecution": {
      const exitCode = num(record["exitCode"]);
      return {
        output: str(record["aggregatedOutput"]) ?? (status === "declined" ? "Declined." : ""),
        isError: failed || (exitCode !== undefined && exitCode !== 0),
      };
    }
    case "fileChange":
      return { output: failed ? `File change ${status}.` : "Applied.", isError: failed };
    case "mcpToolCall": {
      const error = record["error"];
      if (isRecord(error)) return { output: str(error["message"]) ?? "Tool failed.", isError: true };
      const result = record["result"];
      const content = isRecord(result) && Array.isArray(result["content"]) ? result["content"] : [];
      const text = content.flatMap((part) => (isRecord(part) && typeof part["text"] === "string" ? [part["text"]] : [])).join("\n");
      return { output: text, isError: failed };
    }
    case "webSearch":
      return { output: "", isError: failed };
    default:
      return null;
  }
};

/** What Codex appends to the output of a command it stopped for a host that is not on the list. */
const BLOCKED_HOST = /(?:^|\n)Network access to "([^"\n]+)" was blocked: domain is not on the allowlist[^\n]*$/;
/** The exit code Codex gives a command it stopped itself. */
const STOPPED_EXIT_CODE = -1;

/**
 * The host a command was stopped for (Codex 0.150+), or null. Only the last line of a command
 * Codex itself stopped counts, so one that merely prints such a line reports nothing. Older
 * versions refuse the connection without naming the host.
 */
export const blockedHostOfItem = (item: Readonly<Record<string, unknown>>): string | null => {
  if (item["type"] !== "commandExecution" || item["status"] !== "failed" || item["exitCode"] !== STOPPED_EXIT_CODE) return null;
  const host = BLOCKED_HOST.exec((str(item["aggregatedOutput"]) ?? "").trimEnd())?.[1]?.toLowerCase();
  return host !== undefined && isHostName(host) ? host : null;
};

const FIVE_HOURS_MINS = 300;
const WEEK_MINS = 10_080;

/**
 * `windowDurationMins` → a window name. The 5-hour and weekly windows take Claude's names
 * (`five_hour`, `seven_day`) so the usage view and the sidebar chip read them the same way; any
 * other length is `<n>d` / `<n>h` / `<n>m`; the slot name when Codex gives no duration.
 */
export const windowName = (window: RateLimitWindow, slot: "primary" | "secondary"): string => {
  const mins = num(window.windowDurationMins);
  if (mins === undefined || mins <= 0) return `codex_${slot}`;
  if (mins === FIVE_HOURS_MINS) return "five_hour";
  if (mins === WEEK_MINS) return "seven_day";
  if (mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
};

export const rateLimitSignals = (snapshot: RateLimitSnapshot): ReadonlyArray<RateLimitSignal> =>
  (["primary", "secondary"] as const).flatMap((slot) => {
    const window = snapshot[slot];
    if (window === undefined || window === null) return [];
    const used = num(window.usedPercent);
    const resets = num(window.resetsAt);
    return [
      {
        type: "rate-limit" as const,
        window: windowName(window, slot),
        status: used === undefined ? ("unknown" as const) : used >= 100 ? ("rejected" as const) : ("allowed" as const),
        usedPct: used ?? null,
        resetsAt: resets === undefined ? null : new Date(resets * 1000).toISOString(),
      },
    ];
  });

export const turnFailureMessage = (turn: TurnInfo | undefined): string =>
  (turn?.error !== undefined && turn.error !== null ? str(turn.error.message) : undefined) ?? "Codex turn failed";

/**
 * One turn's notifications → events. `feed` returns the events for one notification; `done` is set
 * once `turn/completed` arrived (its outcome in `outcome`).
 */
export class TurnMapper {
  private readonly streamed = new Set<string>();
  private readonly started = new Set<string>();
  private last: TokenUsageBreakdown | null = null;
  /** The model's context window, as Codex reports it beside the usage. */
  private window: number | null = null;
  outcome: { readonly status: "completed" | "interrupted" | "failed"; readonly message: string } | null = null;

  constructor(
    private readonly threadId: string,
    private readonly model: string,
    /** Whether the turn is held to allowed hosts, so its refusals are reported. */
    private readonly limitsHosts = false,
  ) {}

  feed(method: string, params: unknown): ReadonlyArray<AgentEvent> {
    if (!isRecord(params)) return [];
    // Another thread's notification on a shared connection: not this turn's.
    const threadId = str(params["threadId"]);
    if (threadId !== undefined && threadId !== this.threadId) return [];
    switch (method) {
      case "item/agentMessage/delta":
        return this.delta("text-delta", params);
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        return this.delta("reasoning-delta", params);
      case "item/started":
        return this.itemStarted(params["item"]);
      case "item/completed":
        return this.itemCompleted(params["item"]);
      case "thread/tokenUsage/updated": {
        const usage = params["tokenUsage"];
        if (isRecord(usage) && isRecord(usage["last"])) {
          this.last = usage["last"] as TokenUsageBreakdown;
          this.window = num(usage["modelContextWindow"]) ?? this.window;
        }
        return [];
      }
      case "account/rateLimits/updated":
        return isRecord(params["rateLimits"]) ? rateLimitSignals(params["rateLimits"] as RateLimitSnapshot) : [];
      case "turn/completed": {
        const turn = isRecord(params["turn"]) ? (params["turn"] as unknown as TurnInfo) : undefined;
        const status = turn?.status === "interrupted" || turn?.status === "failed" ? turn.status : "completed";
        this.outcome = { status, message: status === "failed" ? turnFailureMessage(turn) : "" };
        return [];
      }
      case "error": {
        const error = params["error"];
        // `willRetry`: Codex retries on its own; the turn is alive (a heartbeat for the watchdog).
        if (params["willRetry"] === true) return [{ type: "heartbeat" }];
        if (isRecord(error) && this.outcome === null) {
          this.outcome = { status: "failed", message: str(error["message"]) ?? "Codex error" };
        }
        return [];
      }
      default:
        return [];
    }
  }

  /** The turn's usage event (Codex reports tokens, no cost); null when it reported none. */
  usage(durationMs: number): AgentEvent | null {
    if (this.last === null) return null;
    const cached = num(this.last.cachedInputTokens) ?? 0;
    const input = num(this.last.inputTokens) ?? 0;
    const output = (num(this.last.outputTokens) ?? 0) + (num(this.last.reasoningOutputTokens) ?? 0);
    return {
      type: "usage",
      inputTokens: input,
      outputTokens: output,
      costUsd: null,
      cacheReadTokens: Math.min(cached, input),
      cacheCreationTokens: 0,
      ...(this.model === "default" ? {} : { model: this.model.slice(0, 100) }),
      durationMs: Math.max(0, Math.round(durationMs)),
      // The last request's prompt and its answer: what the next request starts from.
      ...(this.window === null || this.window <= 0 ? {} : { contextTokens: input + (num(this.last.outputTokens) ?? 0), contextWindow: this.window }),
    };
  }

  private delta(type: "text-delta" | "reasoning-delta", params: Record<string, unknown>): ReadonlyArray<AgentEvent> {
    const partId = str(params["itemId"]);
    const text = str(params["delta"]);
    if (partId === undefined || text === undefined || text === "") return [];
    this.streamed.add(partId);
    return [{ type, partId, text }];
  }

  private itemStarted(raw: unknown): ReadonlyArray<AgentEvent> {
    if (!isRecord(raw) || typeof raw["id"] !== "string" || typeof raw["type"] !== "string") return [];
    const item = raw as ThreadItem;
    const call = toolCallOf(item);
    if (call === null) return [];
    this.started.add(item.id);
    return [{ type: "tool-call", toolCallId: item.id, name: call.name, input: call.input }];
  }

  private itemCompleted(raw: unknown): ReadonlyArray<AgentEvent> {
    if (!isRecord(raw) || typeof raw["id"] !== "string" || typeof raw["type"] !== "string") return [];
    const item = raw as ThreadItem;
    const record = raw;
    if (item.type === "agentMessage" && !this.streamed.has(item.id)) {
      const text = str(record["text"]);
      return text === undefined || text === "" ? [] : [{ type: "text-delta", partId: item.id, text }];
    }
    if (item.type === "reasoning" && !this.streamed.has(item.id)) {
      const summary = Array.isArray(record["summary"]) ? record["summary"].filter((s): s is string => typeof s === "string") : [];
      const text = summary.join("\n");
      return text === "" ? [] : [{ type: "reasoning-delta", partId: item.id, text }];
    }
    const result = toolResultOf(item);
    if (result === null) return [];
    const events: AgentEvent[] = [];
    if (!this.started.has(item.id)) {
      const call = toolCallOf(item);
      if (call !== null) events.push({ type: "tool-call", toolCallId: item.id, name: call.name, input: call.input });
    }
    events.push({ type: "tool-result", toolCallId: item.id, output: result.output, isError: result.isError });
    const blocked = this.limitsHosts ? blockedHostOfItem(record) : null;
    if (blocked !== null) events.push({ type: "network-blocked", hosts: [blocked] });
    return events;
  }
}
