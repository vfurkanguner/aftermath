import {
  type AgentEvent,
  boundResult,
  cleanCsp,
  connectionOf,
  MCP_APP_HTML_MAX_BYTES,
  MCP_APP_MIME,
  type McpAppResultSignal,
  type McpAppViewSignal,
  normaliseMcpName,
  splitMcpToolName,
  uiOf,
} from "@aftermath/contracts";
import type { McpServerStatus, SDKMessage } from "@anthropic-ai/claude-agent-sdk";

/*
 * MCP Apps (spec 2026-12-07-mcp-apps-design §3.2): per session, which MCP tools have a `ui://` view
 * (`mcpServerStatus()`), the view read while its tool runs (`readMcpResource`), and the tool's result
 * as the view gets it. A failure anywhere leaves the plain tool row: never the turn's failure.
 */

/** The two `Query` methods this needs (absent on a replayed query). */
export interface AppQuery {
  readonly mcpServerStatus?: () => Promise<McpServerStatus[]>;
  readonly readMcpResource?: (
    serverName: string,
    uri: string,
  ) => Promise<{ contents: ReadonlyArray<{ uri: string; mimeType?: string; text?: string; blob?: string; _meta?: Record<string, unknown> }> }>;
}

const READ_TIMEOUT_MS = 10_000;
/** A status read is retried for a missing tool at most this often (servers connect late). */
const STATUS_RETRY_MS = 2_000;

interface ToolEntry {
  readonly server: string;
  readonly tool: string;
  readonly resourceUri: string;
  readonly description: string;
  readonly config: unknown;
}

const withTimeout = <A>(p: Promise<A>, ms: number): Promise<A> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    t.unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error("failed"));
      },
    );
  });

