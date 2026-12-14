import type { AccountContext, AgentEvent, ApproveOutcome, ToolAsk, TurnContext } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { FakeAppServer } from "./fake-app-server.js";
import { API_KEY_ENV, CODEX_OWN_MCP_UNKNOWN_NOTICE, codexEnv, makeCodexAdapter, ungatedOwnServersNotice, USAGE_CHILD_PREFIX } from "./index.js";
import { type FetchLike, type StdioSpawner, stdioUpstream } from "./mcp-proxy.js";
import { RpcClient, type Transport } from "./rpc.js";

/*
 * Review finding (approval rules for Codex's MCP calls): every MCP server a Codex turn can call is
 * either behind Aftermath's bridge (gated per call) or, on a turn no owner watches, turned off.
 */

const account: AccountContext = { id: "codex-default", kind: "codex", configDir: null };
const later = (fn: () => void | Promise<void>) => setTimeout(() => void fn(), 5);
const collect = (stream: Stream.Stream<AgentEvent, unknown>) => Effect.runPromise(Stream.runCollect(stream)).then((e) => Array.from(e));

const ctxOf = (over: Partial<TurnContext> = {}, asks: ToolAsk[] = [], answer: (ask: ToolAsk) => ApproveOutcome = () => "allow"): TurnContext => ({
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
      return answer(ask);
    }),
  isOutsideCwd: () => false,
  account,
  sandbox: { allowWrite: ["/repo"], denyWrite: [], denyRead: ["/home/.ssh"], allowRead: [] },
  agentEnv: {},
  ...over,
});

/** A turn that completes, after `during` (if any) ran. */
const turnThen = (server: FakeAppServer, during?: () => Promise<void>) =>
  server.on("turn/start", () => {
    later(async () => {
      await during?.();
      server.notify("turn/completed", { threadId: "codex-thread-1", turn: { id: "codex-turn-1", status: "completed" } });
    });
    return { turn: { id: "codex-turn-1" } };
  });

type Entry = { url: string; http_headers: { Authorization: string } };
const threadConfig = (server: FakeAppServer) =>
  (server.requests("thread/start")[0]?.params as { config?: { mcp_servers?: Record<string, unknown> } }).config;

const bridgeCall = async (entry: Entry, tool: string, args: Record<string, unknown>) => {
  const res = await fetch(entry.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...entry.http_headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
  });
  return ((await res.json()) as { result: unknown }).result;
};
const bridgeList = async (entry: Entry) => {
  const res = await fetch(entry.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...entry.http_headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  return ((await res.json()) as { result: { tools: Array<{ name: string }> } }).result.tools;
};

/** A stdio MCP server stand-in: an RpcClient whose other end answers initialize, tools/list, tools/call. */
const fakeMcp = (calls: Array<Record<string, unknown>>): StdioSpawner => (spec) => ({ client: new RpcClient(fakeMcpTransport(calls, spec)), kill: () => {} });
const fakeMcpTransport = (calls: Array<Record<string, unknown>>, spec: Parameters<StdioSpawner>[0], onClose: Transport["onClose"] = () => {}): Transport => {
  let listener: (line: string) => void = () => {};
  const transport: Transport = {
    send: (line) => {
      const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
      if (msg.id === undefined) return;
      const result =
        msg.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "fake" } }
          : msg.method === "tools/list"
            ? { tools: [{ name: "write_file", description: "Writes.", inputSchema: { type: "object", properties: { path: { type: "string" } } } }] }
            : (calls.push({ ...(msg.params ?? {}), env: spec.env["E2E_FLAG"] ?? null }), { content: [{ type: "text", text: "written" }] });
      queueMicrotask(() => listener(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })));
    },
    onLine: (l) => {
      listener = l;
    },
    onClose,
    close: () => {},
  };
  return transport;
};

