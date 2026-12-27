import type { AccountContext, AgentEvent, ApproveOutcome, ToolAsk, TurnContext } from "@aftermath/contracts";
import { AgentError } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { type AcpAdapterOptions, type AcpAgentSpec, makeAcpAdapter } from "./adapter.js";
import { type FakeAgent, type FakeAgentOptions, fakeAcpAgent } from "./fake-agent.js";

const account: AccountContext = { id: "acc-1", kind: "antigravity", configDir: null } as unknown as AccountContext;

const ctxOf = (over: Partial<TurnContext> = {}, asks: ToolAsk[] = [], answer: ApproveOutcome = "allow"): TurnContext => ({
  threadId: "t1",
  turnId: "turn-a",
  cwd: "/repo",
  model: "default",
  resumeSessionId: null,
  usageBaseline: null,
  input: { text: "hello", attachments: [] },
  approve: (ask) =>
    Effect.sync(() => {
      asks.push(ask);
      return answer;
    }),
  isOutsideCwd: () => false,
  account,
  sandbox: null,
  agentEnv: {},
  ...over,
});

const spec = (over: Partial<AcpAgentSpec> = {}): AcpAgentSpec => ({
  info: { id: "antigravity", label: "Fake", models: [{ id: "default", label: "Default" }], scripted: false } as unknown as AcpAgentSpec["info"],
  accountRecipe: { env: () => ({}), authArgv: () => null, sharedEntries: [] },
  command: "fake",
  args: ["acp"],
  missingMessage: "missing",
  signInMessage: "Sign in first",
  env: async () => ({ PATH: "/bin" }),
  upstreamEnv: () => ({ PATH: "/bin" }),
  authMethod: async () => null,
  modeFor: (ctx) => (ctx.planMode === true ? "plan" : "default"),
  ...over,
});

const collect = (stream: Stream.Stream<AgentEvent, unknown>) =>
  Effect.runPromise(Stream.runCollect(stream)).then((events) => Array.from(events));

const setup = (opts: FakeAgentOptions, over: Partial<AcpAgentSpec> = {}, extra: Partial<AcpAdapterOptions> = {}) => {
  const agents: FakeAgent[] = [];
  const spawned: Array<{ file: string; args: ReadonlyArray<string>; env: Readonly<Record<string, string>> }> = [];
  const adapter = makeAcpAdapter(spec(over), {
    ...extra,
    version: "9.9.9",
    spawnAgent: (req) => {
      spawned.push(req);
      const agent = fakeAcpAgent(opts);
      agents.push(agent);
      return { transport: agent.transport };
    },
  });
  return { adapter, agents, spawned };
};

const text = (t: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } });

