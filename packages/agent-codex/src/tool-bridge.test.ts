import type { AccountContext, ToolAsk, TurnContext, TurnToolServer } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { FakeAppServer } from "./fake-app-server.js";
import { makeCodexAdapter } from "./index.js";
import { startToolBridge } from "./tool-bridge.js";

const calls: Array<Record<string, unknown>> = [];
const board: TurnToolServer = {
  name: "aftermath-board",
  tools: [
    {
      name: "board_list_cards",
      description: "Lists the cards.",
      params: [{ name: "column", description: "A column.", required: false, values: ["todo", "done"] }],
      call: (input) =>
        Effect.sync(() => {
          calls.push({ ...input });
          return { text: `cards in ${String(input["column"] ?? "all")}`, isError: false };
        }),
    },
  ],
};

type Entry = { url: string; http_headers: { Authorization: string } };

const rpc = async (entry: Entry, body: unknown, auth = true) => {
  const res = await fetch(entry.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth ? entry.http_headers : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: res.status === 200 ? ((await res.json()) as { result?: Record<string, unknown>; error?: unknown }) : null };
};

describe("tool bridge: the turn's in-process tools as a loopback MCP server for Codex", () => {
  test("initialize, tools/list, a call the gate allows and one it refuses; no token: 401", async () => {
    let allow = true;
    const bridge = await startToolBridge(
      () => [board],
      async () => (allow ? { allow: true } : { allow: false, message: "The user denied this tool call." }),
    );
    try {
      const entry = bridge.config(["aftermath-board"])["aftermath-board"] as Entry;
      expect(entry.url).toBe(`http://127.0.0.1:${bridge.port}/mcp/aftermath-board`);
      expect((await rpc(entry, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, false)).status).toBe(401);

      const init = await rpc(entry, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
      expect(init.body?.result).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "aftermath-board" } });
      expect((await rpc(entry, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);

      const list = await rpc(entry, { jsonrpc: "2.0", id: 2, method: "tools/list" });
      expect(list.body?.result).toEqual({
        tools: [
          {
            name: "board_list_cards",
            description: "Lists the cards.",
            inputSchema: {
              type: "object",
              properties: { column: { type: "string", enum: ["todo", "done"], description: "A column." } },
              required: [],
            },
          },
        ],
      });

      const ok = await rpc(entry, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "board_list_cards", arguments: { column: "todo" } } });
      expect(ok.body?.result).toEqual({ content: [{ type: "text", text: "cards in todo" }], isError: false });

      allow = false;
      const denied = await rpc(entry, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "board_list_cards", arguments: {} } });
      expect(denied.body?.result).toEqual({ content: [{ type: "text", text: "The user denied this tool call." }], isError: true });
      expect(calls).toEqual([{ column: "todo" }]);
    } finally {
      bridge.close();
    }
  });

  test("the adapter gives Codex the bridge in the thread config and gates each call as mcp__<server>__<tool>", async () => {
    const server = new FakeAppServer();
    const asks: ToolAsk[] = [];
    let entry: Entry | undefined;
    let toolResult: unknown;
    server.on("thread/start", (params) => {
      entry = ((params as { config: { mcp_servers: Record<string, Entry> } }).config.mcp_servers)["aftermath-board"];
      return { thread: { id: "codex-thread-1" } };
    });
    server.on("turn/start", () => {
      setTimeout(async () => {
        const base = { threadId: "codex-thread-1", turnId: "codex-turn-1" };
        server.notify("item/started", { ...base, item: { type: "mcpToolCall", id: "mcp-7", server: "aftermath-board", tool: "board_list_cards", arguments: {} } });
        await new Promise((r) => setTimeout(r, 5));
        toolResult = (await rpc(entry!, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_list_cards", arguments: { column: "done" } } })).body?.result;
        server.notify("turn/completed", { threadId: "codex-thread-1", turn: { id: "codex-turn-1", status: "completed" } });
      }, 5);
      return { turn: { id: "codex-turn-1" } };
    });
    const account: AccountContext = { id: "codex-default", kind: "codex", configDir: null };
    const ctx: TurnContext = {
      threadId: "t1",
      turnId: "turn-a",
      cwd: "/repo",
      model: "default",
      resumeSessionId: null,
      usageBaseline: null,
      input: { text: "hi", attachments: [] },
      approve: (ask) =>
        Effect.sync(() => {
          asks.push(ask);
          return "allow" as const;
        }),
      isOutsideCwd: () => false,
      account,
      sandbox: null,
      agentEnv: {},
      turnToolServers: [board],
    };
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} });
    await Effect.runPromise(Stream.runCollect(adapter.startTurn(ctx)));
    expect(entry?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/aftermath-board$/);
    expect(entry?.http_headers.Authorization).toMatch(/^Bearer /);
    expect(asks).toEqual([{ toolCallId: "mcp-7", toolName: "mcp__aftermath-board__board_list_cards", input: { column: "done" } }]);
    expect(toolResult).toEqual({ content: [{ type: "text", text: "cards in done" }], isError: false });
    adapter.closeAll?.();
  });

  test("a later turn that brings tool servers gets them: a fresh child resumes the thread with the bridge", async () => {
    const server = new FakeAppServer().on("thread/resume", (p) => ({ thread: { id: (p as { threadId: string }).threadId } }));
    const done = () => ({ turn: { id: "codex-turn-1" } });
    server.on("turn/start", () => {
      setTimeout(() => server.notify("turn/completed", { threadId: "codex-thread-1", turn: { id: "codex-turn-1", status: "completed" } }), 5);
      return done();
    });
    const account: AccountContext = { id: "codex-default", kind: "codex", configDir: null };
    const base: TurnContext = {
      threadId: "t1",
      turnId: "turn-a",
      cwd: "/repo",
      model: "default",
      resumeSessionId: null,
      usageBaseline: null,
      input: { text: "hi", attachments: [] },
      approve: () => Effect.succeed("allow" as const),
      isOutsideCwd: () => false,
      account,
      sandbox: null,
      agentEnv: {},
    };
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} });
    await Effect.runPromise(Stream.runCollect(adapter.startTurn(base)));
    expect((server.requests("thread/start")[0]?.params as { config?: unknown }).config).toBeUndefined();
    await Effect.runPromise(
      Stream.runCollect(adapter.startTurn({ ...base, turnId: "turn-b", resumeSessionId: "codex-thread-1", turnToolServers: [board] })),
    );
    expect(server.spawns).toHaveLength(2);
    const resumed = server.requests("thread/resume")[0]?.params as { threadId: string; config: { mcp_servers: Record<string, Entry> } };
    expect(resumed.threadId).toBe("codex-thread-1");
    expect(resumed.config.mcp_servers["aftermath-board"]?.url).toMatch(/\/mcp\/aftermath-board$/);
    adapter.closeAll?.();
  });
});