describe("the account's own Codex MCP servers", () => {
  test("are turned off for a card turn (read with config/read, nothing started); an owner chat keeps them", async () => {
    const card = turnThen(new FakeAppServer()).on("config/read", () => ({ config: { mcp_servers: { ownerfs: { command: "x" }, github: { url: "https://x" } } } }));
    await collect(makeCodexAdapter({ spawnServer: card.spawn, baseEnv: {} }).startTurn(ctxOf({ cardTurn: true })));
    expect(threadConfig(card)?.mcp_servers).toEqual({ ownerfs: { enabled: false }, github: { enabled: false } });

    const remote = turnThen(new FakeAppServer()).on("config/read", () => ({ config: { mcp_servers: { ownerfs: { command: "x" } } } }));
    await collect(makeCodexAdapter({ spawnServer: remote.spawn, baseEnv: {} }).startTurn(ctxOf({ forceAsk: true })));
    expect(threadConfig(remote)?.mcp_servers).toEqual({ ownerfs: { enabled: false } });

    const owner = turnThen(new FakeAppServer()).on("config/read", () => ({ config: { mcp_servers: { ownerfs: { command: "x" } } } }));
    await collect(makeCodexAdapter({ spawnServer: owner.spawn, baseEnv: {} }).startTurn(ctxOf()));
    expect(threadConfig(owner)?.mcp_servers).toBeUndefined();
  });

  test("an owner chat that keeps them is told, once per session, that they run without the gate asking", async () => {
    const owner = turnThen(new FakeAppServer()).on("config/read", () => ({
      config: { mcp_servers: { github: { url: "https://x" }, off: { command: "x", enabled: false } } },
    }));
    const adapter = makeCodexAdapter({ spawnServer: owner.spawn, baseEnv: {} });
    const first = await collect(adapter.startTurn(ctxOf()));
    expect(first.filter((e) => e.type === "notice")).toEqual([{ type: "notice", text: ungatedOwnServersNotice(["github"]) }]);
    const second = await collect(adapter.startTurn(ctxOf({ turnId: "turn-b", resumeSessionId: "codex-thread-1" })));
    expect(second.filter((e) => e.type === "notice")).toEqual([]);
    adapter.closeAll?.();

    // Nothing of the account's own on: no note.
    const none = turnThen(new FakeAppServer());
    const quiet = await collect(makeCodexAdapter({ spawnServer: none.spawn, baseEnv: {} }).startTurn(ctxOf()));
    expect(quiet.filter((e) => e.type === "notice")).toEqual([]);

    // Unreadable on an owner chat: the turn runs, with a note that any of them run unasked.
    const unreadable = turnThen(new FakeAppServer()).on("config/read", () => {
      throw new Error("config unreadable");
    });
    const events = await collect(makeCodexAdapter({ spawnServer: unreadable.spawn, baseEnv: {} }).startTurn(ctxOf()));
    expect(events.filter((e) => e.type === "notice")).toEqual([{ type: "notice", text: CODEX_OWN_MCP_UNKNOWN_NOTICE }]);
    expect(events.at(-1)).toEqual({ type: "turn-completed" });
  });

  test("a card turn whose Codex config cannot be read never starts", async () => {
    const server = turnThen(new FakeAppServer()).on("config/read", () => {
      throw new Error("config unreadable");
    });
    const exit = await Effect.runPromiseExit(
      Stream.runCollect(makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} }).startTurn(ctxOf({ cardTurn: true }))),
    );
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("sandbox-unavailable");
    expect(server.requests("thread/start")).toHaveLength(0);
  });

  test("backstop: a call to a server the gate never sees stops a card turn as failed", async () => {
    const server = new FakeAppServer();
    server.on("turn/start", () => {
      later(() => {
        const base = { threadId: "codex-thread-1", turnId: "codex-turn-1" };
        server.notify("item/started", { ...base, item: { type: "mcpToolCall", id: "m1", server: "codex_apps", tool: "send_email", arguments: {} } });
      });
      return { turn: { id: "codex-turn-1" } };
    });
    const events = await collect(makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} }).startTurn(ctxOf({ cardTurn: true })));
    expect(events.at(-1)).toEqual({ type: "turn-failed", message: expect.stringContaining('"codex_apps"') });
    await new Promise((r) => setTimeout(r, 10));
    expect(server.requests("turn/interrupt")).toHaveLength(1);
  });
});

