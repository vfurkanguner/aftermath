import type { AccountContext, AgentEvent, TurnContext } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { defaultModelNotice } from "./default-model.js";
import { FakeAppServer } from "./fake-app-server.js";
import { type CodexAdapterOptions, makeCodexAdapter } from "./index.js";

/** "Default" on an account that lacks the model its config.toml names. */

const account: AccountContext = { id: "codex-default", kind: "codex", configDir: null };
const CATALOG = [
  { id: "gpt-new", model: "gpt-new", displayName: "GPT New", isDefault: true },
  { id: "gpt-old", model: "gpt-old", displayName: "GPT Old" },
  { id: "gpt-secret", model: "gpt-secret", hidden: true },
];

const ctxOf = (over: Partial<TurnContext> = {}): TurnContext => ({
  threadId: "t1",
  turnId: "turn-a",
  cwd: "/repo",
  model: "default",
  resumeSessionId: null,
  usageBaseline: null,
  input: { text: "hi", attachments: [] },
  approve: () => Effect.succeed("allow"),
  isOutsideCwd: () => false,
  account,
  sandbox: null,
  agentEnv: {},
  ...over,
});

const serverOf = (config: Record<string, unknown>, type = "chatgpt") =>
  new FakeAppServer()
    .on("config/read", () => ({ config }))
    .on("account/read", () => ({ account: { type } }))
    .on("model/list", (params) => ({ data: CATALOG.filter((m) => m.hidden !== true || (params as { includeHidden?: boolean }).includeHidden === true), nextCursor: null }));

const run = async (server: FakeAppServer, ctxs: ReadonlyArray<TurnContext> = [ctxOf()], opts: CodexAdapterOptions = {}) => {
  server.on("turn/start", () => {
    setTimeout(() => server.notify("turn/completed", { threadId: "codex-thread-1", turn: { id: "codex-turn-1", status: "completed" } }), 5);
    return { turn: { id: "codex-turn-1" } };
  });
  const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {}, ...opts });
  const events: AgentEvent[] = [];
  for (const ctx of ctxs) events.push(...(await Effect.runPromise(Stream.runCollect(adapter.startTurn(ctx)))));
  adapter.closeAll?.();
  const modelOf = (method: string) => server.requests(method).map((m) => (m.params as { model?: string }).model);
  return { thread: modelOf("thread/start"), turns: modelOf("turn/start"), notices: events.flatMap((e) => (e.type === "notice" ? [e.text] : [])) };
};

describe("Codex's Default model", () => {
  test("a config.toml model the account lacks: the account's own default runs, said once per session", async () => {
    const r = await run(serverOf({ model: "gpt-gone" }), [ctxOf(), ctxOf({ turnId: "turn-b", resumeSessionId: "codex-thread-1" })]);
    expect(r.thread).toEqual(["gpt-new"]);
    expect(r.turns).toEqual(["gpt-new", "gpt-new"]);
    expect(r.notices).toEqual([defaultModelNotice({ model: "gpt-new", label: "GPT New", configured: "gpt-gone" })]);
  });

  test.each([
    ["one it has", { model: "gpt-old" }, "chatgpt"],
    ["a hidden one it has", { model: "gpt-secret" }, "chatgpt"],
    ["none", {}, "chatgpt"],
    ["another provider's", { model: "gpt-gone", model_provider: "local" }, "chatgpt"],
    ["any, on an API key login", { model: "gpt-gone" }, "apiKey"],
  ])("config.toml names %s: Codex's own choice stands", async (_what, config, type) => {
    expect(await run(serverOf(config, type))).toEqual({ thread: [undefined], turns: [undefined], notices: [] });
  });

  test("a list that cannot be read leaves Codex's own choice, and a picked model is never replaced", async () => {
    const failing = serverOf({ model: "gpt-gone" }).on("model/list", () => {
      throw new Error("offline");
    });
    expect(await run(failing)).toEqual({ thread: [undefined], turns: [undefined], notices: [] });
    expect((await run(serverOf({ model: "gpt-gone" }), [ctxOf({ model: "gpt-old" })])).turns).toEqual(["gpt-old"]);
  });

  test("a read that failed is tried again, and a late one counts for the next turn", async () => {
    const two = [ctxOf(), ctxOf({ turnId: "turn-b", resumeSessionId: "codex-thread-1" })];
    let asked = 0;
    // The adapter's own catalog read lists without hidden models: only this check's reads count.
    const list = (params: unknown) => ((params as { includeHidden?: boolean }).includeHidden === true ? ++asked : 0);
    const failsOnce = serverOf({ model: "gpt-gone" }).on("model/list", (params) => {
      if (list(params) === 1) throw new Error("offline");
      return { data: CATALOG, nextCursor: null };
    });
    const retried = await run(failsOnce, two);
    expect(retried.turns).toEqual([undefined, "gpt-new"]);
    expect(retried.notices).toHaveLength(1);

    // Late: held back until the first turn is sent, which so goes on without it.
    const slow = serverOf({ model: "gpt-gone" });
    const send = slow.spawn;
    let release = () => {};
    const spawnServer: typeof send = (req) => {
      const child = send(req);
      const held: string[] = [];
      release = () => held.splice(0).forEach(child.transport.send);
      return {
        ...child,
        transport: {
          ...child.transport,
          send: (line) => {
            if (line.includes("includeHidden")) held.push(line);
            else child.transport.send(line);
            if (line.includes('"turn/start"')) release();
          },
        },
      };
    };
    const late = await run(slow, two, { spawnServer, catalogWaitMs: 10 });
    expect(late.turns).toEqual([undefined, "gpt-new"]);
    expect(late.notices).toHaveLength(1);
  });

  test("a thread that cannot be resumed: the retry on the same session still says it", async () => {
    const server = serverOf({ model: "gpt-gone" }).on("thread/resume", () => {
      throw new Error("no rollout found for thread id gone");
    });
    server.on("turn/start", () => {
      setTimeout(() => server.notify("turn/completed", { threadId: "codex-thread-1", turn: { id: "codex-turn-1", status: "completed" } }), 5);
      return { turn: { id: "codex-turn-1" } };
    });
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} });
    await expect(Effect.runPromise(Stream.runCollect(adapter.startTurn(ctxOf({ resumeSessionId: "gone" }))))).rejects.toThrow();
    const events = Array.from(await Effect.runPromise(Stream.runCollect(adapter.startTurn(ctxOf({ turnId: "turn-b" })))));
    expect(server.spawns).toHaveLength(1);
    expect(events.filter((e) => e.type === "notice")).toHaveLength(1);
    adapter.closeAll?.();
  });

  test("an account on an API key of its own keeps Codex's own choice", async () => {
    const r = await run(serverOf({ model: "gpt-gone" }), [ctxOf()], { apiKey: async () => "sk-test" });
    expect(r).toEqual({ thread: [undefined], turns: [undefined], notices: [] });
  });
});
