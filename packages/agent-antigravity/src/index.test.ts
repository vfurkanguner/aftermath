import { fakeAcpAgent, type FakeAgent } from "@aftermath/agent-acp";
import type { AccountContext, AgentEvent, TurnContext } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { type AntigravitySignIn, antigravityAccountRecipe, antigravityEnv, makeAntigravityAdapter, usageWindows } from "./index.js";

const account: AccountContext = { id: "antigravity-default", kind: "antigravity", configDir: null };

const ctxOf = (over: Partial<TurnContext> = {}): TurnContext => ({
  threadId: "t1",
  turnId: "turn-a",
  cwd: "/repo",
  model: "default",
  resumeSessionId: null,
  usageBaseline: null,
  input: { text: "hello", attachments: [] },
  approve: () => Effect.succeed("allow" as const),
  isOutsideCwd: () => false,
  account,
  sandbox: null,
  agentEnv: { E2E_TELEMETRY: "off" },
  ...over,
});

const inherited = {
  PATH: "/bin",
  HOME: "/home/me",
  GEMINI_API_KEY: "inherited-key",
  GOOGLE_CLOUD_PROJECT: "other-project",
  GOOGLE_APPLICATION_CREDENTIALS: "/home/me/sa.json",
  AFTERMATH_SECRET: "x",
  ANTHROPIC_API_KEY: "sk-ant",
  GIT_DIR: "/elsewhere",
  EDITOR: "vim",
};

