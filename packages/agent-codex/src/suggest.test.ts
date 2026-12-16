import type { AccountContext, AgentEvent, TurnContext } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { FakeAppServer } from "./fake-app-server.js";
import { makeCodexAdapter } from "./index.js";
import { pickSmallModel, suggestPrompt, SUGGEST_CONTEXT_CHARS } from "./suggest.js";

/*
 * AFT-530: a Codex chat's suggested next message: an ephemeral thread on the account's own small
 * model, on the chat's own app-server, after the turn completed.
 */

const account: AccountContext = { id: "codex-default", kind: "codex", configDir: null };
const ctxOf = (over: Partial<TurnContext> = {}): TurnContext => ({
  threadId: "t1",
  turnId: "turn-a",
  cwd: "/repo",
  model: "default",
  resumeSessionId: null,
  usageBaseline: null,
  input: { text: "add parser tests", attachments: [] },
  approve: () => Effect.succeed("allow" as const),
  isOutsideCwd: () => false,
  account,
  sandbox: null,
  agentEnv: {},
  suggestNext: true,
  ...over,
});

const later = (fn: () => void) => setTimeout(fn, 5);

/** The chat's turn on `codex-thread-1`; the suggestion's on `side-1`. */
const serverWith = (catalog: ReadonlyArray<{ id: string; model: string }>) => {
  const server = new FakeAppServer();
  server.on("model/list", () => ({ data: catalog, nextCursor: null }));
  let threads = 0;
  server.on("thread/start", () => {
    threads += 1;
    return { thread: { id: threads === 1 ? "codex-thread-1" : "side-1" }, activePermissionProfile: null };
  });
  server.on("turn/start", (params) => {
    const threadId = (params as { threadId: string }).threadId;
    later(() => {
      if (threadId === "codex-thread-1") {
        server.notify("item/agentMessage/delta", { threadId, turnId: "u1", itemId: "m1", delta: "Tests added. Run them?" });
        server.notify("turn/completed", { threadId, turn: { id: "u1", status: "completed" } });
      } else {
        server.notify("item/agentMessage/delta", { threadId, turnId: "s1", itemId: "m2", delta: "Run the tests" });
        server.notify("thread/tokenUsage/updated", { threadId, tokenUsage: { last: { inputTokens: 80, outputTokens: 4 } } });
        server.notify("turn/completed", { threadId, turn: { id: "s1", status: "completed" } });
      }
    });
    return { turn: { id: threadId === "codex-thread-1" ? "u1" : "s1", status: "inProgress" } };
  });
  return server;
};

const runWith = async (server: FakeAppServer, ctx: TurnContext) => {
  const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: { PATH: "/bin" } });
  const heard: Array<[string, string, number | undefined]> = [];
  adapter.onBackground?.({ subagent: () => {}, turn: () => {}, suggestion: (_t, turnId, text, usage) => heard.push([turnId, text, usage?.inputTokens]) });
  const events: AgentEvent[] = Array.from(await Effect.runPromise(Stream.runCollect(adapter.startTurn(ctx))));
  await new Promise((resolve) => setTimeout(resolve, 100));
  return { events, heard };
};

test("after a completed turn, the account's small model on an ephemeral thread suggests the next message", async () => {
  const server = serverWith([{ id: "gpt-5", model: "gpt-5" }, { id: "gpt-5-mini", model: "gpt-5-mini" }]);
  const { events, heard } = await runWith(server, ctxOf());
  // The chat's own turn is never held for it, nor does it see the suggestion's text.
  expect(events.at(-1)?.type).toBe("turn-completed");
  expect(events.filter((e) => e.type === "text-delta").map((e) => (e as { text: string }).text)).toEqual(["Tests added. Run them?"]);
  expect(heard).toEqual([["turn-a", "Run the tests", 80]]);
  const side = server.requests("thread/start")[1]?.params as Record<string, unknown>;
  expect(side).toMatchObject({ model: "gpt-5-mini", ephemeral: true, approvalPolicy: "never", sandbox: "read-only" });
});

test("no suggestion without a small model in the account's catalog, or without suggestNext", async () => {
  const noSmall = await runWith(serverWith([{ id: "gpt-5", model: "gpt-5" }]), ctxOf());
  expect(noSmall.heard).toEqual([]);
  const server = serverWith([{ id: "gpt-5-mini", model: "gpt-5-mini" }]);
  const off = await runWith(server, ctxOf({ suggestNext: false }));
  expect(off.heard).toEqual([]);
  expect(server.requests("thread/start")).toHaveLength(1);
});

test("the small model is the account's own; the prompt is trimmed to a small budget", () => {
  expect(pickSmallModel([{ id: "gpt-5" }, { id: "gpt-5-codex-mini" }])).toBe("gpt-5-codex-mini");
  expect(pickSmallModel([{ id: "gpt-5" }])).toBeNull();
  const prompt = suggestPrompt("x".repeat(10_000), "y".repeat(10_000));
  expect(prompt.length).toBeLessThan(SUGGEST_CONTEXT_CHARS * 2 + 200);
});
