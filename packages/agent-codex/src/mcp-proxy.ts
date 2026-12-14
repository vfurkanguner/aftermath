/*
 * Aftermath's own MCP servers for a Codex turn (the turn's `turnMcpServers`, the project's
 * managed `projectMcpServers`), proxied through the tool bridge instead of handed to Codex: Codex
 * would start and call them itself, with no gate. Here Aftermath starts them (stdio) or dials them
 * (streamable HTTP), lists their tools for the bridge and runs each call the gate allowed, as
 * Claude's `mcp__*` calls go through `canUseTool`. Values may be secrets (env, headers): never
 * logged.
 */
import { spawn } from "node:child_process";
import type { McpConnection, TurnMcpServer } from "@aftermath/contracts";
import { RpcClient, stdioTransport } from "./rpc.js";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "aftermath", version: "1.0.0" };
/** A proxied server that does not answer within this is reported as failed, not waited on. */
export const MCP_CALL_TIMEOUT_MS = 120_000;

export interface ProxiedTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: unknown;
}

/** An MCP `tools/call` result, passed through as the server gave it. */
export interface ProxiedResult {
  readonly content: ReadonlyArray<unknown>;
  readonly isError?: boolean;
}

/** One upstream MCP server the bridge serves under its own name. */
export interface BridgeUpstream {
  readonly name: string;
  readonly listTools: () => Promise<ReadonlyArray<ProxiedTool>>;
  readonly callTool: (tool: string, args: Record<string, unknown>) => Promise<ProxiedResult>;
  readonly close: () => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const withTimeout = <T>(promise: Promise<T>, what: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} did not answer`)), MCP_CALL_TIMEOUT_MS);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });

const toolsOf = (result: unknown): ReadonlyArray<ProxiedTool> => {
  const tools = isRecord(result) && Array.isArray(result["tools"]) ? result["tools"] : [];
  return tools.flatMap((t) =>
    isRecord(t) && typeof t["name"] === "string"
      ? [
          {
            name: t["name"],
            ...(typeof t["description"] === "string" ? { description: t["description"] } : {}),
            inputSchema: t["inputSchema"] ?? { type: "object" },
          },
        ]
      : [],
  );
};

const resultOf = (result: unknown): ProxiedResult =>
  isRecord(result) && Array.isArray(result["content"])
    ? { content: result["content"], ...(result["isError"] === true ? { isError: true } : {}) }
    : { content: [{ type: "text", text: "The tool returned no content." }], isError: true };

/** Spawns a stdio MCP server; `env` is the turn's agent env plus the server's own. */
export interface StdioSpawner {
  (spec: { readonly command: string; readonly args: ReadonlyArray<string>; readonly env: Record<string, string>; readonly cwd: string }): {
    readonly client: RpcClient;
    readonly kill: () => void;
    /** The child's pid (absent for an in-process fake, or a spawn that failed). */
    readonly pid?: number;
    /**
     * Calls `listener` once the process itself has exited (not when its stdio merely closed: a
     * server may close stdout and keep running). Absent (an in-process fake): the client's close
     * stands for it.
     */
    readonly onExit?: (listener: () => void) => void;
  };
}

/**
 * A proxied server's process, as the thread's agent children are (`agent-pids`): recorded at
 * spawn, so a hard-killed server's next boot and a failed card turn's sweep end it too (the
 * server, not the agent, is its parent: no walk down from the agent's pid finds it).
 */
export interface UpstreamChildHooks {
  readonly onSpawned?: (pid: number) => void;
  readonly onExited?: (pid: number) => void;
}

export const defaultStdioSpawner: StdioSpawner = (spec) => {
  const child = spawn(spec.command, [...spec.args], { cwd: spec.cwd, env: spec.env, stdio: ["pipe", "pipe", "ignore"] });
  const exits: Array<(why: string) => void> = [];
  child.on("error", (e) => exits.forEach((l) => l(e.message)));
  child.on("exit", (code, signal) => exits.forEach((l) => l(`MCP server exited (${signal ?? code ?? "?"})`)));
  const client = new RpcClient(stdioTransport(child.stdout, child.stdin, (l) => exits.push(l)));
  let exited = false;
  const exitListeners: Array<() => void> = [];
  child.once("exit", () => {
    exited = true;
    for (const l of exitListeners) l();
  });
  return {
    client,
    kill: () => child.kill("SIGTERM"),
    ...(child.pid === undefined ? {} : { pid: child.pid }),
    onExit: (listener) => {
      if (exited) listener();
      else exitListeners.push(listener);
    },
  };
};

/**
 * A stdio server, started on first use and initialized once. A server that exits (a crash after
 * a good start) is started again by the next call, not left dead for the rest of the session.
 */
export const stdioUpstream = (
  name: string,
  server: { readonly command: string; readonly args: ReadonlyArray<string>; readonly env: Readonly<Record<string, string>> },
  base: { readonly env: Record<string, string>; readonly cwd: string },
  spawner: StdioSpawner = defaultStdioSpawner,
  hooks: UpstreamChildHooks = {},
): BridgeUpstream => {
  let started: Promise<RpcClient> | null = null;
  let kill: (() => void) | null = null;
  const client = (): Promise<RpcClient> => {
    if (started === null) {
      const attempt: Promise<RpcClient> = (async () => {
        const spawned = spawner({ command: server.command, args: server.args, env: { ...base.env, ...server.env }, cwd: base.cwd });
        kill = spawned.kill;
        const pid = spawned.pid;
        if (pid !== undefined) {
          hooks.onSpawned?.(pid);
          // Out of the record only once the process is gone, never on a closed pipe alone.
          const exit = spawned.onExit ?? ((l: () => void) => spawned.client.onClose(() => l()));
          exit(() => hooks.onExited?.(pid));
        }
        spawned.client.onClose(() => {
          // Its connection is gone (exit, closed stdout, a stdin error): this child is ended (a
          // no-op once it exited; a process that outlived its pipes is not left running) and the
          // next call starts a fresh one.
          spawned.kill();
          if (started === attempt) {
            started = null;
            kill = null;
          }
        });
        await withTimeout(
          spawned.client.request("initialize", { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO }),
          `MCP server ${name}`,
        );
        spawned.client.notify("notifications/initialized");
        return spawned.client;
      })();
      started = attempt;
      // A failed start is retried on the next use, not cached; its child (if it still runs) ends.
      attempt.catch(() => {
        if (started === attempt) {
          kill?.();
          started = null;
          kill = null;
        }
      });
    }
    return started;
  };
  return {
    name,
    listTools: async () => toolsOf(await withTimeout((await client()).request("tools/list", {}), `MCP server ${name}`)),
    callTool: async (tool, args) =>
      resultOf(await withTimeout((await client()).request("tools/call", { name: tool, arguments: args }), `MCP server ${name}`)),
    close: () => {
      kill?.();
      kill = null;
      started = null;
    },
  };
};

/** Fetch, injectable for tests. */
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/** A JSON-RPC answer from a streamable-HTTP body: plain JSON, or the `data:` lines of an SSE stream. */
const answerOf = (body: string, contentType: string | null, id: number): unknown => {
  const messages: unknown[] = [];
  if (contentType?.includes("text/event-stream") === true) {
    for (const line of body.split("\n")) {
      if (!line.startsWith("data:")) continue;
      try {
        messages.push(JSON.parse(line.slice(5).trim()));
      } catch {
        // A keep-alive or a partial line: not an answer.
      }
    }
  } else if (body.trim() !== "") {
    const parsed: unknown = JSON.parse(body);
    messages.push(...(Array.isArray(parsed) ? parsed : [parsed]));
  }
  const answer = messages.find((m) => isRecord(m) && m["id"] === id);
  if (!isRecord(answer)) throw new Error("no answer from the MCP server");
  if (isRecord(answer["error"])) throw new Error(typeof answer["error"]["message"] === "string" ? answer["error"]["message"] : "MCP error");
  return answer["result"];
};

/** A streamable-HTTP server (an `http` project server), its session kept across calls. */
export const httpUpstream = (
  name: string,
  server: { readonly url: string; readonly headers: Readonly<Record<string, string>> },
  fetcher: FetchLike = fetch as unknown as FetchLike,
): BridgeUpstream => {
  let sessionId: string | null = null;
  let nextId = 1;
  let initialized: Promise<void> | null = null;
  const post = async (method: string, params: unknown, notify = false): Promise<unknown> => {
    const id = nextId++;
    const res = await withTimeout(
      fetcher(server.url, {
        method: "POST",
        headers: {
          ...server.headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": MCP_PROTOCOL_VERSION,
          ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
        },
        body: JSON.stringify(notify ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id, method, params }),
      }),
      `MCP server ${name}`,
    );
    const session = res.headers.get("mcp-session-id");
    if (session !== null) sessionId = session;
    if (!res.ok) throw new Error(`MCP server ${name}: HTTP ${res.status}`);
    if (notify) return undefined;
    return answerOf(await res.text(), res.headers.get("content-type"), id);
  };
  const ready = (): Promise<void> => {
    if (initialized === null) {
      initialized = (async () => {
        await post("initialize", { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO });
        await post("notifications/initialized", {}, true);
      })();
      initialized.catch(() => {
        initialized = null;
      });
    }
    return initialized;
  };
  return {
    name,
    listTools: async () => {
      await ready();
      return toolsOf(await post("tools/list", {}));
    },
    callTool: async (tool, args) => {
      await ready();
      return resultOf(await post("tools/call", { name: tool, arguments: args }));
    },
    close: () => {
      sessionId = null;
      initialized = null;
    },
  };
};

/**
 * The turn's Aftermath-managed MCP servers as bridge upstreams: the project's (owner chats) and
 * the turn's own, which win over a project server of the same name. A legacy `sse` server is not
 * proxied (it cannot be gated here); its name comes back in `skipped`.
 */
export const aftermathUpstreams = (
  servers: { readonly turn?: Readonly<Record<string, TurnMcpServer>>; readonly project?: Readonly<Record<string, McpConnection>> },
  base: { readonly env: Record<string, string>; readonly cwd: string },
  deps: { readonly spawner?: StdioSpawner; readonly fetcher?: FetchLike; readonly children?: UpstreamChildHooks } = {},
): { readonly upstreams: ReadonlyArray<BridgeUpstream>; readonly skipped: ReadonlyArray<string> } => {
  const byName = new Map<string, BridgeUpstream>();
  const skipped: string[] = [];
  for (const [name, connection] of Object.entries(servers.project ?? {})) {
    if (connection.type === "stdio") byName.set(name, stdioUpstream(name, connection, base, deps.spawner, deps.children));
    else if (connection.type === "http") byName.set(name, httpUpstream(name, connection, deps.fetcher));
    else skipped.push(name);
  }
  for (const [name, server] of Object.entries(servers.turn ?? {})) {
    byName.get(name)?.close();
    byName.set(name, stdioUpstream(name, server, base, deps.spawner, deps.children));
  }
  return { upstreams: [...byName.values()], skipped };
};
