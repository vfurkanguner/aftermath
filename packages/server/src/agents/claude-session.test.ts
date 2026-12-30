import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { REVIEW_SERVER_NAME, REVIEW_TOOL_NAME, type AgentEvent, type SubagentSignal, type TurnContext } from "@aftermath/contracts";
import { makeClaudeAdapter, type ClaudeAdapterOptions } from "@aftermath/agent-claude";
import type { Query, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Effect, Fiber, Stream } from "effect";
import { reviewToolServer, submitRefusal } from "../kanban/review-tool.js";
import { UNPROMPTED_LOST_NOTICE, UNPROMPTED_NOT_SHOWN_NOTICE, makeBackgroundTurns, unpromptedLostNotice } from "../chat/background-turns.js";
import { expect, test } from "vite-plus/test";

/*
 * The Claude adapter's long-lived session (one `claude` child per thread, streaming input), with
 * the SDK's `query()` replaced by a scripted stand-in of the CLI: it reads the prompt stream and
 * answers each message with frames in the SDK's own shapes, and can emit frames between turns
 * (a background subagent's end, the agent's own answer to it), as the real CLI does.
 */

type QueryFn = NonNullable<ClaudeAdapterOptions["query"]>;

const SID = "session-1";
const THREAD = "thread-1";

/** A pushable async stream of frames (the fake child's stdout). */
const makeOut = () => {
  const items: unknown[] = [];
  let waiting: ((r: IteratorResult<unknown>) => void) | undefined;
  let done = false;
  return {
    push(item: unknown) {
      if (done) return;
      if (waiting !== undefined) {
        const w = waiting;
        waiting = undefined;
        w({ value: item, done: false });
      } else items.push(item);
    },
    end() {
      done = true;
      const w = waiting;
      waiting = undefined;
      w?.({ value: undefined, done: true });
    },
    next(): Promise<IteratorResult<unknown>> {
      const item = items.shift();
      if (item !== undefined) return Promise.resolve({ value: item, done: false });
      if (done) return Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve) => {
        waiting = resolve;
      });
    },
    get ended() {
      return done;
    },
  };
};

interface FakeChild {
  readonly prompts: SDKUserMessage[];
  readonly emit: (frame: unknown) => void;
  interrupts: number;
  readonly closed: () => boolean;
  /** The process exits: its stdout ends. */
  readonly exit: () => void;
  /** The permission modes the adapter set on the open child (`setPermissionMode`). */
  readonly modes: string[];
  /** The uuid of the last prompt (the running turn's). */
  readonly lastUuid: () => string;
}

/** The fake CLI: `onPrompt` answers each user message the adapter pushes. */
const makeFakeCli = (onPrompt: (child: FakeChild, msg: SDKUserMessage, index: number) => void) => {
  const children: FakeChild[] = [];
  const options: Array<Parameters<QueryFn>[0]["options"]> = [];
  const query: QueryFn = ({ prompt, options: opts }) => {
    options.push(opts);
    const out = makeOut();
    /** Background tasks running in this child: task id → its launching call. */
    const running = new Map<string, string>();
    const child: FakeChild = {
      prompts: [],
      emit: (frame) => {
        const f = frame as { subtype?: string; task_id?: string; tool_use_id?: string };
        if (f.subtype === "task_started" && f.task_id !== undefined) running.set(f.task_id, f.tool_use_id ?? "");
        if (f.subtype === "task_notification" && f.task_id !== undefined) running.delete(f.task_id);
        out.push(frame);
      },
      interrupts: 0,
      closed: () => out.ended,
      exit: () => out.end(),
      modes: [],
      lastUuid: () => child.prompts.at(-1)?.uuid ?? "",
    };
    children.push(child);
    opts?.abortController?.signal.addEventListener("abort", () => out.end());
    void (async () => {
      for await (const msg of prompt as AsyncIterable<SDKUserMessage>) {
        child.prompts.push(msg);
        onPrompt(child, msg, child.prompts.length - 1);
      }
      // Stdin closed: the CLI exits.
      out.end();
    })();
    const q = {
      next: () => out.next(),
      return: async () => {
        out.end();
        return { value: undefined, done: true };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
      // As the real CLI: an interrupt ends the main agent's turn with an error result, and kills
      // every background task too unless the consumer declared `perTaskStopAffordance`.
      interrupt: async () => {
        child.interrupts += 1;
        if (opts?.perTaskStopAffordance !== true) {
          for (const [taskId, toolUseId] of [...running]) child.emit(taskNotification(taskId, toolUseId, "stopped"));
        }
        child.emit(errorResult([child.lastUuid()]));
      },
      stopTask: async (taskId: string) => {
        const toolUseId = running.get(taskId);
        if (toolUseId !== undefined) child.emit(taskNotification(taskId, toolUseId, "stopped"));
      },
      close: () => out.end(),
      setPermissionMode: async (mode: string) => {
        child.modes.push(mode);
      },
    };
    return q as unknown as Query;
  };
  return { query, children, options };
};

const frameIds = () => ({ uuid: randomUUID(), session_id: SID });

const assistant = (content: unknown[]) => ({
  type: "assistant",
  message: {
    id: `msg_${randomUUID()}`,
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-6",
    content,
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  },
  parent_tool_use_id: null,
  ...frameIds(),
});
const text = (t: string) => assistant([{ type: "text", text: t }]);
const agentCall = (toolUseId: string, description: string) =>
  assistant([{ type: "tool_use", id: toolUseId, name: "Agent", input: { description, prompt: "go", run_in_background: true } }]);
const toolResult = (toolUseId: string, output: string) => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: output }] },
  parent_tool_use_id: null,
  ...frameIds(),
});
const taskStarted = (taskId: string, toolUseId: string, description: string) => ({
  type: "system",
  subtype: "task_started",
  task_id: taskId,
  tool_use_id: toolUseId,
  description,
  task_type: "local_agent",
  subagent_type: "general-purpose",
  is_backgrounded: true,
  ...frameIds(),
});
const taskNotification = (taskId: string, toolUseId: string, status: "completed" | "failed" | "stopped") => ({
  type: "system",
  subtype: "task_notification",
  task_id: taskId,
  tool_use_id: toolUseId,
  status,
  output_file: "",
  summary: "",
  ...frameIds(),
});
const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, service_tier: "standard" };
let cost = 0;
const modelUsage = () => {
  cost += 0.01;
  return {
    sonnet: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: cost, contextWindow: 200000, maxOutputTokens: 64000 },
  };
};
const result = (uuids: string[] | undefined, reply: string) => ({
  type: "result",
  subtype: "success",
  duration_ms: 10,
  duration_api_ms: 10,
  is_error: false,
  num_turns: 1,
  result: reply,
  stop_reason: "end_turn",
  total_cost_usd: cost,
  usage,
  modelUsage: modelUsage(),
  permission_denials: [],
  ...(uuids === undefined ? {} : { user_message_uuid: uuids.at(-1), user_message_uuids: uuids }),
  ...frameIds(),
});
const errorResult = (uuids: string[]) => ({
  type: "result",
  subtype: "error_during_execution",
  duration_ms: 10,
  duration_api_ms: 10,
  is_error: true,
  num_turns: 1,
  stop_reason: null,
  total_cost_usd: cost,
  usage,
  modelUsage: modelUsage(),
  permission_denials: [],
  errors: ["Interrupted"],
  user_message_uuid: uuids.at(-1),
  user_message_uuids: uuids,
  ...frameIds(),
});

