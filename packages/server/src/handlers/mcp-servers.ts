import { McpServerRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { McpServersService } from "../mcp-servers/service.js";

/** Settings › MCP servers (host-only: the owner's own window). Payloads are never logged here. */
export const mcpServerHandlersLayer = McpServerRpcs.toLayer(
  Effect.gen(function* () {
    const servers = yield* McpServersService;
    return {
      ListMcpServers: ({ projectId }) => servers.list(projectId),
      SaveMcpServer: ({ projectId, id, server }) => servers.save(projectId, id, server),
      SetMcpServerEnabled: ({ projectId, id, enabled }) => servers.setEnabled(projectId, id, enabled),
      RemoveMcpServer: ({ projectId, id }) => servers.remove(projectId, id),
      PreviewMcpShare: ({ projectId, id }) => servers.previewShare(projectId, id),
      ShareMcpServer: ({ projectId, id, content }) => servers.share(projectId, id, content),
    };
  }),
);