const log = (what: string, cause: unknown): void => {
  const name = cause instanceof Error ? cause.message.slice(0, 40) : typeof cause;
  console.error(`[server] agent claude: mcp app ${what} (${name})`);
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The `tool_use_result` of a user frame as a `CallToolResult`, when it is one. */
const mcpResultOf = (raw: unknown): Record<string, unknown> | null =>
  isRecord(raw) && (Array.isArray(raw["content"]) || isRecord(raw["structuredContent"])) ? raw : null;

export interface AppTracker {
  /**
   * `out` (one frame's events) with the view signal after each view-bearing `tool-call` and the
   * result signal before that call's `tool-result`. Resolves `out` itself when nothing applies.
   */
  readonly expand: (out: ReadonlyArray<AgentEvent>, msg: SDKMessage) => Promise<ReadonlyArray<AgentEvent>>;
  /**
   * The part of `expand` that waits on nothing: `out` with the result signals in place. The tool
   * row goes to the chat at once; the views (`views`) follow it.
   */
  readonly immediate: (out: ReadonlyArray<AgentEvent>, msg: SDKMessage) => ReadonlyArray<AgentEvent>;
  /** The views of `out`'s view-bearing calls, read now (status, then the resource). */
  readonly views: (out: ReadonlyArray<AgentEvent>) => Promise<ReadonlyArray<AgentEvent>>;
  /** Whether `out` holds anything `expand` would act on (the fast path skips the promise). */
  readonly concerns: (out: ReadonlyArray<{ readonly type: string; readonly name?: string; readonly toolCallId?: string }>) => boolean;
}

export const makeAppTracker = (query: () => AppQuery): AppTracker => {
  /** `mcp__<server>__<tool>` (normalised) → its view, from the last status read. */
  let catalog = new Map<string, ToolEntry>();
  /** Every `mcp__<server>__<tool>` the last status read listed, view or not. */
  let known = new Set<string>();
  let readAt = 0;
  let reading: Promise<void> | undefined;
  const viewed = new Set<string>();

  const refresh = (): Promise<void> => {
    if (reading !== undefined) return reading;
    const q = query();
    if (typeof q.mcpServerStatus !== "function") return Promise.resolve();
    const status = q.mcpServerStatus.bind(q);
    reading = withTimeout(status(), READ_TIMEOUT_MS)
      .then((servers) => {
        const next = new Map<string, ToolEntry>();
        const listed = new Set<string>();
        for (const server of servers) {
          if (server.status !== "connected") continue;
          for (const tool of server.tools ?? []) {
            listed.add(`mcp__${normaliseMcpName(server.name)}__${tool.name}`);
            const ui = uiOf(tool._meta);
            if (ui === null) continue;
            next.set(`mcp__${normaliseMcpName(server.name)}__${tool.name}`, {
              server: server.name,
              tool: tool.name,
              resourceUri: ui.resourceUri,
              description: tool.description ?? "",
              config: server.config,
            });
          }
        }
        catalog = next;
        known = listed;
      })
      .catch((cause: unknown) => log("status not read", cause))
      .finally(() => {
        readAt = Date.now();
        reading = undefined;
      });
    return reading;
  };

  const entryFor = async (name: string): Promise<ToolEntry | undefined> => {
    // Read again only for a tool the last read did not list at all (its server connected late):
    // a plain tool it listed has no view, and asking again on every call would stall the stream.
    if (readAt === 0 || (!known.has(name) && Date.now() - readAt > STATUS_RETRY_MS)) await refresh();
    return catalog.get(name);
  };

  const viewOf = async (toolCallId: string, name: string): Promise<McpAppViewSignal | null> => {
    const entry = await entryFor(name);
    if (entry === undefined) return null;
    const q = query();
    if (typeof q.readMcpResource !== "function") return null;
    try {
      const read = await withTimeout(q.readMcpResource.call(q, entry.server, entry.resourceUri), READ_TIMEOUT_MS);
      const item = read.contents.find((c) => (c.mimeType ?? "").toLowerCase().replace(/\s/g, "") === MCP_APP_MIME) ?? read.contents[0];
      if (item === undefined) return null;
      const html = typeof item.text === "string" ? item.text : typeof item.blob === "string" ? Buffer.from(item.blob, "base64").toString("utf8") : null;
      if (html === null || Buffer.byteLength(html, "utf8") > MCP_APP_HTML_MAX_BYTES) return null;
      const ui = isRecord(item._meta) && isRecord(item._meta["ui"]) ? item._meta["ui"] : {};
      viewed.add(toolCallId);
      return {
        type: "mcp-app-view",
        toolCallId,
        server: entry.server,
        tool: entry.tool,
        resourceUri: entry.resourceUri,
        html,
        csp: cleanCsp(ui["csp"]),
        prefersBorder: ui["prefersBorder"] !== false,
        toolDescription: entry.description.slice(0, 2_000),
        connection: connectionOf(entry.config),
      };
    } catch (cause) {
      log("resource not read", cause);
      return null;
    }
  };

  const resultOf = (toolCallId: string, msg: SDKMessage): McpAppResultSignal | null => {
    if (msg.type !== "user" || !Array.isArray(msg.message.content)) return null;
    const blocks = msg.message.content.filter((b) => typeof b === "object" && b.type === "tool_result");
    const block = blocks.find((b) => b.type === "tool_result" && b.tool_use_id === toolCallId);
    if (block === undefined || block.type !== "tool_result") return null;
    // `tool_use_result` is the whole frame's: only when this is its one result.
    const structured = blocks.length === 1 ? mcpResultOf(msg.tool_use_result) : null;
    const content = typeof block.content === "string" ? [{ type: "text", text: block.content }] : (block.content ?? []);
    const result = structured ?? { content, isError: block.is_error === true };
    return { type: "mcp-app-result", toolCallId, result: boundResult({ ...result, isError: block.is_error === true || result["isError"] === true }) };
  };

  function immediate(out: ReadonlyArray<AgentEvent>, msg: SDKMessage): ReadonlyArray<AgentEvent> {
    const next: AgentEvent[] = [];
    for (const event of out) {
      if (event.type === "tool-result" && viewed.has(event.toolCallId)) {
        const result = resultOf(event.toolCallId, msg);
        if (result !== null) next.push(result);
        viewed.delete(event.toolCallId);
      }
      next.push(event);
    }
    return next;
  }

  async function views(out: ReadonlyArray<AgentEvent>): Promise<ReadonlyArray<AgentEvent>> {
    const found: AgentEvent[] = [];
    for (const event of out) {
      if (event.type !== "tool-call" || splitMcpToolName(event.name) === null) continue;
      const view = await viewOf(event.toolCallId, event.name);
      if (view !== null) found.push(view);
    }
    return found;
  }

  return {
    concerns: (out) =>
      out.some(
        (e) =>
          (e.type === "tool-call" && typeof e.name === "string" && splitMcpToolName(e.name) !== null) ||
          (e.type === "tool-result" && e.toolCallId !== undefined && viewed.has(e.toolCallId)),
      ),
    immediate,
    views,
    expand: async (out, msg) => [...immediate(out, msg), ...(await views(out))],
  };
};