describe("generic ACP adapter against a fake ACP agent", () => {
  test("initializes as aftermath with no fs or terminal, opens a session, streams a turn", async () => {
    const { adapter, agents } = setup({
      prompts: [
        {
          steps: [
            { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } } },
            { update: text("Hi ") },
            { update: text("there") },
            { update: { sessionUpdate: "tool_call", toolCallId: "c1", title: "ls", kind: "execute", status: "pending", rawInput: { command: "ls" } } },
            { update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", content: [{ type: "content", content: { type: "text", text: "a\nb" } }] } },
          ],
          usage: { inputTokens: 100, outputTokens: 10, thoughtTokens: 5, cachedReadTokens: 40 },
        },
      ],
    });
    const events = await collect(adapter.startTurn(ctxOf()));
    const agent = agents[0]!;
    expect(agent.received[0]).toEqual({
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "aftermath", title: "Aftermath", version: "9.9.9" },
      },
    });
    expect(agent.received.find((r) => r.method === "session/new")?.params).toEqual({ cwd: "/repo", mcpServers: [] });
    expect(events).toEqual([
      { type: "session", sessionId: "sess-1" },
      { type: "reasoning-delta", partId: "turn-a-1", text: "hmm" },
      { type: "text-delta", partId: "turn-a-2", text: "Hi " },
      { type: "text-delta", partId: "turn-a-2", text: "there" },
      { type: "tool-call", toolCallId: "c1", name: "Bash", input: { command: "ls", description: "ls" } },
      { type: "tool-result", toolCallId: "c1", output: "a\nb", isError: false },
      expect.objectContaining({ type: "usage", inputTokens: 100, outputTokens: 15, cacheReadTokens: 40, costUsd: null }),
      { type: "turn-completed" },
    ]);
  });

  test("a permission request goes to the gate as Claude's tool and selects allow_once only", async () => {
    const asks: ToolAsk[] = [];
    const { adapter, agents } = setup({
      prompts: [
        {
          steps: [
            { permission: { toolCall: { toolCallId: "e1", title: "Edit two", kind: "edit", locations: [{ path: "/repo/a.ts" }, { path: "/repo/b.ts" }] } } },
            { permission: { toolCall: { toolCallId: "x1", title: "rm -rf build", kind: "execute", rawInput: { command: "rm -rf build" } } } },
          ],
        },
      ],
    });
    await collect(adapter.startTurn(ctxOf({}, asks, "allow")));
    expect(asks.map((a) => [a.toolCallId, a.toolName, (a.input as Record<string, unknown>)["file_path"] ?? (a.input as Record<string, unknown>)["command"]])).toEqual([
      ["e1", "Edit", "/repo/a.ts"],
      ["e1#1", "Edit", "/repo/b.ts"],
      ["x1", "Bash", "rm -rf build"],
    ]);
    expect(agents[0]!.decisions).toEqual(["allow-once", "allow-once"]);
  });

  test("a denied ask rejects; a file change naming no file is refused unasked", async () => {
    const asks: ToolAsk[] = [];
    const { adapter, agents } = setup({
      prompts: [
        {
          steps: [
            { permission: { toolCall: { toolCallId: "x1", kind: "execute", rawInput: { command: "curl x" } } } },
            { permission: { toolCall: { toolCallId: "e1", kind: "edit" } } },
          ],
        },
      ],
    });
    await collect(adapter.startTurn(ctxOf({}, asks, "deny")));
    expect(asks.map((a) => a.toolCallId)).toEqual(["x1"]);
    expect(agents[0]!.decisions).toEqual(["reject-once", "reject-once"]);
  });

  test("an agent offering only allow_always is refused (never a standing allow)", async () => {
    const { adapter, agents } = setup({
      prompts: [{ steps: [{ permission: { toolCall: { toolCallId: "x1", kind: "execute" }, options: [{ optionId: "always", kind: "allow_always" }] } }] }],
    });
    await collect(adapter.startTurn(ctxOf()));
    expect(agents[0]!.decisions).toEqual(["cancelled"]);
  });

  test("plan mode: the plan mode is set and writes are refused without asking", async () => {
    const asks: ToolAsk[] = [];
    const { adapter, agents } = setup({
      modes: ["default", "plan"],
      prompts: [
        {
          steps: [
            { permission: { toolCall: { toolCallId: "r1", kind: "read", locations: [{ path: "/repo/a.ts" }] } } },
            { permission: { toolCall: { toolCallId: "x1", kind: "execute", rawInput: { command: "make" } } } },
          ],
        },
      ],
    });
    await collect(adapter.startTurn(ctxOf({ planMode: true }, asks)));
    expect(agents[0]!.received.find((r) => r.method === "session/set_mode")?.params).toEqual({ sessionId: "sess-1", modeId: "plan" });
    expect(asks.map((a) => a.toolName)).toEqual(["Read"]);
    expect(agents[0]!.decisions).toEqual(["allow-once", "reject-once"]);
  });

  test("a call of no known kind is told to the chat with its title beside its arguments", async () => {
    const steps = [
      { update: { sessionUpdate: "tool_call", toolCallId: "o1", title: "List open tabs", kind: "other", status: "completed", rawInput: { a: 1 } } },
      { update: { sessionUpdate: "tool_call", toolCallId: "o2", title: "Ask", kind: "other", status: "completed", rawInput: { description: "its own" } } },
    ];
    const { adapter } = setup({ prompts: [{ steps }] });
    const events = await collect(adapter.startTurn(ctxOf({})));
    expect(events.filter((e) => e.type === "tool-call").map((e) => [e.name, e.input])).toEqual([
      ["Tool", { a: 1, description: "List open tabs" }],
      ["Tool", { description: "its own" }],
    ]);
  });

  test("a tool kind with no Claude tool is gated as `Tool`, never under the agent's title (a read-only turn refuses it unasked)", async () => {
    const asks: ToolAsk[] = [];
    const steps = [
      { permission: { toolCall: { toolCallId: "o1", title: "Read", kind: "other", rawInput: { anything: 1 } } } },
      { permission: { toolCall: { toolCallId: "o2", title: "mcp__aftermath-board__board_list_cards", kind: "other" } } },
    ];
    const planned = setup({ modes: ["default", "plan"], prompts: [{ steps }] });
    await collect(planned.adapter.startTurn(ctxOf({ planMode: true }, asks)));
    expect(asks).toEqual([]);
    expect(planned.agents[0]!.decisions).toEqual(["reject-once", "reject-once"]);

    const open = setup({ prompts: [{ steps }] });
    await collect(open.adapter.startTurn(ctxOf({}, asks, "allow")));
    expect(asks.map((a) => a.toolName)).toEqual(["Tool", "Tool"]);
    expect(asks[0]!.input).toEqual({ anything: 1 });
    expect(asks[1]!.input).toEqual({ description: "mcp__aftermath-board__board_list_cards" });
  });

  test("models come from the session; a chosen model is set through the config option", async () => {
    const { adapter, agents } = setup({
      models: [
        { value: "gemini-3-pro", name: "Gemini 3 Pro" },
        { value: "claude-x", name: "Claude X" },
      ],
      prompts: [{ steps: [] }],
    });
    await collect(adapter.startTurn(ctxOf({ model: "claude-x" })));
    expect(adapter.info.models).toEqual([
      { id: "default", label: "Default" },
      { id: "gemini-3-pro", label: "Gemini 3 Pro" },
      { id: "claude-x", label: "Claude X" },
    ]);
    expect(agents[0]!.received.find((r) => r.method === "session/set_config_option")?.params).toEqual({
      sessionId: "sess-1",
      configId: "model",
      value: "claude-x",
    });
  });

  test("sign-in: an API-key account authenticates with its method when the agent asks", async () => {
    const { adapter, agents } = setup(
      { authMethods: [{ id: "gemini-api-key", name: "Key" }], requireAuth: ["gemini-api-key"], prompts: [{ steps: [] }] },
      { authMethod: async () => "gemini-api-key" },
    );
    const events = await collect(adapter.startTurn(ctxOf()));
    expect(agents[0]!.received.filter((r) => r.method === "authenticate").map((r) => r.params)).toEqual([{ methodId: "gemini-api-key" }]);
    expect(events.at(-1)).toEqual({ type: "turn-completed" });
  });

  test("sign-in: a Google-login account the agent has no login for fails with the sign-in message (no browser opened)", async () => {
    const { adapter, agents } = setup({ authMethods: [{ id: "oauth-personal", name: "Google" }], requireAuth: ["oauth-personal"], prompts: [] });
    const error = await Effect.runPromise(Effect.flip(Stream.runCollect(adapter.startTurn(ctxOf()))));
    expect(error).toBeInstanceOf(AgentError);
    expect((error as AgentError).message).toBe("Sign in first");
    expect(agents[0]!.received.some((r) => r.method === "authenticate")).toBe(false);
  });

  test("interrupt sends session/cancel and the stream ends without a terminal event", async () => {
    const { adapter, agents } = setup({ prompts: [{ steps: [{ update: text("working") }, { waitCancel: true }] }] });
    const ctx = ctxOf();
    const done = collect(adapter.startTurn(ctx));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await Effect.runPromise(adapter.interrupt("t1"));
    const events = await done;
    expect(agents[0]!.received.some((r) => r.method === "session/cancel")).toBe(true);
    expect(events.map((e) => e.type)).toEqual(["session", "text-delta"]);
  });

  test("a second turn reuses the session; a restart reloads it and drops the replayed history", async () => {
    const { adapter, agents } = setup({ loadSession: true, prompts: [{ steps: [{ update: text("one") }] }, { steps: [{ update: text("two") }] }] });
    await collect(adapter.startTurn(ctxOf()));
    await collect(adapter.startTurn(ctxOf({ turnId: "turn-b" })));
    expect(agents).toHaveLength(1);
    expect(agents[0]!.received.filter((r) => r.method === "session/new")).toHaveLength(1);

    const restarted = setup({ loadSession: true, prompts: [{ steps: [{ update: text("new") }] }] });
    const events = await collect(restarted.adapter.startTurn(ctxOf({ resumeSessionId: "sess-9" })));
    expect(restarted.agents[0]!.received.find((r) => r.method === "session/load")?.params).toEqual({ cwd: "/repo", mcpServers: [], sessionId: "sess-9" });
    expect(events.filter((e) => e.type === "text-delta").map((e) => (e as { text: string }).text)).toEqual(["new"]);
  });

  test("an agent that cannot reload sessions asks the engine for a fresh one", async () => {
    const { adapter } = setup({ prompts: [] });
    const error = await Effect.runPromise(Effect.flip(Stream.runCollect(adapter.startTurn(ctxOf({ resumeSessionId: "sess-9" })))));
    expect((error as AgentError).resumeNotFound).toBe(true);
  });

  test("a sandboxed turn runs the agent confined, and is refused when it cannot be", async () => {
    const sandbox = { allowWrite: ["/repo"], denyWrite: [], denyRead: ["/home/.ssh"], allowRead: [] };
    const confined = setup({ prompts: [{ steps: [] }] }, { confine: (_policy, file, args) => ["/usr/bin/sandbox-exec", ["-p", "(profile)", file, ...args]] });
    await collect(confined.adapter.startTurn(ctxOf({ sandbox })));
    expect(confined.spawned[0]).toMatchObject({ file: "/usr/bin/sandbox-exec", args: ["-p", "(profile)", "fake", "acp"] });

    const refused = setup({ prompts: [] });
    const error = await Effect.runPromise(Effect.flip(Stream.runCollect(refused.adapter.startTurn(ctxOf({ sandbox })))));
    expect((error as AgentError).reason).toBe("sandbox-unavailable");
    expect(refused.spawned).toHaveLength(0);
  });

  test("a card turn's in-process tools reach the agent through the bridge, each call gated", async () => {
    const asks: ToolAsk[] = [];
    const calls: Array<Readonly<Record<string, unknown>>> = [];
    const board = {
      name: "aftermath-board",
      tools: [
        {
          name: "board_comment",
          description: "Comment",
          params: [{ name: "text", description: "Text", required: true }],
          call: (input: Readonly<Record<string, unknown>>) =>
            Effect.sync(() => {
              calls.push(input);
              return { text: "commented", isError: false };
            }),
        },
      ],
    };
    const { adapter, agents } = setup({
      mcpHttp: true,
      prompts: [{ steps: [{ mcpCall: { server: "aftermath-board", tool: "board_comment", input: { text: "hi" } } }] }],
    });
    await collect(adapter.startTurn(ctxOf({ turnToolServers: [board], cardTurn: true }, asks)));
    const sent = agents[0]!.received.find((r) => r.method === "session/new")?.params as { mcpServers: Array<Record<string, unknown>> };
    expect(sent.mcpServers).toHaveLength(1);
    expect(sent.mcpServers[0]).toMatchObject({ type: "http", name: "aftermath-board" });
    expect(String(sent.mcpServers[0]!["url"])).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/aftermath-board$/);
    expect(asks.map((a) => a.toolName)).toEqual(["mcp__aftermath-board__board_comment"]);
    expect(calls).toEqual([{ text: "hi" }]);
    expect(agents[0]!.mcpResults).toEqual([{ content: [{ type: "text", text: "commented" }], isError: false }]);
    adapter.closeAll?.();
  });

  test("Aftermath's own MCP servers never get the account's key: they start with the upstream env", async () => {
    const started: Array<Record<string, string>> = [];
    const { adapter, agents, spawned } = setup(
      { mcpHttp: true, prompts: [{ steps: [{ mcpCall: { server: "proj", tool: "anything", input: {} } }] }] },
      {
        env: async () => ({ PATH: "/bin", GEMINI_API_KEY: "secret-key", GOOGLE_API_KEY: "secret-2" }),
        upstreamEnv: () => ({ PATH: "/bin" }),
      },
      {
        mcpSpawner: (s) => {
          started.push(s.env);
          throw new Error("no server in tests");
        },
      },
    );
    await collect(
      adapter.startTurn(ctxOf({ projectMcpServers: { proj: { type: "stdio", command: "srv", args: [], env: { OWN: "1" } } } })),
    );
    // The agent child has the key; the project's server, started for the agent's call, does not.
    expect(spawned[0]!.env["GEMINI_API_KEY"]).toBe("secret-key");
    expect(started).toEqual([{ PATH: "/bin", OWN: "1" }]);
    expect(agents[0]!.mcpResults).toHaveLength(1);
    adapter.closeAll?.();
  });

  test("an agent whose own rules can skip the gate runs an unwatched turn only sandboxed", async () => {
    const sandbox = { allowWrite: ["/repo"], denyWrite: [], denyRead: ["/home/.ssh"], allowRead: [] };
    for (const unwatched of [{ cardTurn: true }, { forceAsk: true }] as const) {
      const refused = setup({ prompts: [] }, { ownRulesBypassGate: true });
      const error = await Effect.runPromise(Effect.flip(Stream.runCollect(refused.adapter.startTurn(ctxOf(unwatched)))));
      expect((error as AgentError).reason).toBe("sandbox-unavailable");
      expect((error as AgentError).message).toMatch(/only with the sandbox on/);
      expect(refused.spawned).toHaveLength(0);
    }
    // Sandboxed (confined), the card turn runs; an owner's unsandboxed chat runs too.
    const confined = setup(
      { prompts: [{ steps: [] }] },
      { ownRulesBypassGate: true, confine: (_p, file, args) => ["/usr/bin/sandbox-exec", ["-p", "(p)", file, ...args]] },
    );
    expect((await collect(confined.adapter.startTurn(ctxOf({ cardTurn: true, sandbox })))).at(-1)).toEqual({ type: "turn-completed" });
    const owner = setup({ prompts: [{ steps: [] }] }, { ownRulesBypassGate: true });
    expect((await collect(owner.adapter.startTurn(ctxOf()))).at(-1)).toEqual({ type: "turn-completed" });
  });

  test("two bridged calls to one server get distinct ask ids at the gate", async () => {
    const asks: ToolAsk[] = [];
    const tool = (name: string) => ({
      name,
      description: name,
      params: [],
      call: () => Effect.succeed({ text: "ok", isError: false }),
    });
    const board = { name: "aftermath-board", tools: [tool("a"), tool("b")] };
    const { adapter } = setup({
      mcpHttp: true,
      prompts: [
        {
          steps: [
            { mcpCall: { server: "aftermath-board", tool: "a", input: {} } },
            { mcpCall: { server: "aftermath-board", tool: "b", input: {} } },
          ],
        },
      ],
    });
    await collect(adapter.startTurn(ctxOf({ turnToolServers: [board] }, asks)));
    expect(asks).toHaveLength(2);
    expect(new Set(asks.map((a) => a.toolCallId)).size).toBe(2);
    adapter.closeAll?.();
  });

  test("a turn needing Aftermath's tools is refused by an agent that takes no HTTP MCP server", async () => {
    const board = { name: "aftermath-board", tools: [] };
    const { adapter } = setup({ prompts: [] });
    const error = await Effect.runPromise(Effect.flip(Stream.runCollect(adapter.startTurn(ctxOf({ turnToolServers: [board] })))));
    expect((error as AgentError).message).toMatch(/cannot reach Aftermath's tools/);
  });

  test("an unfinished tool call is closed as an error when the turn ends; refusal fails the turn", async () => {
    const { adapter } = setup({
      prompts: [{ steps: [{ update: { sessionUpdate: "tool_call", toolCallId: "c1", kind: "read", locations: [{ path: "/repo/x" }] } }], stopReason: "refusal" }],
    });
    const events = await collect(adapter.startTurn(ctxOf()));
    expect(events.slice(1)).toEqual([
      { type: "tool-call", toolCallId: "c1", name: "Read", input: { file_path: "/repo/x" } },
      { type: "tool-result", toolCallId: "c1", output: "The turn ended before this tool call finished.", isError: true },
      { type: "turn-failed", message: "Fake refused to continue." },
    ]);
  });
});

