import { fakeAcpAgent, type FakeAgent } from "@aftermath/agent-acp";
import { type AgentEvent, MORE_AGENTS, type MoreAgent, type TurnContext } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { makeMoreAgentAdapter, MORE_AGENT_SPECS, moreAgentEnv, moreAgentRecipe, OPENCODE_PERMISSION } from "./index.js";

const sandbox = { allowWrite: ["/repo"], denyWrite: [], denyRead: [], allowRead: [] };
const ctxOf = (kind: MoreAgent, over: Partial<TurnContext> = {}): TurnContext => ({
  threadId: "t1",
  turnId: "turn-a",
  cwd: "/repo",
  model: "default",
  resumeSessionId: null,
  usageBaseline: null,
  input: { text: "hello", attachments: [] },
  approve: () => Effect.succeed("allow" as const),
  isOutsideCwd: () => false,
  account: { id: `${kind}-default`, kind, configDir: null },
  sandbox: null,
  agentEnv: {},
  ...over,
});

const run = (id: MoreAgent, fake: Partial<Parameters<typeof fakeAcpAgent>[0]> = {}) => {
  const agents: FakeAgent[] = [];
  const spawned: Array<{ file: string; args: ReadonlyArray<string>; env: Readonly<Record<string, string>> }> = [];
  const adapter = makeMoreAgentAdapter(id, {
    baseEnv: { PATH: "/bin" },
    confine: (_policy, file, args) => ["box", [file, ...args]],
    spawnAgent: (req) => {
      spawned.push(req);
      const agent = fakeAcpAgent({ prompts: [{ steps: [{ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } }] }], ...fake });
      agents.push(agent);
      return { transport: agent.transport };
    },
  });
  const turn = (over: Partial<TurnContext> = {}) =>
    Effect.runPromise(Stream.runCollect(adapter.startTurn(ctxOf(id, over)) as Stream.Stream<AgentEvent, { message: string }>)).then((e) => Array.from(e));
  const refusal = (over: Partial<TurnContext> = {}) => Effect.runPromise(Effect.flip(Stream.runDrain(adapter.startTurn(ctxOf(id, over))))).then((e) => (e as { message: string }).message);
  return { adapter, agents, spawned, turn, refusal };
};

describe("the further agents", () => {
  test("no inherited key, and no switch that skips its questions, reaches a child", () => {
    for (const id of MORE_AGENTS) {
      const { strip } = MORE_AGENT_SPECS[id];
      const base = { PATH: "/bin", AFTERMATH_X: "x", ...Object.fromEntries(strip.map((key) => [key, "inherited"])) };
      const env = moreAgentEnv(id, { agentEnv: {}, projectEnv: Object.fromEntries(strip.map((key) => [key, "project"])) }, base);
      expect(env).toEqual({ PATH: "/bin", ...MORE_AGENT_SPECS[id].env });
    }
  });

  test("OpenCode is told to ask, whatever the owner's or the project's config allows", () => {
    expect(moreAgentEnv("opencode", { agentEnv: {} }, { OPENCODE_PERMISSION: '{"*":"allow"}' })["OPENCODE_PERMISSION"]).toBe(OPENCODE_PERMISSION);
    expect(JSON.parse(OPENCODE_PERMISSION)).toMatchObject({ "*": "ask", edit: "ask", bash: "ask", external_directory: "ask" });
  });

  test("each signs in with its CLI's own command; none claims to know who is signed in", () => {
    for (const id of MORE_AGENTS) {
      expect(moreAgentRecipe(id).authArgv("login")).not.toBeNull();
      expect(moreAgentRecipe(id).authArgv("status")).toBeNull();
    }
    expect(moreAgentRecipe("copilot").authArgv("logout")).toBeNull();
    expect(moreAgentRecipe("grok").authArgv("login-code")).toEqual(["login", "--device-auth"]);
  });

  test("a sandboxed turn never writes its settings, plugins or skills", () => {
    for (const id of MORE_AGENTS) {
      const { write, writeFiles, home } = MORE_AGENT_SPECS[id];
      expect([...write, ...writeFiles]).not.toContain(home);
      expect([...write, ...writeFiles].filter((p) => /config\.toml$|settings\.json$|extensions|plugins|skills|hooks/.test(p))).toEqual([]);
    }
  });

  test("runs the CLI's ACP server and answers", async () => {
    const { turn, spawned } = run("grok");
    expect((await turn()).at(-1)).toEqual({ type: "turn-completed" });
    expect(spawned[0]).toMatchObject({ file: "grok", args: ["agent", "--no-leader", "stdio"] });
  });

  test("a card's turn runs only sandboxed", async () => {
    const { refusal, turn, spawned } = run("copilot");
    expect(await refusal({ cardTurn: true })).toMatch(/only with the sandbox on/);
    expect(spawned).toHaveLength(0);
    await turn({ cardTurn: true, sandbox });
    expect(spawned[0]!.file).toBe("box");
  });

  test("one that needs a login says where", async () => {
    const { refusal } = run("kiro", { authMethods: [{ id: "x", name: "x" }], requireAuth: ["x"] });
    expect(await refusal()).toMatch(/Kiro is not signed in\. Sign in under Settings/);
  });

  test("Pi, which never asks, runs only in Auto with the sandbox on", async () => {
    const { refusal, turn } = run("pi");
    expect(await refusal()).toMatch(/only with the sandbox on/);
    expect(await refusal({ sandbox, askMode: true })).toMatch(/Ask or Plan/);
    expect(await refusal({ sandbox, planMode: true })).toMatch(/Ask or Plan/);
    expect(await refusal({ sandbox, disallowedTools: ["Edit"] })).toMatch(/Ask or Plan/);
    expect((await turn({ sandbox })).at(-1)).toEqual({ type: "turn-completed" });
  });
});
