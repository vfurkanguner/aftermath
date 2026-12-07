import { McpAppRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { McpApps } from "../mcp-apps/service.js";

/** MCP Apps (spec 2026-12-07): a view's host-mediated requests. Payloads are never logged here. */
export const mcpAppHandlersLayer = McpAppRpcs.toLayer(
  Effect.gen(function* () {
    const apps = yield* McpApps;
    return {
      OpenMcpApp: ({ threadId, toolCallId }) => apps.open(threadId, toolCallId),
      McpAppCallTool: ({ threadId, toolCallId, name, arguments: args }) =>
        Effect.map(apps.callTool(threadId, toolCallId, name, args), (result) => ({ result })),
      McpAppReadResource: ({ threadId, toolCallId, uri }) =>
        Effect.map(apps.readResource(threadId, toolCallId, uri), (result) => ({ result })),
      McpAppMessage: ({ threadId, toolCallId, text }) => apps.message(threadId, toolCallId, text),
      McpAppModelContext: ({ threadId, toolCallId, text }) => apps.modelContext(threadId, toolCallId, text),
    };
  }),
);