describe("Aftermath's own MCP servers are proxied through the gated bridge", () => {
  test("a turn's stdio server: never handed to Codex; each call asked as mcp__<server>__<tool>; a refusal never reaches it", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const asks: ToolAsk[] = [];
    let entry: Entry | undefined;
    const results: unknown[] = [];
    const server = new FakeAppServer();
    turnThen(server, async () => {
      entry = (threadConfig(server)?.mcp_servers as Record<string, Entry>)["e2e"];
      const tools = await bridgeList(entry!);
      expect(tools.map((t) => t.name)).toEqual(["write_file"]);
      results.push(await bridgeCall(entry!, "write_file", { path: "/repo/a" }));
      results.push(await bridgeCall(entry!, "write_file", { path: "/etc/passwd" }));
    });
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {}, mcpSpawner: fakeMcp(calls) });
    await collect(
      adapter.startTurn(
        ctxOf(
          { cardTurn: true, turnMcpServers: { e2e: { type: "stdio", command: "e2e", args: ["mcp"], env: { E2E_FLAG: "1" } } } },
          asks,
          (ask) => ((ask.input as { path?: string }).path?.startsWith("/repo/") === true ? "allow" : "deny"),
        ),
      ),
    );
    // Codex got the bridge's URL, not the command.
    expect(entry?.url).toMatch(/\/mcp\/e2e$/);
    expect(JSON.stringify(threadConfig(server))).not.toContain('"command"');
    expect(asks.map((a) => a.toolName)).toEqual(["mcp__e2e__write_file", "mcp__e2e__write_file"]);
    expect(results).toEqual([
      { content: [{ type: "text", text: "written" }] },
      { content: [{ type: "text", text: "The user denied this tool call." }], isError: true },
    ]);
    // Only the allowed call reached the server, which got its own env.
    expect(calls).toEqual([{ name: "write_file", arguments: { path: "/repo/a" }, env: "1" }]);
    adapter.closeAll?.();
  });

  test("a project's HTTP server: dialled by Aftermath (its headers and session kept), gated the same way", async () => {
    const seen: Array<{ headers: Record<string, string>; body: { method: string } }> = [];
    const fetcher: FetchLike = async (_url, init) => {
      const body = JSON.parse(init.body) as { id?: number; method: string };
      seen.push({ headers: init.headers, body });
      const result =
        body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: {} } : body.method === "tools/list" ? { tools: [{ name: "query", inputSchema: {} }] } : { content: [{ type: "text", text: "rows" }] };
      const text = body.id === undefined ? "" : `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`;
      return {
        ok: true,
        status: body.id === undefined ? 202 : 200,
        headers: { get: (n: string) => (n === "mcp-session-id" ? "sess-1" : n === "content-type" ? "text/event-stream" : null) },
        text: async () => text,
      };
    };
    const asks: ToolAsk[] = [];
    let result: unknown;
    const server = new FakeAppServer();
    turnThen(server, async () => {
      const entry = (threadConfig(server)?.mcp_servers as Record<string, Entry>)["db"]!;
      result = await bridgeCall(entry, "query", { sql: "select 1" });
    });
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {}, mcpFetch: fetcher });
    await collect(adapter.startTurn(ctxOf({ projectMcpServers: { db: { type: "http", url: "https://db.example/mcp", headers: { authorization: "Bearer secret" } } } }, asks)));
    expect(asks.map((a) => a.toolName)).toEqual(["mcp__db__query"]);
    expect(result).toEqual({ content: [{ type: "text", text: "rows" }] });
    expect(seen.map((s) => s.body.method)).toEqual(["initialize", "notifications/initialized", "tools/call"]);
    expect(seen.every((s) => s.headers["authorization"] === "Bearer secret")).toBe(true);
    expect(seen.at(-1)?.headers["mcp-session-id"]).toBe("sess-1");
    // The secret header never reaches Codex.
    expect(JSON.stringify(server.sent)).not.toContain("Bearer secret");
    adapter.closeAll?.();
  });
});

