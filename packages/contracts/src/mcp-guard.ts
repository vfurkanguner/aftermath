/**
 * Remote final wave I4 (and its closing patch): which MCP calls a remote non-owner's turn (a
 * `forceAsk` turn) may make. Shared by the approval gate and the Claude adapter's force-ask hook,
 * so the two never disagree. Browser-safe: pure functions only.
 */

const MCP_TOOL_PREFIX = "mcp__";
/** The separator between the server and the tool in `mcp__<server>__<tool>`. */
const MCP_NAME_SEPARATOR = "__";
/** The SDK's own tools that read MCP resources; their `server` input names the server. */
export const MCP_RESOURCE_TOOLS: ReadonlyArray<string> = ["ListMcpResourcesTool", "ReadMcpResourceTool"];

/** The SDK's spelling of a server name inside a tool name (anything outside `[A-Za-z0-9_-]` is `_`). */
export const mcpServerSpelling = (server: string): string => server.replace(/[^A-Za-z0-9_-]/g, "_");

const isOwn = (server: string, own: ReadonlyArray<string>): boolean =>
  server !== "" && own.some((name) => name !== "" && mcpServerSpelling(name) === server);

/**
 * True when a non-owner's turn must refuse this call, unasked:
 * - an `mcp__<server>__<tool>` tool unless it is exactly `<own>__<tool>` for one of `own` (Aftermath's
 *   servers on the turn) with no `__` in `<tool>` (Aftermath's own tool names hold none), so a
 *   foreign server named `<own>__x` is never read as `<own>`;
 * - an MCP resource tool (`ListMcpResourcesTool`, `ReadMcpResourceTool`) whose `server` input is not
 *   exactly one of `own` (a list over every server names none: refused).
 * Fails closed: an empty `own` refuses every MCP call.
 */
export const foreignMcpCall = (toolName: string, input: unknown, own: ReadonlyArray<string>): boolean => {
  if (MCP_RESOURCE_TOOLS.includes(toolName)) {
    const server = typeof input === "object" && input !== null ? (input as Record<string, unknown>).server : undefined;
    return typeof server !== "string" || !isOwn(mcpServerSpelling(server), own);
  }
  if (!toolName.startsWith(MCP_TOOL_PREFIX)) return false;
  const rest = toolName.slice(MCP_TOOL_PREFIX.length);
  // Own only when the name is exactly `<own>__<tool>` with no further `__` in the tool part: a
  // server spelled `<own>__x` (tool `mcp__<own>__x__t`) is someone else's.
  return !own.some((name) => {
    const prefix = `${mcpServerSpelling(name)}${MCP_NAME_SEPARATOR}`;
    if (name === "" || !rest.startsWith(prefix)) return false;
    const tool = rest.slice(prefix.length);
    return tool !== "" && !tool.includes(MCP_NAME_SEPARATOR);
  });
};
