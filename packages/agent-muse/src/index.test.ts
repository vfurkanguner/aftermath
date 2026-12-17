import { fakeAcpAgent, type FakeAgent } from "@aftermath/agent-acp";
import type { AccountContext, AgentEvent, TurnContext } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { makeMuseAdapter, museAccountRecipe, museEnv } from "./index.js";

const account: AccountContext = { id: "muse-default", kind: "muse", configDir: null };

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
  META_API_KEY: "inherited-key",
  AFTERMATH_SECRET: "x",
  ANTHROPIC_API_KEY: "sk-ant",
  GIT_DIR: "/elsewhere",
  EDITOR: "vim",
};

describe("Muse env", () => {
  test("an inherited META_API_KEY, Aftermath settings and another agent's key never reach muse", () => {
    const env = museEnv({ agentEnv: { E2E_TELEMETRY: "off" } }, inherited);
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/me", EDITOR: "vim", E2E_TELEMETRY: "off" });
  });

  test("a project's META_API_KEY cannot override the account's login either", () => {
    const env = museEnv({ agentEnv: {}, projectEnv: { META_API_KEY: "project-key", FOO: "bar" } }, inherited);
    expect(env["META_API_KEY"]).toBeUndefined();
    expect(env["FOO"]).toBe("bar");
  });

  test("a sandboxed card turn's env is an allowlist", () => {
    const env = museEnv({ agentEnv: {}, agentEnvAllow: ["EDITOR"] }, { ...inherited, SECRET_TOKEN: "t" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/me", EDITOR: "vim" });
  });

  test("the account terminal runs muse's own login and logout; it has no code-only sign-in or status", () => {
    expect(museAccountRecipe.authArgv("login")).toEqual(["login"]);
    expect(museAccountRecipe.authArgv("logout")).toEqual(["logout"]);
    expect(museAccountRecipe.authArgv("login-code")).toBeNull();
    expect(museAccountRecipe.authArgv("status")).toBeNull();
    expect(museAccountRecipe.env(account)).toEqual({});
  });
});

const run = (requireAuth: string[] = []) => {
  const agents: FakeAgent[] = [];
  const spawned: Array<{ file: string; args: ReadonlyArray<string>; env: Readonly<Record<string, string>> }> = [];
  const adapter = makeMuseAdapter({
    baseEnv: { PATH: "/bin" },
    spawnAgent: (req) => {
      spawned.push(req);
      const agent = fakeAcpAgent({
        authMethods: [{ id: "muse-login", name: "Log in to Muse" }],
        requireAuth,
        modes: ["allowAll", "promptUnmatched", "onRequest", "denyUnmatched"],
        prompts: [{ steps: [{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } }] }],
      });
      agents.push(agent);
      return { transport: agent.transport };
    },
  });
  return { adapter, agents, spawned };
};

const collect = (stream: Stream.Stream<AgentEvent, unknown>) => Effect.runPromise(Stream.runCollect(stream)).then((e) => Array.from(e));

describe("Muse over ACP (fake agent)", () => {
  test("runs `muse acp`, asks the gate as promptUnmatched, and completes", async () => {
    const { adapter, agents, spawned } = run();
    const events = await collect(adapter.startTurn(ctxOf()));
    expect(spawned[0]).toMatchObject({ file: "muse", args: ["acp"], cwd: "/repo" });
    expect(agents[0]!.received.filter((r) => r.method === "session/set_mode").map((r) => r.params)).toEqual([
      { sessionId: expect.any(String), modeId: "promptUnmatched" },
    ]);
    expect(events.at(-1)).toEqual({ type: "turn-completed" });
    expect(adapter.info.id).toBe("muse");
    expect(adapter.info.models.map((m) => m.id)).toContain("muse-spark-1.3");
  });

  test("an account that needs a login is told to run `muse login`: sign-in never runs through ACP", async () => {
    const { adapter, agents } = run(["muse-login"]);
    const error = await Effect.runPromise(Effect.flip(Stream.runCollect(adapter.startTurn(ctxOf()))));
    expect((error as { message: string }).message).toMatch(/not signed in/);
    expect(agents[0]!.received.some((r) => r.method === "authenticate")).toBe(false);
  });

  test("an unsandboxed card turn is refused: Muse's own rules could run what the gate never sees", async () => {
    const { adapter, spawned } = run();
    const error = await Effect.runPromise(Effect.flip(Stream.runCollect(adapter.startTurn(ctxOf({ cardTurn: true })))));
    expect((error as { reason?: string }).reason).toBe("sandbox-unavailable");
    expect(spawned).toHaveLength(0);
  });
});