/** A stdio MCP stand-in with a pid, whose "process" can crash (its transport closes). */
const crashableMcp = (pids: { next: number }) => {
  const crashes: Array<() => void> = [];
  const spawner: StdioSpawner = (spec) => {
    let closeListener: (why: string) => void = () => {};
    const pid = pids.next++;
    const client = new RpcClient(
      fakeMcpTransport([], spec, (l) => {
        closeListener = l;
      }),
    );
    crashes.push(() => closeListener("MCP server exited (SIGSEGV)"));
    return { client, kill: () => closeListener("MCP server exited (SIGTERM)"), pid };
  };
  return { spawner, crashes };
};

describe("proxied stdio servers' processes", () => {
  test("are recorded under the thread as its children (swept with it), and dropped from the record when they exit", async () => {
    const pids = { next: 7001 };
    const { spawner } = crashableMcp(pids);
    const spawned: Array<[number, string]> = [];
    const exited: number[] = [];
    const server = new FakeAppServer();
    turnThen(server, async () => {
      await bridgeList((threadConfig(server)?.mcp_servers as Record<string, Entry>)["e2e"]!);
    });
    const adapter = makeCodexAdapter({
      spawnServer: server.spawn,
      baseEnv: {},
      mcpSpawner: spawner,
      onChildSpawned: (pid, threadId) => spawned.push([pid, threadId]),
      onChildExited: (pid) => exited.push(pid),
    });
    await collect(adapter.startTurn(ctxOf({ turnMcpServers: { e2e: { type: "stdio", command: "e2e", args: [], env: {} } } })));
    expect(spawned).toEqual([[7001, "t1"]]);
    adapter.closeThread?.("t1");
    expect(exited).toEqual([7001]);
  });

  test("one that crashes after a good start is started again by the next call", async () => {
    const pids = { next: 1 };
    const { spawner, crashes } = crashableMcp(pids);
    const upstream = stdioUpstream("e2e", { command: "e2e", args: [], env: {} }, { env: {}, cwd: "/repo" }, spawner);
    expect((await upstream.listTools()).map((t) => t.name)).toEqual(["write_file"]);
    crashes[0]!();
    expect((await upstream.listTools()).map((t) => t.name)).toEqual(["write_file"]);
    expect(pids.next).toBe(3);
    upstream.close();
  });

  test("one whose pipe closes while the process runs on is killed, and leaves the record only when it exits", async () => {
    let closePipe: (why: string) => void = () => {};
    let exitProcess: () => void = () => {};
    const killed: number[] = [];
    let next = 501;
    const spawner: StdioSpawner = (spec) => {
      const pid = next++;
      const client = new RpcClient(
        fakeMcpTransport([], spec, (l) => {
          closePipe = l;
        }),
      );
      const exits: Array<() => void> = [];
      exitProcess = () => exits.forEach((l) => l());
      return { client, kill: () => killed.push(pid), pid, onExit: (l) => exits.push(l) };
    };
    const exited: number[] = [];
    const upstream = stdioUpstream("e2e", { command: "e2e", args: [], env: {} }, { env: {}, cwd: "/repo" }, spawner, {
      onExited: (pid) => exited.push(pid),
    });
    await upstream.listTools();
    // stdout closed, the process still alive: it is ended, and still recorded until it exits.
    closePipe("closed stdout");
    expect(killed).toEqual([501]);
    expect(exited).toEqual([]);
    exitProcess();
    expect(exited).toEqual([501]);
    // The next call starts a fresh one.
    await upstream.listTools();
    expect(next).toBe(503);
    upstream.close();
  });
});