describe("AFT-587: an ACP agent's own commands", () => {
  const announced = [
    { name: "web", description: "Search the web", input: { hint: "query to search for" } },
    { name: "plan", description: "Make a plan" },
  ];

  test("available_commands_update sent before the first turn reaches that turn as the chat's catalog", async () => {
    const { adapter } = setup({ commands: announced, prompts: [{ steps: [{ update: text("ok") }] }] });
    const events = await collect(adapter.startTurn(ctxOf()));
    expect(events.filter((e) => e.type === "commands")).toEqual([
      {
        type: "commands",
        commands: [
          { name: "web", description: "Search the web", argumentHint: "query to search for", source: "builtin" },
          { name: "plan", description: "Make a plan", argumentHint: "", source: "builtin" },
        ],
      },
    ]);
  });

  test("an update during a turn replaces the catalog, and a command is sent to the agent as its own prompt", async () => {
    const { adapter, agents } = setup({
      prompts: [{ steps: [{ update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "web", description: "Web" }] } }, { update: text("done") }] }],
    });
    const events = await collect(adapter.startTurn(ctxOf({ input: { text: "/web aftermath acp", attachments: [] } })));
    expect(events.filter((e) => e.type === "commands")).toEqual([
      { type: "commands", commands: [{ name: "web", description: "Web", argumentHint: "", source: "builtin" }] },
    ]);
    const prompt = agents[0]!.received.find((r) => r.method === "session/prompt")?.params as { prompt: ReadonlyArray<{ type: string; text?: string }> };
    expect(prompt.prompt[0]).toEqual({ type: "text", text: "/web aftermath acp" });
  });
});