describe("Antigravity env", () => {
  test("inherited Google credentials, Aftermath settings and other agents' keys never reach agy", () => {
    const env = antigravityEnv({ agentEnv: { E2E_TELEMETRY: "off" } }, inherited, { method: "google" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/me", EDITOR: "vim", E2E_TELEMETRY: "off" });
  });

  test("a Gemini API key account gets its own key; a project env cannot override it", () => {
    const env = antigravityEnv({ agentEnv: {}, projectEnv: { GEMINI_API_KEY: "project-key", FOO: "bar" } }, inherited, {
      method: "gemini-api-key",
      apiKey: "account-key",
    });
    expect(env["GEMINI_API_KEY"]).toBe("account-key");
    expect(env["FOO"]).toBe("bar");
  });

  test("Vertex AI: project and location with ADC, or with a key", () => {
    const adc = antigravityEnv({ agentEnv: {} }, {}, { method: "vertex", project: "p", location: "us-central1", apiKey: null });
    expect(adc).toEqual({ GOOGLE_CLOUD_PROJECT: "p", GOOGLE_CLOUD_LOCATION: "us-central1", AGY_ADC_AUTH: "true" });
    const keyed = antigravityEnv({ agentEnv: {} }, {}, { method: "vertex", project: "p", location: "global", apiKey: "k" });
    expect(keyed).toEqual({ GOOGLE_CLOUD_PROJECT: "p", GOOGLE_CLOUD_LOCATION: "global", GOOGLE_API_KEY: "k", GOOGLE_GENAI_USE_VERTEXAI: "true" });
  });

  test("a sandboxed card turn's env is an allowlist", () => {
    const env = antigravityEnv({ agentEnv: {}, agentEnvAllow: ["EDITOR"] }, { ...inherited, SECRET_TOKEN: "t" }, { method: "google" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/me", EDITOR: "vim" });
  });

  test("the account terminal runs agy's own login, logout and status", () => {
    expect(antigravityAccountRecipe.authArgv("login")).toEqual(["login"]);
    expect(antigravityAccountRecipe.authArgv("login-code")).toEqual(["login", "--no-browser"]);
    expect(antigravityAccountRecipe.authArgv("logout")).toEqual(["logout"]);
    expect(antigravityAccountRecipe.authArgv("status")).toEqual(["login", "--status"]);
    expect(antigravityAccountRecipe.env(account)).toEqual({});
  });
});

const run = (signIn: AntigravitySignIn, requireAuth: string[]) => {
  const agents: FakeAgent[] = [];
  const spawned: Array<{ file: string; args: ReadonlyArray<string>; env: Readonly<Record<string, string>> }> = [];
  const adapter = makeAntigravityAdapter({
    baseEnv: { PATH: "/bin" },
    signIn: async () => signIn,
    spawnAgent: (req) => {
      spawned.push(req);
      const agent = fakeAcpAgent({
        authMethods: [
          { id: "oauth-personal", name: "Google" },
          { id: "gemini-api-key", name: "Gemini API key" },
          { id: "agent-platform", name: "Agent Platform" },
        ],
        requireAuth,
        prompts: [{ steps: [{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } }] }],
      });
      agents.push(agent);
      return { transport: agent.transport };
    },
  });
  return { adapter, agents, spawned };
};

const collect = (stream: Stream.Stream<AgentEvent, unknown>) => Effect.runPromise(Stream.runCollect(stream)).then((e) => Array.from(e));

describe("Antigravity over ACP (fake agent)", () => {
  test("runs `agy acp` and signs a key account in with gemini-api-key", async () => {
    const { adapter, agents, spawned } = run({ method: "gemini-api-key", apiKey: "k1" }, ["gemini-api-key"]);
    const events = await collect(adapter.startTurn(ctxOf()));
    expect(spawned[0]).toMatchObject({ file: "agy", args: ["acp"], cwd: "/repo" });
    expect(spawned[0]!.env["GEMINI_API_KEY"]).toBe("k1");
    expect(agents[0]!.received.filter((r) => r.method === "authenticate").map((r) => r.params)).toEqual([{ methodId: "gemini-api-key" }]);
    expect(events.at(-1)).toEqual({ type: "turn-completed" });
    expect(adapter.info.id).toBe("antigravity");
  });

  test("a Vertex account signs in with agent-platform", async () => {
    const { adapter, agents } = run({ method: "vertex", project: "p", location: "l", apiKey: null }, ["agent-platform"]);
    await collect(adapter.startTurn(ctxOf()));
    expect(agents[0]!.received.find((r) => r.method === "authenticate")?.params).toEqual({ methodId: "agent-platform" });
  });

  test("a Google account never starts a sign-in through ACP: it asks the owner to sign in", async () => {
    const { adapter, agents } = run({ method: "google" }, ["oauth-personal"]);
    const error = await Effect.runPromise(Effect.flip(Stream.runCollect(adapter.startTurn(ctxOf()))));
    expect((error as { message: string }).message).toMatch(/not signed in/);
    expect(agents[0]!.received.some((r) => r.method === "authenticate")).toBe(false);
  });
});

describe("Antigravity usage", () => {
  test("reads `agy usage --json` windows tolerantly", () => {
    expect(
      usageWindows({
        quotas: [
          { model: "Gemini 3 Pro", remainingFraction: 0.25, resetTime: "2026-12-15T00:00:00Z" },
          { model: "Claude", usedPercent: 10 },
        ],
      }),
    ).toEqual([
      { window: "Gemini 3 Pro", usedPct: 75, resetsAt: "2026-12-15T00:00:00Z" },
      { window: "Claude", usedPct: 10, resetsAt: null },
    ]);
  });

  test("reads agy's own report: Gemini's allowance as the account's windows, the other group's under its name", () => {
    const bucket = (id: string, window: string, remaining_fraction: number, reset_time: string, disabled = false) => ({
      id, name: "Limit Remaining", window, remaining_fraction, reset_time, disabled,
    });
    const untouched = "1970-01-01T00:00:00Z";
    const report = (groups: ReadonlyArray<unknown>) => ({ status: "SUCCESS", response: "", usage: { input_tokens: 0 }, command: { name: "usage", data: { groups } } });
    expect(
      usageWindows(
        report([
          { name: "Gemini Models", buckets: [bucket("gemini-weekly", "weekly", 0.62, "2026-12-30T00:00:00Z"), bucket("gemini-5h", "5h", 0.004, "2026-12-27T15:00:00Z")] },
          { name: "Claude and GPT models", buckets: [bucket("3p-weekly", "weekly", 1, untouched), bucket("3p-5h", "5h", 0, "2026-12-27T14:00:00Z"), bucket("3p-x", "5h", 0.5, untouched, true)] },
        ]),
      ),
    ).toEqual([
      { window: "seven_day", usedPct: 38, resetsAt: "2026-12-30T00:00:00Z" },
      { window: "five_hour", usedPct: 99, resetsAt: "2026-12-27T15:00:00Z" },
      { window: "seven_day_model:Claude and GPT", usedPct: 0, resetsAt: null },
      { window: "five_hour_model:Claude and GPT", usedPct: 100, resetsAt: "2026-12-27T14:00:00Z" },
    ]);
    expect(usageWindows(report([]))).toEqual([]);
  });

  test("a report without any allowance is a failed check, not an empty one", async () => {
    const adapter = makeAntigravityAdapter({ baseEnv: {}, runUsage: async () => JSON.stringify({ status: "ERROR" }) });
    const error = await Effect.runPromise(Effect.flip(adapter.planUsage!(account)));
    expect(error.message).toBe("agy usage reported no plan allowance");
  });

  test("a Google account's usage comes from agy; a key account has no plan", async () => {
    const seen: Array<Record<string, string>> = [];
    const google = makeAntigravityAdapter({
      baseEnv: { PATH: "/bin", GEMINI_API_KEY: "x" },
      runUsage: async (env) => {
        seen.push(env);
        return JSON.stringify([{ name: "Gemini", usedPercent: 40 }]);
      },
    });
    const report = await Effect.runPromise(google.planUsage!(account));
    expect(report).toEqual({ available: true, windows: [{ window: "Gemini", usedPct: 40, resetsAt: null }], extraUsage: null });
    expect(seen[0]).toEqual({ PATH: "/bin" });

    const keyed = makeAntigravityAdapter({ signIn: async () => ({ method: "gemini-api-key", apiKey: "k" }), runUsage: async () => "{}" });
    expect(await Effect.runPromise(keyed.planUsage!(account))).toEqual({ available: false, windows: [], extraUsage: null });
  });
});

describe("Antigravity: what agy's own rules cannot reach", () => {
  test("a key account's project MCP server starts without the key or the Vertex project", async () => {
    const started: Array<Record<string, string>> = [];
    const spawnedEnv: Array<Readonly<Record<string, string>>> = [];
    const adapter = makeAntigravityAdapter({
      baseEnv: { PATH: "/bin" },
      signIn: async () => ({ method: "vertex", project: "p", location: "l", apiKey: "vertex-key" }),
      mcpSpawner: (s) => {
        started.push(s.env);
        throw new Error("no server in tests");
      },
      spawnAgent: (req) => {
        spawnedEnv.push(req.env);
        const agent = fakeAcpAgent({
          mcpHttp: true,
          prompts: [{ steps: [{ mcpCall: { server: "proj", tool: "t", input: {} } }] }],
        });
        return { transport: agent.transport };
      },
    });
    await collect(adapter.startTurn(ctxOf({ projectMcpServers: { proj: { type: "stdio", command: "srv", args: [], env: {} } } })));
    expect(spawnedEnv[0]!["GOOGLE_API_KEY"]).toBe("vertex-key");
    expect(started).toHaveLength(1);
    for (const key of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "AGY_ADC_AUTH", "GOOGLE_GENAI_USE_VERTEXAI"]) {
      expect(started[0]![key], key).toBeUndefined();
    }
    adapter.closeAll?.();
  });

  test("an unsandboxed card turn is refused: agy's own rules could run what the gate never sees", async () => {
    const { adapter, spawned } = run({ method: "google" }, []);
    const error = await Effect.runPromise(Effect.flip(Stream.runCollect(adapter.startTurn(ctxOf({ cardTurn: true })))));
    expect((error as { reason?: string }).reason).toBe("sandbox-unavailable");
    expect(spawned).toHaveLength(0);
  });
});
