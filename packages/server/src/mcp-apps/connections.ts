import type { McpConnection } from "@aftermath/contracts";

/*
 * MCP Apps: how the host may open its own client to a view's server, as the agent's CLI reported it
 * on the turn that made the view (spec 2026-12-07 §3.3). Server memory only (env and header values
 * may be secrets): never stored, logged or sent to a client. `null`: the CLI's server is one the
 * host cannot dial (a claude.ai connector, an in-process server).
 */

const MAX_ENTRIES = 512;

export interface ConnectionRegistry {
  readonly set: (threadId: string, server: string, connection: McpConnection | null) => void;
  /** `undefined`: nothing known (a restart since); `null`: known not dialable. */
  readonly get: (threadId: string, server: string) => McpConnection | null | undefined;
  readonly forgetThread: (threadId: string) => void;
}

export const makeConnectionRegistry = (): ConnectionRegistry => {
  const byKey = new Map<string, McpConnection | null>();
  const key = (threadId: string, server: string) => `${threadId}\u0000${server}`;
  return {
    set: (threadId, server, connection) => {
      const k = key(threadId, server);
      byKey.delete(k);
      byKey.set(k, connection);
      while (byKey.size > MAX_ENTRIES) {
        const oldest = byKey.keys().next();
        if (oldest.done === true) break;
        byKey.delete(oldest.value);
      }
    },
    get: (threadId, server) => byKey.get(key(threadId, server)),
    forgetThread: (threadId) => {
      for (const k of [...byKey.keys()]) if (k.startsWith(`${threadId}\u0000`)) byKey.delete(k);
    },
  };
};

/** The server process's one registry: the chat engine writes it, the `McpApps` service reads it. */
export const mcpConnections = makeConnectionRegistry();
