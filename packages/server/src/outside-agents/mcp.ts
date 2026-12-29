/*
 * MCP over HTTP as far as tools need it: one JSON-RPC message in, one JSON answer out, nothing
 * kept between two calls (the streamable HTTP transport without its optional stream).
 */

export interface McpTool {
  readonly name: string;
  readonly description: string;
  /** Changes something: hidden from an agent that may only look. */
  readonly writes: boolean;
  readonly params: Readonly<Record<string, { readonly type: "string" | "integer"; readonly description: string; readonly required?: boolean; readonly values?: ReadonlyArray<string> }>>;
}
export interface McpAnswer {
  readonly text: string;
  readonly isError?: boolean;
  /** Not finished: the thread still works, or a step waits for the owner. */
  readonly going?: "work" | "owner";
}

export const MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
const INVALID_REQUEST = -32600;
const NO_METHOD = -32601;
const INVALID_PARAMS = -32602;

const listed = (t: McpTool) => ({
  name: t.name,
  description: t.description,
  annotations: { readOnlyHint: !t.writes, destructiveHint: false, openWorldHint: false },
  inputSchema: {
    type: "object",
    properties: Object.fromEntries(
      Object.entries(t.params).map(([name, p]) => [name, { type: p.type, description: p.description, ...(p.values === undefined ? {} : { enum: p.values }) }]),
    ),
    required: Object.entries(t.params).flatMap(([name, p]) => (p.required === true ? [name] : [])),
  },
});

const record = (v: unknown): Readonly<Record<string, unknown>> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The answer to one message; null when it wants none (a notification, or a client's own answer). */
export const answerMcp = async (
  message: unknown,
  server: {
    readonly version: string;
    readonly instructions: string;
    readonly tools: ReadonlyArray<McpTool>;
    readonly call: (name: string, input: Readonly<Record<string, unknown>>) => Promise<McpAnswer>;
  },
): Promise<object | null> => {
  const { id, method, params } = record(message);
  if (typeof method !== "string") return id === undefined ? { jsonrpc: "2.0", id: null, error: { code: INVALID_REQUEST, message: "Not a request" } } : null;
  if (id === undefined) return null;
  const ok = (result: object) => ({ jsonrpc: "2.0", id, result });
  const failed = (code: number, text: string) => ({ jsonrpc: "2.0", id, error: { code, message: text } });
  switch (method) {
    case "initialize": {
      const asked = record(params).protocolVersion;
      return ok({
        protocolVersion: MCP_VERSIONS.find((v) => v === asked) ?? MCP_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "aftermath", title: "Aftermath", version: server.version },
        instructions: server.instructions,
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: server.tools.map(listed) });
    case "tools/call": {
      const { name, arguments: input } = record(params);
      const tool = server.tools.find((t) => t.name === name);
      if (tool === undefined) return failed(INVALID_PARAMS, "There is no such tool, or it needs more permission from Aftermath's owner.");
      const given = record(input);
      const missing = Object.entries(tool.params).find(([key, p]) => p.required === true && (given[key] === undefined || given[key] === ""));
      const answer = missing === undefined ? await server.call(tool.name, given) : { text: `${missing[0]} is needed: ${missing[1].description}`, isError: true };
      return ok({ content: [{ type: "text", text: answer.text }], ...(answer.isError === true ? { isError: true } : {}) });
    }
    default:
      return failed(NO_METHOD, "Not supported");
  }
};