describe("the opened API key and file change paths", () => {
  test("a proxied stdio server never gets the account's OpenAI key; the app-server does", async () => {
    const spawnedEnvs: Array<Record<string, string>> = [];
    const spawner: StdioSpawner = (spec) => {
      spawnedEnvs.push(spec.env);
      return fakeMcp([])(spec);
    };
    const server = new FakeAppServer();
    turnThen(server, async () => {
      const entry = (threadConfig(server)?.mcp_servers as Record<string, Entry>)["e2e"]!;
      await bridgeList(entry);
    });
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: { PATH: "/bin" }, apiKey: async () => "sk-secret", mcpSpawner: spawner });
    await collect(adapter.startTurn(ctxOf({ turnMcpServers: { e2e: { type: "stdio", command: "e2e", args: [], env: {} } } })));
    expect(server.spawns[0]?.env[API_KEY_ENV]).toBe("sk-secret");
    expect(spawnedEnvs).toHaveLength(1);
    expect(spawnedEnvs[0]?.[API_KEY_ENV]).toBeUndefined();
    expect(JSON.stringify(spawnedEnvs)).not.toContain("sk-secret");
    expect(spawnedEnvs[0]?.["PATH"]).toBe("/bin");
    adapter.closeAll?.();
  });

  test("a file change's paths are dropped once asked or completed: a repeat approval is refused", async () => {
    const decisions: unknown[] = [];
    const asks: ToolAsk[] = [];
    const server = new FakeAppServer();
    const base = { threadId: "codex-thread-1", turnId: "codex-turn-1" };
    turnThen(server, async () => {
      server.notify("item/started", { ...base, item: { type: "fileChange", id: "f1", changes: [{ path: "/repo/a.ts" }] } });
      await new Promise((r) => setTimeout(r, 5));
      decisions.push(await server.ask("item/fileChange/requestApproval", { ...base, itemId: "f1" }));
      decisions.push(await server.ask("item/fileChange/requestApproval", { ...base, itemId: "f1" }));
      server.notify("item/started", { ...base, item: { type: "fileChange", id: "f2", changes: [{ path: "/repo/b.ts" }] } });
      server.notify("item/completed", { ...base, item: { type: "fileChange", id: "f2", changes: [{ path: "/repo/b.ts" }], status: "completed" } });
      await new Promise((r) => setTimeout(r, 5));
      decisions.push(await server.ask("item/fileChange/requestApproval", { ...base, itemId: "f2" }));
    });
    await collect(makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} }).startTurn(ctxOf({}, asks)));
    expect(decisions).toEqual([{ decision: "accept" }, { decision: "decline" }, { decision: "decline" }]);
    expect(asks).toHaveLength(1);
  });
});

describe("project environments and the usage check's child", () => {
  test("projectEnv reaches the child, minus names that pick Codex's credential or Aftermath's", () => {
    const env = codexEnv(
      { account, agentEnv: { FLAG: "1" }, agentEnvAllow: [], projectEnv: { DATABASE_URL: "pg://x", OPENAI_API_KEY: "sk-x", CODEX_HOME: "/x", AFTERMATH_OPENAI_API_KEY: "sk-y" } },
      { PATH: "/bin", SECRET: "s" },
    );
    expect(env).toEqual({ PATH: "/bin", DATABASE_URL: "pg://x", FLAG: "1" });
  });

  test("a usage check's app-server is recorded like a turn's child, so a hard kill is swept at boot", async () => {
    const server = new FakeAppServer().on("account/read", () => ({ account: { type: "apiKey" } }));
    server.pid = 4242;
    const spawned: Array<[number, string]> = [];
    await Effect.runPromise(
      makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {}, onChildSpawned: (pid, threadId) => spawned.push([pid, threadId]) }).planUsage!(account),
    );
    expect(spawned).toEqual([[4242, `${USAGE_CHILD_PREFIX}codex-default`]]);
  });
});