const ctxFor = (over: Partial<TurnContext> = {}): TurnContext => ({
  threadId: THREAD,
  turnId: randomUUID(),
  cwd: "/tmp/project",
  model: "default",
  resumeSessionId: null,
  usageBaseline: null,
  input: { text: "hello", attachments: [] },
  approve: () => Effect.succeed("allow" as const),
  isOutsideCwd: () => false,
  account: { id: "acc-1", kind: "claude", configDir: "/tmp/acc-1" } as TurnContext["account"],
  sandbox: null,
  agentEnv: {},
  ...over,
});

const collect = (stream: Stream.Stream<AgentEvent, unknown>) =>
  Effect.runPromise(Stream.runCollect(stream)).then((chunk) => [...chunk]);

/** Lets the fake child's frames flow through the adapter's pump. */
const flush = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * Waits for the fake CLI's `index`-th child. A turn with `turnToolServers` loads the real SDK
 * (a dynamic import) before it spawns, which a fixed `flush()` does not always cover.
 */
const childAt = async (cli: { readonly children: ReadonlyArray<unknown> }, index = 0): Promise<FakeChild> => {
  const deadline = Date.now() + 5_000;
  while (cli.children[index] === undefined) {
    if (Date.now() > deadline) throw new Error(`fake child ${index} was never spawned`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await flush();
  return cli.children[index] as FakeChild;
};

const types = (events: ReadonlyArray<AgentEvent>) => events.map((e) => e.type);
const subagentsOf = (events: ReadonlyArray<AgentEvent>) =>
  events.filter((e): e is SubagentSignal => e.type === "subagent").map((e) => [e.toolCallId, e.state, e.background]);

/** The ends the listener heard (its `running` signals are checked where they matter). */
const ends = (seen: { subagents: Array<[string, string, string, boolean]> }) =>
  seen.subagents.filter((s) => s[2] !== "running");

const listen = (adapter: ReturnType<typeof makeClaudeAdapter>) => {
  const seen = { subagents: [] as Array<[string, string, string, boolean]>, turns: [] as string[] };
  adapter.onBackground?.({
    subagent: (threadId, s) => seen.subagents.push([threadId, s.toolCallId, s.state, s.background]),
    turn: (threadId) => seen.turns.push(threadId),
  });
  return seen;
};

test("turns reuse one child; a background subagent outlives its turn and its result opens an unprompted turn", async () => {
  const cli = makeFakeCli((child, msg, index) => {
    if (index === 0) {
      child.emit(agentCall("tu1", "Review the diff"));
      child.emit(taskStarted("task1", "tu1", "Review the diff"));
      child.emit(toolResult("tu1", "Async agent launched"));
      child.emit(text("Started a reviewer."));
      child.emit(result([msg.uuid as string], "Started a reviewer."));
    } else {
      child.emit(text("You're welcome."));
      child.emit(result([msg.uuid as string], "You're welcome."));
    }
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  const seen = listen(adapter);

  const first = await collect(adapter.startTurn(ctxFor({ input: { text: "review it", attachments: [] } })));
  expect(types(first)).toContain("tool-call");
  expect(types(first)).toContain("tool-result");
  // With a listener, the lifecycle goes to it as frames arrive, not through the turn's stream.
  expect(subagentsOf(first)).toEqual([]);
  expect(seen.subagents).toEqual([[THREAD, "tu1", "running", true]]);
  expect(first.at(-1)?.type).toBe("turn-completed");
  // The turn ended; the child did not.
  expect(cli.children).toHaveLength(1);
  expect(cli.children[0]?.closed()).toBe(false);

  // Between turns: the subagent ends, then the agent answers its notification on its own.
  cli.children[0]?.emit(taskNotification("task1", "tu1", "completed"));
  await flush();
  expect(ends(seen)).toEqual([[THREAD, "tu1", "done", true]]);
  expect(adapter.pendingTurn?.(THREAD)).toBe(false);
  cli.children[0]?.emit(text("The reviewer found nothing."));
  cli.children[0]?.emit(result(undefined, "The reviewer found nothing."));
  await flush();
  expect(seen.turns).toEqual([THREAD]);
  expect(adapter.pendingTurn?.(THREAD)).toBe(true);

  const unprompted = await collect(
    adapter.startTurn(ctxFor({ unprompted: true, resumeSessionId: SID, input: { text: "", attachments: [] } })),
  );
  expect(unprompted.filter((e) => e.type === "text-delta").map((e) => (e as { text: string }).text)).toEqual([
    "The reviewer found nothing.",
  ]);
  expect(unprompted.at(-1)?.type).toBe("turn-completed");
  expect(adapter.pendingTurn?.(THREAD)).toBe(false);

  // The next turn is pushed into the same child: no new spawn, no resume.
  const second = await collect(adapter.startTurn(ctxFor({ resumeSessionId: SID, input: { text: "thanks", attachments: [] } })));
  expect(second.at(-1)?.type).toBe("turn-completed");
  expect(cli.children).toHaveLength(1);
  expect(cli.children[0]?.prompts.map((p) => (p.message.content as Array<{ text?: string }>)[0]?.text)).toEqual([
    "review it",
    "thanks",
  ]);
  // A usage row per turn, each differenced within the one session.
  expect(types(second).filter((t) => t === "usage")).toHaveLength(1);
});

test("a stop interrupts the turn, not the child: a running background subagent goes on and ends later", async () => {
  const cli = makeFakeCli((child, msg, index) => {
    if (index === 0) {
      child.emit(agentCall("tu1", "Long review"));
      child.emit(taskStarted("task1", "tu1", "Long review"));
      child.emit(toolResult("tu1", "Async agent launched"));
      child.emit(result([msg.uuid as string], "Launched."));
    } else {
      // The second turn works until it is stopped.
      child.emit(text("Thinking hard"));
    }
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  const seen = listen(adapter);
  await collect(adapter.startTurn(ctxFor()));

  const second = collect(adapter.startTurn(ctxFor({ resumeSessionId: SID, input: { text: "and then?", attachments: [] } })));
  await flush();
  await Effect.runPromise(adapter.interrupt(THREAD));
  const events = await second;
  expect(events.at(-1)?.type).toBe("turn-failed");
  expect(cli.children[0]?.interrupts).toBe(1);
  // The child (and with it the subagent) is still there.
  expect(cli.children).toHaveLength(1);
  expect(cli.children[0]?.closed()).toBe(false);
  expect(ends(seen)).toEqual([]);

  // Spared because the session declares the per-task stop affordance (the CLI kills them otherwise).
  expect(cli.options[0]?.perTaskStopAffordance).toBe(true);

  cli.children[0]?.emit(taskNotification("task1", "tu1", "completed"));
  await flush();
  expect(ends(seen)).toEqual([[THREAD, "tu1", "done", true]]);
});

test("one background subagent is stopped on its own; closing the thread or all sessions ends the child", async () => {
  const cli = makeFakeCli((child, msg) => {
    child.emit(agentCall(`tu-${msg.uuid}`, "Review"));
    child.emit(taskStarted(`task-${msg.uuid}`, `tu-${msg.uuid}`, "Review"));
    child.emit(agentCall(`tu2-${msg.uuid}`, "Test"));
    child.emit(taskStarted(`task2-${msg.uuid}`, `tu2-${msg.uuid}`, "Test"));
    child.emit(result([msg.uuid as string], "Launched."));
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  const seen = listen(adapter);
  await collect(adapter.startTurn(ctxFor()));
  const uuid = cli.children[0]?.prompts[0]?.uuid as string;

  await Effect.runPromise(adapter.stopSubagent?.(THREAD, `task-${uuid}`) ?? Effect.void);
  await flush();
  expect(ends(seen)).toEqual([[THREAD, `tu-${uuid}`, "done", true]]);
  expect(cli.children[0]?.closed()).toBe(false);

  // The chat is deleted: its child goes, and the subagent still running in it ends.
  adapter.closeThread?.(THREAD);
  expect(cli.children[0]?.closed()).toBe(true);
  expect(ends(seen).at(-1)).toEqual([THREAD, `tu2-${uuid}`, "failed", true]);

  // Server shutdown closes every open session.
  await collect(adapter.startTurn(ctxFor({ threadId: "thread-2" })));
  adapter.closeAll?.();
  expect(cli.children[1]?.closed()).toBe(true);
  expect(adapter.pendingTurn?.("thread-2")).toBe(false);
});

test("a turn whose options changed gets a new child; a subagent still running in the old one ends with it", async () => {
  const cli = makeFakeCli((child, msg, index) => {
    if (index === 0) {
      child.emit(agentCall("tu1", "Review"));
      child.emit(taskStarted("task1", "tu1", "Review"));
      child.emit(toolResult("tu1", "Async agent launched"));
    }
    child.emit(result([msg.uuid as string], "ok"));
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  const seen = listen(adapter);
  await collect(adapter.startTurn(ctxFor()));
  // The thread moved to another account: the child cannot carry on.
  const moved = await collect(
    adapter.startTurn(ctxFor({ resumeSessionId: SID, account: { id: "acc-2", kind: "claude", configDir: "/tmp/acc-2" } as TurnContext["account"] })),
  );
  expect(moved.at(-1)?.type).toBe("turn-completed");
  expect(cli.children).toHaveLength(2);
  expect(cli.children[0]?.closed()).toBe(true);
  expect(ends(seen)).toEqual([[THREAD, "tu1", "failed", true]]);
  // A turn that does not resume the open session (a fresh start) also gets a new child.
  await collect(adapter.startTurn(ctxFor({ resumeSessionId: null, account: { id: "acc-2", kind: "claude", configDir: "/tmp/acc-2" } as TurnContext["account"] })));
  expect(cli.children).toHaveLength(3);
});

test("a child that exits mid-turn ends the turn without a result; the next turn starts a new one", async () => {
  const cli = makeFakeCli((child, msg) => {
    if (cli.children.length === 1) {
      child.emit(text("partial"));
      child.exit();
      return;
    }
    child.emit(result([msg.uuid as string], "ok"));
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  const first = await collect(adapter.startTurn(ctxFor()));
  expect(first.some((e) => e.type === "turn-completed" || e.type === "turn-failed")).toBe(false);
  const next = await collect(adapter.startTurn(ctxFor({ resumeSessionId: SID })));
  expect(next.at(-1)?.type).toBe("turn-completed");
  expect(cli.children).toHaveLength(2);
});

test("a message sent while the agent answers a notification is not ended by that answer's result", async () => {
  const cli = makeFakeCli((child, msg, index) => {
    if (index === 0) {
      child.emit(agentCall("tu1", "Review"));
      child.emit(taskStarted("task1", "tu1", "Review"));
      child.emit(toolResult("tu1", "Async agent launched"));
      child.emit(result([msg.uuid as string], "Launched."));
    }
    // Later prompts are answered by the test itself.
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  listen(adapter);
  await collect(adapter.startTurn(ctxFor()));
  const child = cli.children[0] as FakeChild;

  // The agent's own answer to the notification is buffered, result included, when a message is sent.
  child.emit(taskNotification("task1", "tu1", "completed"));
  child.emit(text("Notification answer."));
  child.emit(result(undefined, "Notification answer."));
  await flush();
  expect(adapter.pendingTurn?.(THREAD)).toBe(true);
  const turn = collect(adapter.startTurn(ctxFor({ resumeSessionId: SID, input: { text: "next", attachments: [] } })));
  await flush();
  // The message reached the child, and the buffered result did not end its turn.
  expect(child.prompts).toHaveLength(2);
  // More of the agent's own work (no uuid) arrives while the turn is attached: not its end either.
  child.emit(text("More notification work."));
  child.emit(result(undefined, "More notification work."));
  await flush();
  child.emit(text("The real reply."));
  child.emit(result([child.lastUuid()], "The real reply."));
  const events = await turn;
  expect(events.filter((e) => e.type === "turn-completed" || e.type === "turn-failed")).toHaveLength(1);
  expect(events.at(-1)?.type).toBe("turn-completed");
  expect(events.filter((e) => e.type === "text-delta").map((e) => (e as { text: string }).text)).toEqual([
    "Notification answer.",
    "More notification work.",
    "The real reply.",
  ]);
  expect(adapter.pendingTurn?.(THREAD)).toBe(false);
});

test("an unprompted turn never runs in a child whose options no longer match the thread", async () => {
  const cli = makeFakeCli((child, msg) => {
    child.emit(agentCall("tu1", "Review"));
    child.emit(taskStarted("task1", "tu1", "Review"));
    child.emit(result([msg.uuid as string], "Launched."));
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  const seen = listen(adapter);
  await collect(adapter.startTurn(ctxFor()));
  const child = cli.children[0] as FakeChild;
  child.emit(taskNotification("task1", "tu1", "completed"));
  child.emit(text("Answer to the notification."));
  await flush();
  expect(adapter.pendingTurn?.(THREAD)).toBe(true);
  // The owner switched the sandbox on meanwhile: the child still runs unsandboxed.
  const events = await collect(
    adapter.startTurn(
      ctxFor({ unprompted: true, resumeSessionId: SID, sandbox: { allowWrite: ["/tmp/project"], denyWrite: [], denyRead: [], allowRead: [] }, input: { text: "", attachments: [] } }),
    ),
  );
  expect(events).toEqual([{ type: "turn-completed" }]);
  expect(child.closed()).toBe(true);
  expect(adapter.pendingTurn?.(THREAD)).toBe(false);
  expect(ends(seen)).toEqual([[THREAD, "tu1", "done", true]]);
});

test("an idle child closes soon; one with a background subagent waits for its end", async () => {
  const cli = makeFakeCli((child, msg) => {
    // Only the first thread's turn launches a subagent.
    if (child === cli.children[0]) {
      child.emit(agentCall("tu1", "Review"));
      child.emit(taskStarted("task1", "tu1", "Review"));
    }
    child.emit(result([msg.uuid as string], "ok"));
  });
  const adapter = makeClaudeAdapter({ query: cli.query, idleCloseMs: 20 });
  listen(adapter);
  await collect(adapter.startTurn(ctxFor()));
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(cli.children[0]?.closed()).toBe(false);
  cli.children[0]?.emit(taskNotification("task1", "tu1", "completed"));
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(cli.children[0]?.closed()).toBe(true);

  // A plain turn with nothing left running: its child goes shortly after.
  await collect(adapter.startTurn(ctxFor({ threadId: "thread-plain" })));
  expect(cli.children[1]?.closed()).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(cli.children[1]?.closed()).toBe(true);
});

test("a quick subagent's end that arrives before its start was mapped still ends it", async () => {
  const cli = makeFakeCli((child, msg) => {
    // All at once: the turn's frames are mapped as the engine pulls them, later than they arrive.
    child.emit(agentCall("tu1", "Quick"));
    child.emit(taskStarted("task1", "tu1", "Quick"));
    child.emit(toolResult("tu1", "Async agent launched"));
    child.emit(result([msg.uuid as string], "ok"));
    child.emit(taskNotification("task1", "tu1", "completed"));
  });
  const adapter = makeClaudeAdapter({ query: cli.query, idleCloseMs: 20 });
  const seen = listen(adapter);
  // The engine is slow to pull (a DB write): every frame has arrived before the first is mapped.
  const lagging = adapter.startTurn(ctxFor()).pipe(Stream.tap(() => Effect.sleep("30 millis")));
  const events = await collect(lagging);
  await flush();
  // In arrival order: the start never reaches the sidebar after the end (which would revive it).
  expect(subagentsOf(events)).toEqual([]);
  expect(seen.subagents).toEqual([
    [THREAD, "tu1", "running", true],
    [THREAD, "tu1", "done", true],
  ]);
  // Nothing is left running, so the child idles out.
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(cli.children[0]?.closed()).toBe(true);
});

test("without a listener (a replay), the turn's stream carries the subagent lifecycle", async () => {
  const cli = makeFakeCli((child, msg) => {
    child.emit(agentCall("tu1", "Review"));
    child.emit(taskStarted("task1", "tu1", "Review"));
    child.emit(taskNotification("task1", "tu1", "completed"));
    child.emit(result([msg.uuid as string], "ok"));
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  const events = await collect(adapter.startTurn(ctxFor()));
  expect(subagentsOf(events)).toEqual([
    ["tu1", "running", true],
    ["tu1", "done", true],
  ]);
});

const VERDICT_TOOL = `mcp__${REVIEW_SERVER_NAME}__${REVIEW_TOOL_NAME}`;
const terminals = (events: ReadonlyArray<AgentEvent>) =>
  events.filter((e) => e.type === "turn-completed" || e.type === "turn-failed");
const textsOf = (events: ReadonlyArray<AgentEvent>) =>
  events.filter((e) => e.type === "text-delta").map((e) => (e as { text: string }).text);

test("a card review's turn holds for its background reviewers: their results and the verdict come in that turn", async () => {
  const cli = makeFakeCli((child, msg) => {
    for (const n of [1, 2, 3]) {
      child.emit(agentCall(`tu${n}`, `Reviewer ${n}`));
      child.emit(taskStarted(`task${n}`, `tu${n}`, `Reviewer ${n}`));
      child.emit(toolResult(`tu${n}`, "Async agent launched"));
    }
    child.emit(text("Three reviewers are on it."));
    child.emit(result([msg.uuid as string], "Three reviewers are on it."));
  });
  const adapter = makeClaudeAdapter({ query: cli.query, holdSettleMs: 5_000 });
  const seen = listen(adapter);
  // The verdict tool asks the gate as any tool does: the turn that answers is the run's own.
  const askedUnder: string[] = [];
  const reviewTurn = ctxFor({
    holdForBackground: true,
    approve: (ask) =>
      Effect.sync(() => {
        askedUnder.push(`${ask.toolName}@${reviewTurn.turnId}`);
        return "allow" as const;
      }),
  });
  let ended = false;
  const turn = collect(adapter.startTurn(reviewTurn)).then((events) => {
    ended = true;
    return events;
  });
  await flush();
  // Its own result came, but three reviewers still run: the turn (and with it the run) goes on.
  expect(ended).toBe(false);
  const child = cli.children[0] as FakeChild;

  // The first reviewer ends; the agent reads its result (a turn the CLI starts itself).
  child.emit(taskNotification("task1", "tu1", "completed"));
  child.emit(text("Reviewer 1: no issues."));
  child.emit(result(undefined, "Reviewer 1: no issues."));
  await flush();
  expect(ended).toBe(false);

  // The other two end; the agent submits the verdict in the same turn.
  child.emit(taskNotification("task2", "tu2", "completed"));
  child.emit(taskNotification("task3", "tu3", "completed"));
  child.emit(assistant([{ type: "tool_use", id: "verdict", name: VERDICT_TOOL, input: { verdict: "approve" } }]));
  const decision = await cli.options[0]?.canUseTool?.(VERDICT_TOOL, { verdict: "approve" }, {
    toolUseID: "verdict",
    signal: new AbortController().signal,
  } as never);
  child.emit(toolResult("verdict", "Review recorded."));
  child.emit(text("Approved."));
  child.emit(result(undefined, "Approved."));
  const events = await turn;

  expect(decision).toMatchObject({ behavior: "allow" });
  expect(askedUnder).toEqual([`${VERDICT_TOOL}@${reviewTurn.turnId}`]);
  expect(textsOf(events)).toEqual(["Three reviewers are on it.", "Reviewer 1: no issues.", "Approved."]);
  expect(events.some((e) => e.type === "tool-call" && e.name === VERDICT_TOOL)).toBe(true);
  // One terminal, at the very end: the engine records one turn for the run.
  expect(terminals(events)).toEqual([{ type: "turn-completed" }]);
  expect(events.at(-1)?.type).toBe("turn-completed");
  expect(ends(seen).map((e) => e[1])).toEqual(["tu1", "tu2", "tu3"]);
  // Nothing was lost to an unprompted turn, and the child is still the same one.
  expect(adapter.pendingTurn?.(THREAD)).toBe(false);
  expect(cli.children).toHaveLength(1);
});

test("a held turn ends on its own result when its subagents end and the agent starts no answer", async () => {
  const cli = makeFakeCli((child, msg) => {
    child.emit(agentCall("tu1", "Test run"));
    child.emit(taskStarted("task1", "tu1", "Test run"));
    child.emit(toolResult("tu1", "Async agent launched"));
    child.emit(result([msg.uuid as string], "Waiting."));
  });
  const adapter = makeClaudeAdapter({ query: cli.query, holdSettleMs: 20 });
  listen(adapter);
  const turn = collect(adapter.startTurn(ctxFor({ holdForBackground: true })));
  await flush();
  cli.children[0]?.emit(taskNotification("task1", "tu1", "completed"));
  const events = await turn;
  expect(terminals(events)).toEqual([{ type: "turn-completed" }]);
});

test("a Stop ends a held turn at once; its background subagents go on", async () => {
  const cli = makeFakeCli((child, msg) => {
    child.emit(agentCall("tu1", "Review"));
    child.emit(taskStarted("task1", "tu1", "Review"));
    child.emit(toolResult("tu1", "Async agent launched"));
    child.emit(result([msg.uuid as string], "Waiting."));
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  const seen = listen(adapter);
  const turn = collect(adapter.startTurn(ctxFor({ holdForBackground: true })));
  await flush();
  await Effect.runPromise(adapter.interrupt(THREAD));
  const events = await turn;
  expect(terminals(events)).toEqual([{ type: "turn-completed" }]);
  expect(cli.children[0]?.closed()).toBe(false);
  expect(ends(seen)).toEqual([]);
});

test("without the hold, a turn ends on its own result while its background subagents run", async () => {
  const cli = makeFakeCli((child, msg) => {
    child.emit(agentCall("tu1", "Review"));
    child.emit(taskStarted("task1", "tu1", "Review"));
    child.emit(result([msg.uuid as string], "Launched."));
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  listen(adapter);
  const events = await collect(adapter.startTurn(ctxFor()));
  expect(terminals(events)).toEqual([{ type: "turn-completed" }]);
});

test("a held turn does not settle while the agent's answer has a tool call open", async () => {
  const cli = makeFakeCli((child, msg) => {
    for (const n of [1, 2, 3]) {
      child.emit(agentCall(`tu${n}`, `Reviewer ${n}`));
      child.emit(taskStarted(`task${n}`, `tu${n}`, `Reviewer ${n}`));
      child.emit(toolResult(`tu${n}`, "Async agent launched"));
    }
    child.emit(result([msg.uuid as string], "Waiting."));
  });
  const adapter = makeClaudeAdapter({ query: cli.query, holdSettleMs: 20 });
  listen(adapter);
  let ended = false;
  const turn = collect(adapter.startTurn(ctxFor({ holdForBackground: true }))).then((events) => {
    ended = true;
    return events;
  });
  await flush();
  const child = cli.children[0] as FakeChild;
  // Reviewer 1 ends; the agent answers it with a long Bash (the e2e suite, say).
  child.emit(taskNotification("task1", "tu1", "completed"));
  child.emit(assistant([{ type: "tool_use", id: "bash1", name: "Bash", input: { command: "e2e" } }]));
  // Reviewers 2 and 3 end while the Bash runs: nothing runs in the background any more.
  child.emit(taskNotification("task2", "tu2", "completed"));
  child.emit(taskNotification("task3", "tu3", "completed"));
  await new Promise((resolve) => setTimeout(resolve, 80));
  expect(ended).toBe(false);
  // The Bash returns and the answer ends: so does the turn, on that answer's result.
  child.emit(toolResult("bash1", "all green"));
  child.emit(text("All three reviewers and the suite agree."));
  child.emit(result(undefined, "done"));
  const events = await turn;
  expect(terminals(events)).toEqual([{ type: "turn-completed" }]);
  expect(textsOf(events)).toEqual(["All three reviewers and the suite agree."]);
});

test("a review's verdict through board_submit_review is accepted after its background reviewers finish", async () => {
  const cli = makeFakeCli((child, msg) => {
    for (const n of [1, 2]) {
      child.emit(agentCall(`tu${n}`, `Reviewer ${n}`));
      child.emit(taskStarted(`task${n}`, `tu${n}`, `Reviewer ${n}`));
      child.emit(toolResult(`tu${n}`, "Async agent launched"));
    }
    child.emit(result([msg.uuid as string], "Reviewers launched."));
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  listen(adapter);
  // The board's side, as the engine has it: the review run is live while its turn runs, and its
  // verdict server is built for that run's own turn (each turn gets its own).
  const reviewTurnId = randomUUID();
  const run = { turnId: reviewTurnId, live: true, report: null as unknown };
  const verdictServerFor = (boundTurnId: string) =>
    reviewToolServer((report) =>
      Effect.sync(() => {
        const refusal = submitRefusal({ live: run.live, sameTurn: run.turnId === boundTurnId, submitted: run.report !== null });
        if (refusal !== null) return { text: refusal, isError: true };
        run.report = report;
        return { text: "Review recorded.", isError: false };
      }),
    );
  const turn = collect(
    adapter.startTurn(ctxFor({ turnId: reviewTurnId, holdForBackground: true, turnToolServers: [verdictServerFor(reviewTurnId)] })),
  ).then((events) => {
    run.live = false;
    return events;
  });
  const child = await childAt(cli);
  child.emit(taskNotification("task1", "tu1", "completed"));
  child.emit(taskNotification("task2", "tu2", "completed"));
  // The agent's answer to its reviewers: it calls the verdict tool, through the session's own
  // in-process server (built on the turn's first start), as the CLI would.
  child.emit(assistant([{ type: "tool_use", id: "verdict", name: `mcp__${REVIEW_SERVER_NAME}__${REVIEW_TOOL_NAME}`, input: {} }]));
  const config = cli.options[0]?.mcpServers?.[REVIEW_SERVER_NAME] as { instance: { connect: (t: unknown) => Promise<void> } };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await config.instance.connect(serverSide);
  const client = new Client({ name: "fake-cli", version: "1.0.0" });
  await client.connect(clientSide);
  const outcome = await client.callTool({
    name: REVIEW_TOOL_NAME,
    arguments: { verdict: "approve", summary: "Both reviewers found nothing.", findings: "[]" },
  });
  child.emit(toolResult("verdict", "Review recorded."));
  child.emit(result(undefined, "Approved."));
  const events = await turn;

  // Accepted: the run was still live (its turn held) and the call came from its own turn.
  expect(outcome.isError).not.toBe(true);
  expect(outcome.content).toEqual([{ type: "text", text: "Review recorded." }]);
  expect(run.report).toMatchObject({ verdict: "approve" });
  expect(terminals(events)).toEqual([{ type: "turn-completed" }]);
  await client.close();
});

test("plan mode switched between turns is set on the open child, never a new one", async () => {
  const cli = makeFakeCli((child, msg) => {
    child.emit(agentCall(`tu-${msg.uuid}`, "Background work"));
    child.emit(taskStarted(`task-${msg.uuid}`, `tu-${msg.uuid}`, "Background work"));
    child.emit(result([msg.uuid as string], "ok"));
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  listen(adapter);
  await collect(adapter.startTurn(ctxFor({ planMode: true })));
  expect(cli.options[0]?.permissionMode).toBe("plan");
  // The plan was approved: the next turn runs in the default mode, in the same child, so the
  // background subagent the first turn started goes on.
  await collect(adapter.startTurn(ctxFor({ resumeSessionId: SID })));
  expect(cli.children).toHaveLength(1);
  expect(cli.children[0]?.modes).toEqual(["default"]);
  expect(cli.children[0]?.closed()).toBe(false);
});

/** C1 §8: an adapter whose `endProcessTree` records each call and whether the child was still open then. */
const withTreeEnd = (cli: ReturnType<typeof makeFakeCli>) => {
  const ended: Array<{ threadId: string; childOpen: boolean }> = [];
  const adapter = makeClaudeAdapter({
    query: cli.query,
    endProcessTree: async (threadId) => {
      ended.push({ threadId, childOpen: cli.children[0]?.closed() === false });
    },
  });
  return { adapter, ended };
};

/** A turn that never ends on its own (the CLI streams text, then hangs), cut from outside. */
const cutTurn = async (adapter: ReturnType<typeof makeClaudeAdapter>, cli: ReturnType<typeof makeFakeCli>, over: Partial<TurnContext>) => {
  const fiber = Effect.runFork(Stream.runCollect(adapter.startTurn(ctxFor(over))));
  await childAt(cli);
  await Effect.runPromise(Fiber.interrupt(fiber));
  await flush();
};

test("a card turn cut from outside ends its process tree while the child still runs, then closes the session", async () => {
  const cli = makeFakeCli((child) => child.emit(text("working")));
  const { adapter, ended } = withTreeEnd(cli);
  await cutTurn(adapter, cli, { cardTurn: true });
  expect(ended).toEqual([{ threadId: THREAD, childOpen: true }]);
  expect(cli.children[0]?.closed()).toBe(true);
});

test("a card turn that ends on its own result keeps its session and its tree", async () => {
  const cli = makeFakeCli((child, msg) => child.emit(result([msg.uuid as string], "done")));
  const { adapter, ended } = withTreeEnd(cli);
  const events = await collect(adapter.startTurn(ctxFor({ cardTurn: true })));
  expect(events.at(-1)?.type).toBe("turn-completed");
  expect(ended).toEqual([]);
  expect(cli.children[0]?.closed()).toBe(false);
});

test("an owner chat's cut turn closes its child as before, without a tree end", async () => {
  const cli = makeFakeCli((child) => child.emit(text("working")));
  const { adapter, ended } = withTreeEnd(cli);
  await cutTurn(adapter, cli, {});
  expect(ended).toEqual([]);
  expect(cli.children[0]?.closed()).toBe(true);
});

test("a tree end that rejects still closes the card turn's session", async () => {
  const cli = makeFakeCli((child) => child.emit(text("working")));
  const adapter = makeClaudeAdapter({ query: cli.query, endProcessTree: () => Promise.reject(new Error("ps gone")) });
  await cutTurn(adapter, cli, { cardTurn: true });
  expect(cli.children[0]?.closed()).toBe(true);
});

/*
 * R9-2: a login failure ends the attempt at once, and the CLI sends nothing more. The real CLI
 * shuts down gracefully on SIGTERM (~0.6 s, exit 143) and its 401 retry timer still fires in that
 * time, so a SIGTERM let one more request reach the API after the turn had failed (the flaky e2e
 * `cli-login-required-no-fallback`). The stand-in child here outlives SIGTERM the same way: only a
 * SIGKILL ends it.
 */
const OUTLIVES_SIGTERM = "process.on('SIGTERM', () => {}); setInterval(() => process.stdout.write('.'), 10); process.stdout.write('ready');";

/** A 401 `api_retry` frame, as the CLI reports a rejected credential while it backs off. */
const loginRetry = (attempt: number) => ({
  type: "system",
  subtype: "api_retry",
  attempt,
  max_retries: 10,
  retry_delay_ms: 2_000,
  error_status: 401,
  error: "authentication_failed",
  ...frameIds(),
});

/** The fake CLI, with a real child spawned through the adapter's own `spawnClaudeCodeProcess`. */
const makeSpawningCli = () => {
  const procs: ChildProcess[] = [];
  const cli = makeFakeCli((child) => {
    // The credential is refused once the child runs (its SIGTERM handler is in place).
    const proc = procs.at(-1)!;
    proc.stdout!.once("data", () => {
      child.emit(loginRetry(1));
      child.emit(loginRetry(2));
    });
  });
  const query: QueryFn = (args) => {
    const spawnChild = args.options?.spawnClaudeCodeProcess;
    if (spawnChild === undefined) throw new Error("the adapter passed no spawnClaudeCodeProcess");
    const signal = args.options?.abortController?.signal ?? new AbortController().signal;
    const proc = spawnChild({ command: process.execPath, args: ["-e", OUTLIVES_SIGTERM], cwd: tmpdir(), env: { PATH: process.env.PATH }, signal }) as unknown as ChildProcess;
    // As the SDK does: the session's abort reports an `AbortError` on the child, never thrown.
    proc.on("error", () => undefined);
    procs.push(proc);
    return cli.query(args);
  };
  return { ...cli, query, procs };
};

/** How the child ended, or `alive` when it still runs after `ms`. */
const exitOf = (proc: ChildProcess, ms: number): Promise<NodeJS.Signals | number | "alive"> =>
  proc.exitCode !== null || proc.signalCode !== null
    ? Promise.resolve(proc.signalCode ?? proc.exitCode!)
    : new Promise((resolve) => {
        const timer = setTimeout(() => resolve("alive"), ms);
        proc.once("exit", (code, signal) => {
          clearTimeout(timer);
          resolve(signal ?? code ?? "alive");
        });
      });

const failedTurn = (adapter: ReturnType<typeof makeClaudeAdapter>, over: Partial<TurnContext> = {}) =>
  Effect.runPromise(Stream.runCollect(adapter.startTurn(ctxFor(over))).pipe(Effect.exit));

test("a login failure SIGKILLs the claude child before the turn ends: a CLI shutting down on SIGTERM cannot retry", async () => {
  const cli = makeSpawningCli();
  try {
    const adapter = makeClaudeAdapter({ query: cli.query });
    const exit = await failedTurn(adapter);
    expect(exit._tag).toBe("Failure");
    const proc = cli.procs[0]!;
    // The turn's stream has ended: by now the child was signalled, so it can send nothing more.
    expect(await exitOf(proc, 3_000)).toBe("SIGKILL");
  } finally {
    for (const p of cli.procs) p.kill("SIGKILL");
  }
});

test("a login failure in an owner chat freezes the child, ends its process tree, then SIGKILLs it", async () => {
  const cli = makeSpawningCli();
  try {
    const walked: Array<{ threadId: string; childAlive: boolean; childStopped: boolean }> = [];
    const adapter = makeClaudeAdapter({
      query: cli.query,
      endProcessTree: async (threadId) => {
        const proc = cli.procs[0]!;
        // Stopped (SIGSTOP) while the tree is walked: the child, which ticks every 10 ms while it
        // runs, writes nothing in this window, so it could send no request either.
        await new Promise((resolve) => setTimeout(resolve, 50));
        let ticks = 0;
        const count = () => (ticks += 1);
        proc.stdout!.on("data", count);
        await new Promise((resolve) => setTimeout(resolve, 200));
        proc.stdout!.off("data", count);
        walked.push({ threadId, childAlive: proc.exitCode === null && proc.signalCode === null, childStopped: ticks === 0 });
      },
    });
    await failedTurn(adapter);
    expect(walked).toEqual([{ threadId: THREAD, childAlive: true, childStopped: true }]);
    expect(await exitOf(cli.procs[0]!, 3_000)).toBe("SIGKILL");
  } finally {
    for (const p of cli.procs) p.kill("SIGKILL");
  }
});

// AFT-530: the CLI's suggested next message, after the turn's result.
const promptSuggestion = (suggestion: string) => ({ type: "prompt_suggestion", suggestion, ...frameIds() });

const listenSuggestions = (adapter: ReturnType<typeof makeClaudeAdapter>) => {
  const suggestions: Array<[string, string, string]> = [];
  adapter.onBackground?.({
    subagent: () => {},
    turn: () => {},
    suggestion: (threadId, turnId, text) => suggestions.push([threadId, turnId, text]),
  });
  return suggestions;
};

test("AFT-530: a turn with suggestNext asks the CLI for suggestions and reports the one after its result", async () => {
  const cli = makeFakeCli((child, msg) => {
    child.emit(text("Tests are written."));
    child.emit(result([msg.uuid as string], "Tests are written."));
    child.emit(promptSuggestion("Run the tests"));
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  const suggestions = listenSuggestions(adapter);
  const ctx = ctxFor({ suggestNext: true });
  const events = await collect(adapter.startTurn(ctx));
  await flush();
  expect(cli.options[0]?.promptSuggestions).toBe(true);
  // Never a frame of the turn: the turn ended on its result.
  expect(events.at(-1)?.type).toBe("turn-completed");
  expect(suggestions).toEqual([[THREAD, ctx.turnId, "Run the tests"]]);
});

test("AFT-530: without suggestNext, no suggestions are asked for and a stray one is dropped", async () => {
  const cli = makeFakeCli((child, msg) => {
    child.emit(text("Done."));
    child.emit(result([msg.uuid as string], "Done."));
    child.emit(promptSuggestion("Commit this"));
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  const suggestions = listenSuggestions(adapter);
  await collect(adapter.startTurn(ctxFor()));
  await flush();
  expect(cli.options[0]?.promptSuggestions).toBeUndefined();
  expect(suggestions).toEqual([]);
});

test("AFT-530: a stopped turn (error result) reports no suggestion", async () => {
  const cli = makeFakeCli((child, msg) => {
    child.emit(errorResult([msg.uuid as string]));
    child.emit(promptSuggestion("Try again"));
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  const suggestions = listenSuggestions(adapter);
  await collect(adapter.startTurn(ctxFor({ suggestNext: true })));
  await flush();
  expect(suggestions).toEqual([]);
});

// AFT-571: a background `Bash` command (task type `local_bash`).
const bashCall = (toolUseId: string, command: string) =>
  assistant([{ type: "tool_use", id: toolUseId, name: "Bash", input: { command, run_in_background: true } }]);
const shellStarted = (taskId: string, toolUseId: string, command: string) => ({
  ...taskStarted(taskId, toolUseId, command),
  task_type: "local_bash",
  subagent_type: undefined,
});

test("AFT-571: a background shell keeps the idle child, is reported to the listener, and a closed session says so first", async () => {
  const cli = makeFakeCli((child, msg) => {
    child.emit(bashCall("tb1", "pnpm build"));
    child.emit(shellStarted("shell1", "tb1", "pnpm build"));
    child.emit(toolResult("tb1", "Command running in background with ID: shell1. Output is being written to: /tmp/shell1.output"));
    child.emit(agentCall("ta1", "Review"));
    child.emit(taskStarted("task1", "ta1", "Review"));
    child.emit(result([msg.uuid as string], "Started."));
  });
  const adapter = makeClaudeAdapter({ query: cli.query, idleCloseMs: 20 });
  const heard: string[] = [];
  adapter.onBackground?.({
    subagent: (_t, s) => heard.push(`subagent ${s.toolCallId} ${s.state}`),
    turn: () => {},
    job: (_t, s) => heard.push(`shell ${s.toolCallId} ${s.state}${s.outputFile === undefined ? "" : ` ${s.outputFile}`}`),
    sessionEnded: (t) => heard.push(`ended ${t}`),
  });
  await collect(adapter.startTurn(ctxFor()));
  expect(heard).toContain("shell tb1 running");
  // The subagent ends; the shell still runs: the child stays (closing it would cut the build).
  cli.children[0]?.emit(taskNotification("task1", "ta1", "completed"));
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(cli.children[0]?.closed()).toBe(false);
  // The shell ends: its end (with its log) is reported, and the idle child goes.
  cli.children[0]?.emit({ ...taskNotification("shell1", "tb1", "completed"), output_file: "/tmp/shell1.output" });
  await flush();
  expect(heard).toContain("shell tb1 done /tmp/shell1.output");
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(cli.children[0]?.closed()).toBe(true);
  expect(heard.at(-1)).toBe(`ended ${THREAD}`);

  // A session closed while a shell and a subagent run: `sessionEnded` comes before their end signals.
  heard.length = 0;
  await collect(adapter.startTurn(ctxFor()));
  adapter.closeThread?.(THREAD);
  expect(heard.filter((h) => !h.endsWith("running"))).toEqual([`ended ${THREAD}`, "subagent ta1 failed"]);
});

// AFT-612: a board run starts with a known, minimal setup; an owner chat keeps the full one.
test("a card run loads the project's settings and only its allowed plugins, never the owner's user config", async () => {
  const cli = makeFakeCli((child, msg) => child.emit(result([msg.uuid as string], "ok")));
  const adapter = makeClaudeAdapter({ query: cli.query });
  await collect(adapter.startTurn(ctxFor({ cardTurn: true, boardRunPlugins: ["/plugins/allowed"] })));
  const card = cli.options[0];
  // No "user" source: the owner's enabledPlugins (superpowers, context-mode, …), user hooks,
  // skills and CLAUDE.md are not read; only the allowed plugin folder is loaded.
  expect(card?.settingSources).toEqual(["project", "local"]);
  expect(card?.plugins).toEqual([{ type: "local", path: "/plugins/allowed" }]);
  adapter.closeThread?.(THREAD);

  // Nothing allowed (the default): no plugin at all.
  const none = makeFakeCli((child, msg) => child.emit(result([msg.uuid as string], "ok")));
  const bare = makeClaudeAdapter({ query: none.query });
  await collect(bare.startTurn(ctxFor({ cardTurn: true, boardRunPlugins: [] })));
  expect(none.options[0]?.settingSources).toEqual(["project", "local"]);
  expect(none.options[0]?.plugins).toEqual([]);
  bare.closeThread?.(THREAD);

  // An owner chat: the whole user setup, as before.
  const chat = makeFakeCli((child, msg) => child.emit(result([msg.uuid as string], "ok")));
  const owner = makeClaudeAdapter({ query: chat.query });
  await collect(owner.startTurn(ctxFor()));
  expect(chat.options[0]?.settingSources).toEqual(["user", "project", "local"]);
  expect(chat.options[0]?.plugins).toBeUndefined();
  owner.closeThread?.(THREAD);
});

// AFT-612 review: a default-model board run keeps the owner's model and its settings.
test("a default-model card run keeps the owner's model and permission rules from the kept user settings", async () => {
  const cli = makeFakeCli((child, msg) => child.emit(result([msg.uuid as string], "ok")));
  const adapter = makeClaudeAdapter({ query: cli.query });
  const kept = { model: "opus", modelSettings: { opus: { autoCompactWindow: 1_000_000 } }, permissions: { allow: ["Bash(git status)"] } };
  await collect(adapter.startTurn(ctxFor({ cardTurn: true, boardRunPlugins: [], boardRunSettings: kept })));
  const opts = cli.options[0];
  expect(opts?.model).toBeUndefined();
  expect(opts?.settingSources).toEqual(["project", "local"]);
  expect(opts?.settings).toEqual(kept);
  adapter.closeThread?.(THREAD);
});

// AFT-618: changing boardRunPlugins or boardRunSettings replaces a warm session on the next turn.
test("toggling boardRunPlugins or changing boardRunSettings starts a new child instead of reusing the warm session", async () => {
  const cli = makeFakeCli((child, msg) => child.emit(result([msg.uuid as string], "ok")));
  const adapter = makeClaudeAdapter({ query: cli.query });
  await collect(adapter.startTurn(ctxFor({ cardTurn: true, boardRunPlugins: ["/plugins/a"], boardRunSettings: { model: "sonnet" } })));
  expect(cli.children).toHaveLength(1);
  // Same plugins and settings: reuses the open session.
  await collect(adapter.startTurn(ctxFor({ cardTurn: true, resumeSessionId: SID, boardRunPlugins: ["/plugins/a"], boardRunSettings: { model: "sonnet" } })));
  expect(cli.children).toHaveLength(1);
  // Unticking the plugin starts a fresh child with the new list.
  await collect(adapter.startTurn(ctxFor({ cardTurn: true, resumeSessionId: SID, boardRunPlugins: [], boardRunSettings: { model: "sonnet" } })));
  expect(cli.children).toHaveLength(2);
  expect(cli.options[1]?.plugins).toEqual([]);
  // Changing kept user settings starts another fresh child.
  await collect(adapter.startTurn(ctxFor({ cardTurn: true, resumeSessionId: SID, boardRunPlugins: [], boardRunSettings: { model: "opus" } })));
  expect(cli.children).toHaveLength(3);
  expect(cli.options[2]?.settings).toEqual({ model: "opus" });
  adapter.closeThread?.(THREAD);
});

/*
 * AFT-603: the session is not replaced under running background work by a change that does not
 * affect what the agent may do (its system-prompt text), and an unprompted turn never closes a
 * session that still runs other subagents. The server log names the changed key part.
 */
const BASE = "Board guidance.";
const CUT_NOTE = "Aftermath note: background jobs from an earlier session of this chat were cut when that session ended.";

const listenAll = (adapter: ReturnType<typeof makeClaudeAdapter>) => {
  const heard: string[] = [];
  adapter.onBackground?.({
    subagent: (_t, s) => heard.push(`subagent ${s.toolCallId} ${s.state}`),
    turn: () => heard.push("turn"),
    sessionEnded: (t) => heard.push(`ended ${t}`),
  });
  return heard;
};

const captureErrors = () => {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  return { lines, restore: () => (console.error = original) };
};

test("AFT-603: a one-off prompt note on the next turns never swaps the session under running subagents (note -> swap -> cut)", async () => {
  const cli = makeFakeCli((child, msg, index) => {
    if (index === 0) {
      child.emit(agentCall("ta1", "Research A"));
      child.emit(taskStarted("task1", "ta1", "Research A"));
      child.emit(agentCall("ta2", "Research B"));
      child.emit(taskStarted("task2", "ta2", "Research B"));
      child.emit(result([msg.uuid as string], "Started two."));
    } else {
      child.emit(text(`Reply ${index}.`));
      child.emit(result([msg.uuid as string], `Reply ${index}.`));
    }
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  const heard = listenAll(adapter);
  const log = captureErrors();
  try {
    await collect(adapter.startTurn(ctxFor({ systemPromptAppend: BASE })));
    // The turn after a cut carries the note (once); the turn after it has the old prompt back.
    const noted = await collect(adapter.startTurn(ctxFor({ resumeSessionId: SID, systemPromptAppend: `${BASE}\n\n${CUT_NOTE}` })));
    expect(noted.at(-1)?.type).toBe("turn-completed");
    const after = await collect(adapter.startTurn(ctxFor({ resumeSessionId: SID, systemPromptAppend: BASE })));
    expect(textsOf(after)).toEqual(["Reply 2."]);
  } finally {
    log.restore();
  }
  // One child all along: nothing was cut, the subagents still run.
  expect(cli.children).toHaveLength(1);
  expect(cli.children[0]?.closed()).toBe(false);
  expect(heard.filter((h) => h.startsWith("ended") || h.endsWith("failed"))).toEqual([]);
  expect(log.lines.some((l) => l.includes(`thread ${THREAD} session kept (changed: systemPromptAppend; background work running)`))).toBe(true);
});

test("AFT-603: an unprompted turn whose prompt text changed takes the open session; one whose options changed never cuts its other subagents", async () => {
  const cli = makeFakeCli((child, msg) => {
    child.emit(agentCall("ta1", "Research A"));
    child.emit(taskStarted("task1", "ta1", "Research A"));
    child.emit(agentCall("ta2", "Research B"));
    child.emit(taskStarted("task2", "ta2", "Research B"));
    child.emit(result([msg.uuid as string], "Started two."));
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  const heard = listenAll(adapter);
  const log = captureErrors();
  const child = () => cli.children[0] as FakeChild;
  try {
    await collect(adapter.startTurn(ctxFor({ systemPromptAppend: BASE })));
    // One subagent ends; the agent answers it on its own while the other still runs.
    child().emit(taskNotification("task1", "ta1", "completed"));
    child().emit(text("A is done."));
    child().emit(result(undefined, "A is done."));
    await flush();
    expect(adapter.pendingTurn?.(THREAD)).toBe(true);
    // The unprompted turn's prompt text differs (a note, a column's text): it still streams the answer.
    const answer = await collect(
      adapter.startTurn(ctxFor({ unprompted: true, resumeSessionId: SID, systemPromptAppend: `${BASE}\n\n${CUT_NOTE}`, input: { text: "", attachments: [] } })),
    );
    expect(textsOf(answer)).toEqual(["A is done."]);
    expect(child().closed()).toBe(false);

    // The sandbox changed meanwhile (a real option): the turn does not run in the old child, but
    // the child is not closed while B still runs.
    child().emit(text("Thinking about A again."));
    await flush();
    const refused = await collect(
      adapter.startTurn(
        ctxFor({ unprompted: true, resumeSessionId: SID, systemPromptAppend: BASE, sandbox: { allowWrite: ["/tmp/project"], denyWrite: [], denyRead: [], allowRead: [] }, input: { text: "", attachments: [] } }),
      ),
    );
    expect(refused).toEqual([{ type: "turn-completed" }]);
    expect(child().closed()).toBe(false);
    expect(heard.filter((h) => h.startsWith("ended") || h.endsWith("failed"))).toEqual([]);
    expect(log.lines.some((l) => l.includes("session kept (unprompted turn not run; changed: sandbox; background work running)"))).toBe(true);

    // A prompted turn with that changed option does replace the session (safety first), and says why.
    await collect(adapter.startTurn(ctxFor({ resumeSessionId: SID, systemPromptAppend: BASE, sandbox: { allowWrite: ["/tmp/project"], denyWrite: [], denyRead: [], allowRead: [] } })));
    expect(child().closed()).toBe(true);
    expect(log.lines.some((l) => l.includes(`thread ${THREAD} session replaced (changed: sandbox; background work cut)`))).toBe(true);
  } finally {
    log.restore();
  }
});

test("AFT-603: a refused unprompted answer that keeps streaming never makes the engine close a session still running other subagents", async () => {
  const cli = makeFakeCli((child, msg) => {
    child.emit(agentCall("ta1", "Research A"));
    child.emit(taskStarted("task1", "ta1", "Research A"));
    child.emit(agentCall("ta2", "Research B"));
    child.emit(taskStarted("task2", "ta2", "Research B"));
    child.emit(result([msg.uuid as string], "Started two."));
  });
  const adapter = makeClaudeAdapter({ query: cli.query });
  const heard = listenAll(adapter);
  const engine = makeBackgroundTurns({
    blocked: () => false,
    adapterOf: () => Effect.succeed(adapter),
    sendUnprompted: () => Effect.void,
    taskIdOf: () => undefined,
    log: () => Effect.void,
  });
  const sandboxOn = { allowWrite: ["/tmp/project"], denyWrite: [], denyRead: [], allowRead: [] };
  const log = captureErrors();
  const child = () => cli.children[0] as FakeChild;
  try {
    await collect(adapter.startTurn(ctxFor({ systemPromptAppend: BASE })));
    // A ends; the agent starts answering it while B still runs.
    child().emit(taskNotification("task1", "ta1", "completed"));
    child().emit(text("A is done, "));
    await flush();
    // The sandbox changed meanwhile: the unprompted turn is refused, the child stays.
    const refused = await collect(
      adapter.startTurn(ctxFor({ unprompted: true, resumeSessionId: SID, systemPromptAppend: BASE, sandbox: sandboxOn, input: { text: "", attachments: [] } })),
    );
    expect(refused).toEqual([{ type: "turn-completed" }]);
    // The rest of that answer still streams after the refusal.
    child().emit(text("and here is what it found."));
    child().emit(result(undefined, "A is done, and here is what it found."));
    await flush();
    expect(adapter.pendingTurn?.(THREAD)).toBe(false);
    // The engine's step after a silent unprompted turn: B is not cut.
    engine.afterUnprompted(THREAD, false, adapter);
    expect(child().closed()).toBe(false);
    expect(heard.filter((h) => h.startsWith("ended") || h.endsWith("failed"))).toEqual([]);
    expect(unpromptedLostNotice(adapter, THREAD)).toBe(UNPROMPTED_NOT_SHOWN_NOTICE);

    // A refusal the engine made itself (before the adapter ran) with an answer waiting: the
    // answer goes, the session and B stay.
    child().emit(text("Still thinking about A."));
    await flush();
    expect(adapter.pendingTurn?.(THREAD)).toBe(true);
    engine.afterUnprompted(THREAD, false, adapter);
    expect(adapter.pendingTurn?.(THREAD)).toBe(false);
    child().emit(result(undefined, "Still thinking about A."));
    await flush();
    expect(adapter.pendingTurn?.(THREAD)).toBe(false);
    expect(child().closed()).toBe(false);

    // B ends and the agent answers it: that answer asks for a turn again.
    child().emit(taskNotification("task2", "ta2", "completed"));
    child().emit(text("B is done."));
    await flush();
    expect(adapter.pendingTurn?.(THREAD)).toBe(true);
    expect(heard.filter((h) => h === "turn")).toHaveLength(3);
    // Nothing runs now: a silent turn's step closes the session as before.
    expect(unpromptedLostNotice(adapter, THREAD)).toBe(UNPROMPTED_LOST_NOTICE);
    engine.afterUnprompted(THREAD, false, adapter);
    expect(child().closed()).toBe(true);
    expect(heard.filter((h) => h.endsWith("failed"))).toEqual([]);
  } finally {
    log.restore();
  }
});
