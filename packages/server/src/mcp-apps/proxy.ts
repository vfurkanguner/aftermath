import { createHash } from "node:crypto";
import { MCP_APP_EXTENSION, MCP_APP_MIME, type McpConnection } from "@aftermath/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

/*
 * MCP Apps (spec 2026-12-07 §3.3): Aftermath's own client to a view's server, so the view's
 * `tools/call` and `resources/read` reach it (the SDK has no public route for a view's calls yet).
 * One client per (cwd, server, connection); an idle one closes after `IDLE_MS`; all close with the
 * server. Callers decide permission first: this only dials.
 */

export const IDLE_MS = 5 * 60_000;
const CONNECT_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 120_000;
const MAX_CLIENTS = 32;
/** What a stdio server inherits from the server's env; its own `env` goes on top. */
const BASE_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "USER", "LOGNAME", "SHELL"] as const;

export interface ProxyTool {
  readonly name: string;
  readonly _meta?: unknown;
}

export interface McpProxy {
  readonly listTools: (cwd: string, server: string, connection: McpConnection) => Promise<ReadonlyArray<ProxyTool>>;
  readonly callTool: (cwd: string, server: string, connection: McpConnection, name: string, args: unknown) => Promise<Record<string, unknown>>;
  readonly readResource: (cwd: string, server: string, connection: McpConnection, uri: string) => Promise<Record<string, unknown>>;
  readonly closeAll: () => Promise<void>;
}

interface Entry {
  readonly client: Promise<Client>;
  timer: ReturnType<typeof setTimeout> | undefined;
}

const keyOf = (cwd: string, server: string, connection: McpConnection): string =>
  createHash("sha256").update(JSON.stringify([cwd, server, connection])).digest("hex");

const baseEnv = (): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const key of BASE_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
};

const timeout = <A>(p: Promise<A>, ms: number, what: string): Promise<A> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    t.unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(`${what} failed`));
      },
    );
  });

const transportsFor = (cwd: string, connection: McpConnection): Array<() => Transport> => {
  if (connection.type === "stdio") {
    return [
      () =>
        new StdioClientTransport({
          command: connection.command,
          args: [...connection.args],
          env: { ...baseEnv(), ...connection.env },
          cwd,
          stderr: "ignore",
        }),
    ];
  }
  const url = new URL(connection.url);
  const requestInit = { headers: { ...connection.headers } };
  const sse = () => new SSEClientTransport(url, { requestInit });
  return connection.type === "sse" ? [sse] : [() => new StreamableHTTPClientTransport(url, { requestInit }), sse];
};

const connect = async (cwd: string, connection: McpConnection): Promise<Client> => {
  let last: unknown;
  for (const make of transportsFor(cwd, connection)) {
    // The host says it renders MCP Apps views (SEP-1865 client capability).
    const client = new Client(
      { name: "aftermath", version: "1" },
      { capabilities: { extensions: { [MCP_APP_EXTENSION]: { mimeTypes: [MCP_APP_MIME] } } } as never },
    );
    try {
      await timeout(client.connect(make()), CONNECT_TIMEOUT_MS, "connect");
      return client;
    } catch (cause) {
      last = cause;
      await client.close().catch(() => undefined);
    }
  }
  throw last instanceof Error ? last : new Error("connect failed");
};

export const makeMcpProxy = (idleMs = IDLE_MS): McpProxy => {
  const clients = new Map<string, Entry>();

  const drop = (key: string): void => {
    const entry = clients.get(key);
    if (entry === undefined) return;
    clients.delete(key);
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    void entry.client.then((c) => c.close()).catch(() => undefined);
  };

  const touch = (key: string, entry: Entry): void => {
    if (entry.timer !== undefined) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => drop(key), idleMs);
    entry.timer.unref?.();
  };

  const clientFor = async (cwd: string, server: string, connection: McpConnection): Promise<Client> => {
    const key = keyOf(cwd, server, connection);
    let entry = clients.get(key);
    if (entry === undefined) {
      while (clients.size >= MAX_CLIENTS) {
        const oldest = clients.keys().next();
        if (oldest.done === true) break;
        drop(oldest.value);
      }
      entry = { client: connect(cwd, connection), timer: undefined };
      clients.set(key, entry);
      const created = entry;
      // A failed connect is never kept: the next call dials again.
      created.client.catch(() => {
        if (clients.get(key) === created) clients.delete(key);
      });
    }
    touch(key, entry);
    const client = await entry.client;
    client.onclose = () => {
      if (clients.get(key) === entry) drop(key);
    };
    return client;
  };

  return {
    listTools: async (cwd, server, connection) => {
      const client = await clientFor(cwd, server, connection);
      const listed = await timeout(client.listTools(), CALL_TIMEOUT_MS, "tools/list");
      return listed.tools as ReadonlyArray<ProxyTool>;
    },
    callTool: async (cwd, server, connection, name, args) => {
      const client = await clientFor(cwd, server, connection);
      const result = await timeout(
        client.callTool({ name, arguments: (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown> }),
        CALL_TIMEOUT_MS,
        "tools/call",
      );
      return result as Record<string, unknown>;
    },
    readResource: async (cwd, server, connection, uri) => {
      const client = await clientFor(cwd, server, connection);
      return (await timeout(client.readResource({ uri }), CALL_TIMEOUT_MS, "resources/read")) as Record<string, unknown>;
    },
    closeAll: async () => {
      for (const key of [...clients.keys()]) drop(key);
    },
  };
};
