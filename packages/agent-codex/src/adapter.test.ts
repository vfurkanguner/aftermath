import type { AccountContext, AgentEvent, ApproveOutcome, ToolAsk, TurnContext } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { describe, expect, test } from "vite-plus/test";
import { activeProfile, FakeAppServer } from "./fake-app-server.js";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_KEY_ENV, apiKeyConfig, codexEnv, makeCodexAdapter } from "./index.js";

const account: AccountContext = { id: "codex-default", kind: "codex", configDir: null };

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
  sandbox: { allowWrite: ["/repo"], denyWrite: ["/repo/.aftermath"], denyRead: ["/home/.ssh", "/home/.claude"], allowRead: ["/home/.claude/skills"] },
  agentEnv: { E2E_TELEMETRY: "off" },
  ...over,
});

const later = (fn: () => void | Promise<void>) => setTimeout(() => void fn(), 5);

const collect = (stream: Stream.Stream<AgentEvent, unknown>) =>
  Effect.runPromise(Stream.runCollect(stream)).then((events) => Array.from(events));

/** A turn that streams a message, one command and usage, then completes. */
const happyTurn = (server: FakeAppServer) =>
  server.on("turn/start", () => {
    later(() => {
      const base = { threadId: "codex-thread-1", turnId: "codex-turn-1" };
      server.notify("item/agentMessage/delta", { ...base, itemId: "m1", delta: "Hi " });
      server.notify("item/agentMessage/delta", { ...base, itemId: "m1", delta: "there" });
      server.notify("item/completed", { ...base, item: { type: "agentMessage", id: "m1", text: "Hi there" } });
      server.notify("item/started", { ...base, item: { type: "commandExecution", id: "c1", command: "ls", cwd: "/repo" } });
      server.notify("item/completed", {
        ...base,
        item: { type: "commandExecution", id: "c1", command: "ls", status: "completed", aggregatedOutput: "a\nb", exitCode: 0 },
      });
      server.notify("thread/tokenUsage/updated", {
        ...base,
        tokenUsage: { last: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, reasoningOutputTokens: 5 }, modelContextWindow: 200_000 },
      });
      server.notify("turn/completed", { threadId: "codex-thread-1", turn: { id: "codex-turn-1", status: "completed" } });
    });
    return { turn: { id: "codex-turn-1", status: "inProgress" } };
  });

describe("Codex adapter against a fake app-server", () => {
  test("initializes as aftermath, starts a thread, streams a turn to completion", async () => {
    const server = happyTurn(new FakeAppServer());
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: { PATH: "/bin" }, version: "1.2.3" });
    const events = await collect(adapter.startTurn(ctxOf()));

    expect(server.requests("initialize")[0]?.params).toEqual({
      clientInfo: { name: "aftermath", title: "Aftermath", version: "1.2.3" },
      capabilities: { experimentalApi: true },
    });
    expect(server.sent.some((m) => m.method === "initialized")).toBe(true);
    // A sandboxed thread: its own permission profile, never the older `sandbox` setting (it
    // would win over the profile and drop the read denies).
    expect(server.requests("thread/start")[0]?.params).toEqual({
      cwd: "/repo",
      approvalPolicy: "untrusted",
      permissions: "aftermath",
      config: {
        default_permissions: "aftermath",
        permissions: {
          aftermath: {
            description: "Aftermath: this turn's sandbox",
            extends: ":workspace",
            filesystem: {
              "/repo": "write",
              "/repo/.aftermath": "read",
              "/home/.ssh": "deny",
              "/home/.claude": "deny",
              "/home/.claude/skills": "read",
            },
            network: { enabled: true },
          },
        },
      },
    });
    expect(server.requests("turn/start")[0]?.params).toMatchObject({
      threadId: "codex-thread-1",
      input: [{ type: "text", text: "hello" }],
    });
    expect(server.requests("turn/start")[0]?.params).not.toHaveProperty("sandboxPolicy");
    expect(events).toEqual([
      { type: "session", sessionId: "codex-thread-1" },
      { type: "text-delta", partId: "m1", text: "Hi " },
      { type: "text-delta", partId: "m1", text: "there" },
      { type: "tool-call", toolCallId: "c1", name: "Bash", input: { command: "ls", cwd: "/repo" } },
      { type: "tool-result", toolCallId: "c1", output: "a\nb", isError: false },
      expect.objectContaining({ type: "usage", inputTokens: 100, outputTokens: 15, cacheReadTokens: 40, costUsd: null, contextTokens: 110, contextWindow: 200_000 }),
      { type: "turn-completed" },
    ]);
  });

  test("the model picker gets the account's catalog after the first connection, Default first", async () => {
    const server = happyTurn(new FakeAppServer()).on("model/list", () => ({
      data: [
        { id: "m1", model: "gpt-5.5-codex", displayName: "GPT-5.5 Codex" },
        { id: "m2", model: "gpt-5.5" },
      ],
      nextCursor: null,
    }));
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} });
    expect(adapter.info.models).toEqual([{ id: "default", label: "Default" }]);
    await collect(adapter.startTurn(ctxOf()));
    await new Promise((r) => setTimeout(r, 10));
    expect(adapter.info.models).toEqual([
      { id: "default", label: "Default" },
      { id: "gpt-5.5-codex", label: "GPT-5.5 Codex" },
      { id: "gpt-5.5", label: "gpt-5.5" },
    ]);
    expect(adapter.info.id).toBe("codex");
    expect(server.requests("model/list")).toHaveLength(1);
  });

  test("the catalog is read without a turn, again after an update; a failed read keeps it", async () => {
    let data = [{ id: "m1", model: "gpt-old" }];
    const server = new FakeAppServer().on("model/list", () => {
      if (data.length === 0) throw new Error("signed out");
      return { data, nextCursor: null };
    });
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} });
    await adapter.refreshModels?.(account);
    expect(adapter.info.models.map((m) => m.id)).toEqual(["default", "gpt-old"]);
    data = [{ id: "m2", model: "gpt-new" }, ...data];
    await adapter.refreshModels?.(account);
    expect(adapter.info.models.map((m) => m.id)).toEqual(["default", "gpt-new", "gpt-old"]);
    data = [];
    await expect(adapter.refreshModels?.(account)).rejects.toThrow();
    expect(adapter.info.models.map((m) => m.id)).toEqual(["default", "gpt-new", "gpt-old"]);
  });

  test("a replaced CLI: the thread's next turn resumes on a fresh child; busy only while a turn runs", async () => {
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    const server = happyTurn(new FakeAppServer());
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {}, beforeSpawn: () => gate });
    expect(adapter.cliBusy?.()).toBe(false);
    const first = collect(adapter.startTurn(ctxOf()));
    await new Promise((r) => setTimeout(r, 10));
    // The turn waits at the gate: nothing started yet, and the CLI counts as in use.
    expect(server.spawns).toHaveLength(0);
    expect(adapter.cliBusy?.()).toBe(true);
    open();
    await first;
    expect(adapter.cliBusy?.()).toBe(false);
    adapter.cliReplaced?.();
    await collect(adapter.startTurn(ctxOf({ turnId: "turn-b", resumeSessionId: "codex-thread-1" })));
    expect(server.spawns).toHaveLength(2);
    expect(server.requests("thread/resume")).toHaveLength(1);
  });

  test("a turn on an open session waits for an update too, and a failed connection leaves no child", async () => {
    let gate = Promise.resolve();
    let open: () => void = () => {};
    const server = happyTurn(new FakeAppServer());
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {}, beforeSpawn: () => gate });
    await collect(adapter.startTurn(ctxOf()));
    gate = new Promise<void>((resolve) => (open = resolve));
    const second = collect(adapter.startTurn(ctxOf({ turnId: "turn-b", resumeSessionId: "codex-thread-1" })));
    await new Promise((r) => setTimeout(r, 10));
    expect(server.requests("turn/start")).toHaveLength(1);
    // The update ends: the waiting turn starts on the new CLI, and the one after it keeps that child.
    adapter.cliReplaced?.();
    open();
    await second;
    await collect(adapter.startTurn(ctxOf({ turnId: "turn-c", resumeSessionId: "codex-thread-1" })));
    expect(server.spawns).toHaveLength(2);

    const broken = new FakeAppServer().on("initialize", () => {
      throw new Error("bad start");
    });
    await expect(makeCodexAdapter({ spawnServer: broken.spawn, baseEnv: {} }).refreshModels?.(account)).rejects.toThrow("bad start");
    expect(broken.closed).toBe(true);
  });

  test("a second turn reuses the child and the Codex thread", async () => {
    const server = happyTurn(new FakeAppServer());
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} });
    await collect(adapter.startTurn(ctxOf()));
    await collect(adapter.startTurn(ctxOf({ turnId: "turn-b" })));
    expect(server.spawns).toHaveLength(1);
    expect(server.requests("thread/start")).toHaveLength(1);
    expect(server.requests("turn/start")).toHaveLength(2);
  });

  test("a sandbox switched on mid-thread reaches Codex: a fresh child resumes the thread under the profile", async () => {
    const server = happyTurn(new FakeAppServer());
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} });
    // Sandbox off: full access, legacy mode.
    await collect(adapter.startTurn(ctxOf({ sandbox: null })));
    expect(server.requests("thread/start")[0]?.params).toMatchObject({ sandbox: "danger-full-access" });
    // The owner turns it on: same env (an owner chat), the thread must not keep full access.
    const events = await collect(adapter.startTurn(ctxOf({ turnId: "turn-b", resumeSessionId: "codex-thread-1" })));
    expect(events.at(-1)).toEqual({ type: "turn-completed" });
    expect(server.spawns).toHaveLength(2);
    const resumed = server.requests("thread/resume")[0]?.params as Record<string, unknown>;
    expect(resumed).toMatchObject({ threadId: "codex-thread-1", permissions: "aftermath" });
    expect(resumed).not.toHaveProperty("sandbox");
  });

  test("plan mode ending, or new write roots, resume the thread with the new instructions and profile", async () => {
    const server = happyTurn(new FakeAppServer());
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} });
    await collect(adapter.startTurn(ctxOf({ planMode: true })));
    const planned = server.requests("thread/start")[0]?.params as { developerInstructions?: string; config: { permissions: { aftermath: { extends: string } } } };
    expect(planned.developerInstructions).toContain("plan mode");
    expect(planned.config.permissions.aftermath.extends).toBe(":read-only");
    // The plan is approved: the next turn implements it.
    await collect(adapter.startTurn(ctxOf({ turnId: "turn-b", resumeSessionId: "codex-thread-1" })));
    const implementing = server.requests("thread/resume")[0]?.params as { developerInstructions?: string; config: { permissions: { aftermath: { extends: string } } } };
    expect(implementing.developerInstructions).toBeUndefined();
    expect(implementing.config.permissions.aftermath.extends).toBe(":workspace");
    // A folder the owner allowed since: in the profile of the next resume.
    await collect(
      adapter.startTurn(
        ctxOf({ turnId: "turn-c", resumeSessionId: "codex-thread-1", sandbox: { allowWrite: ["/repo", "/extra"], denyWrite: [], denyRead: ["/home/.ssh"], allowRead: [] } }),
      ),
    );
    const widened = server.requests("thread/resume")[1]?.params as { config: { permissions: { aftermath: { filesystem: Record<string, string> } } } };
    expect(widened.config.permissions.aftermath.filesystem["/extra"]).toBe("write");
    expect(server.spawns).toHaveLength(3);
    // Only the model changes: turn/start carries it, the child and thread are kept.
    await collect(adapter.startTurn(ctxOf({ turnId: "turn-d", resumeSessionId: "codex-thread-1", model: "gpt-5.5", sandbox: { allowWrite: ["/repo", "/extra"], denyWrite: [], denyRead: ["/home/.ssh"], allowRead: [] } })));
    expect(server.spawns).toHaveLength(3);
    expect(server.requests("turn/start").at(-1)?.params).toMatchObject({ model: "gpt-5.5" });
  });

  test("AFT-642: turn/start carries the turn's effort; none without one", async () => {
    const server = happyTurn(new FakeAppServer());
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} });
    await collect(adapter.startTurn(ctxOf({ effort: "high" })));
    expect(server.requests("turn/start")[0]?.params).toMatchObject({ effort: "high" });
    await collect(adapter.startTurn(ctxOf({ turnId: "turn-b" })));
    expect(server.requests("turn/start")[1]?.params).not.toHaveProperty("effort");
  });

  test("AFT-661: a first turn's effort is checked against the catalog it waits for", async () => {
    const data = [{ id: "m1", model: "gpt-5.5", supportedReasoningEfforts: [{ reasoningEffort: "high", description: "" }] }];
    const effortSent = async (effort: string, failures = 0) => {
      let left = failures;
      const server = happyTurn(new FakeAppServer()).on("model/list", () => {
        if (left-- > 0) throw new Error("not now");
        return { data, nextCursor: null };
      });
      await collect(makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} }).startTurn(ctxOf({ model: "gpt-5.5", effort })));
      return (server.requests("turn/start")[0]?.params as { effort?: string }).effort;
    };
    expect(await effortSent("high")).toBe("high");
    expect(await effortSent("max")).toBeUndefined();
    // A failed read is tried once more; with no catalog the turn runs at the model's default.
    expect(await effortSent("high", 1)).toBe("high");
    expect(await effortSent("high", 2)).toBeUndefined();
  });

  test("approvals go through the gate: allow accepts, deny declines", async () => {
    for (const [answer, decision] of [
      ["allow", "accept"],
      ["deny", "decline"],
    ] as const) {
      const server = new FakeAppServer();
      const decisions: unknown[] = [];
      server.on("turn/start", () => {
        later(async () => {
          const base = { threadId: "codex-thread-1", turnId: "codex-turn-1" };
          decisions.push(await server.ask("item/commandExecution/requestApproval", { ...base, itemId: "c9", command: "rm -rf x", cwd: "/repo" }));
          server.notify("item/started", { ...base, item: { type: "fileChange", id: "f1", changes: [{ path: "/repo/a.ts" }] } });
          decisions.push(await server.ask("item/fileChange/requestApproval", { ...base, itemId: "f1" }));
          server.notify("turn/completed", { threadId: "codex-thread-1", turn: { id: "codex-turn-1", status: "completed" } });
        });
        return { turn: { id: "codex-turn-1" } };
      });
      const asks: ToolAsk[] = [];
      const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} });
      await collect(adapter.startTurn(ctxOf({}, asks, answer)));
      expect(asks.map((a) => [a.toolName, a.toolCallId])).toEqual([
        ["Bash", "c9"],
        ["Edit", "f1"],
      ]);
      expect(asks[0]?.input).toEqual({ command: "rm -rf x", cwd: "/repo" });
      expect(asks[1]?.input).toEqual({ file_path: "/repo/a.ts", paths: ["/repo/a.ts"] });
      expect(decisions).toEqual([{ decision }, { decision }]);
    }
  });

  test("interrupt sends turn/interrupt and the stream ends without a terminal event", async () => {
    const server = new FakeAppServer();
    server.on("turn/interrupt", (params) => {
      later(() => server.notify("turn/completed", { threadId: "codex-thread-1", turn: { id: "codex-turn-1", status: "interrupted" } }));
      return params === undefined ? {} : {};
    });
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} });
    const done = collect(adapter.startTurn(ctxOf()));
    await new Promise((r) => setTimeout(r, 20));
    await Effect.runPromise(adapter.interrupt("t1"));
    const events = await done;
    expect(server.requests("turn/interrupt")[0]?.params).toEqual({ threadId: "codex-thread-1", turnId: "codex-turn-1" });
    expect(events.map((e) => e.type)).toEqual(["session"]);
  });

  test("a failed turn emits turn-failed with Codex's message", async () => {
    const server = new FakeAppServer();
    server.on("turn/start", () => {
      later(() =>
        server.notify("turn/completed", {
          threadId: "codex-thread-1",
          turn: { id: "codex-turn-1", status: "failed", error: { message: "usage limit reached" } },
        }),
      );
      return { turn: { id: "codex-turn-1" } };
    });
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} });
    const events = await collect(adapter.startTurn(ctxOf()));
    expect(events.at(-1)).toEqual({ type: "turn-failed", message: "usage limit reached" });
  });

  test("resume: thread/resume with the stored id; a lost thread fails with resumeNotFound", async () => {
    const ok = happyTurn(new FakeAppServer()).on("thread/resume", (p) => ({ thread: { id: (p as { threadId: string }).threadId }, ...activeProfile(p) }));
    await collect(makeCodexAdapter({ spawnServer: ok.spawn, baseEnv: {} }).startTurn(ctxOf({ resumeSessionId: "codex-thread-1" })));
    expect(ok.requests("thread/resume")[0]?.params).toMatchObject({ threadId: "codex-thread-1", cwd: "/repo" });
    expect(ok.requests("thread/start")).toHaveLength(0);

    const lost = new FakeAppServer().on("thread/resume", () => {
      throw new Error("thread not found: old");
    });
    const exit = await Effect.runPromiseExit(
      Stream.runCollect(makeCodexAdapter({ spawnServer: lost.spawn, baseEnv: {} }).startTurn(ctxOf({ resumeSessionId: "old" }))),
    );
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("resumeNotFound");
  });

  test("the child dying mid-turn fails the turn", async () => {
    const server = new FakeAppServer();
    server.on("turn/start", () => {
      later(() => server.die());
      return { turn: { id: "codex-turn-1" } };
    });
    const exit = await Effect.runPromiseExit(
      Stream.runCollect(makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} }).startTurn(ctxOf())),
    );
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("exited");
  });

  test("an API key reaches Codex only in the app-server's env: never sent, never saved, cleared by a new child", async () => {
    // A real CODEX_HOME: the adapter (and the fake, as a stand-in for Codex) must leave it empty.
    const codexHome = mkdtempSync(join(tmpdir(), "codex-home-"));
    try {
      const keyedAccount: AccountContext = { ...account, configDir: codexHome };
      let key: string | null = "sk-test-secret";
      const server = happyTurn(new FakeAppServer()).on("thread/resume", (p) => ({ thread: { id: (p as { threadId: string }).threadId }, ...activeProfile(p) }));
      const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: { PATH: "/bin" }, apiKey: async () => key });
      await collect(adapter.startTurn(ctxOf({ account: keyedAccount })));
      // No login request, and the key is in no message the adapter sent.
      expect(server.requests("account/login/start")).toHaveLength(0);
      expect(JSON.stringify(server.sent)).not.toContain("sk-test-secret");
      // The child's env holds it, and the thread reads it through its own provider.
      expect(server.spawns[0]?.env).toMatchObject({ [API_KEY_ENV]: "sk-test-secret", CODEX_HOME: codexHome });
      const config = (server.requests("thread/start")[0]?.params as { config: Record<string, unknown> }).config;
      expect(config).toMatchObject(apiKeyConfig);
      expect(readdirSync(codexHome)).toEqual([]);

      // Cleared: the next turn runs on a fresh child without it, the CLI login's provider again.
      key = null;
      await collect(adapter.startTurn(ctxOf({ account: keyedAccount, turnId: "turn-b", resumeSessionId: "codex-thread-1" })));
      expect(server.spawns).toHaveLength(2);
      expect(server.spawns[1]?.env).not.toHaveProperty(API_KEY_ENV);
      expect(server.requests("thread/start")).toHaveLength(1);
      expect((server.requests("thread/resume")[0]?.params as { config?: Record<string, unknown> }).config ?? {}).not.toHaveProperty("model_provider");
      expect(readdirSync(codexHome)).toEqual([]);
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  test("plan mode and review turns read only (their read denies kept); an unsandboxed thread has full access", async () => {
    type Start = { sandbox?: string; config?: { permissions?: { aftermath?: { extends: string; filesystem: Record<string, string> } } } };
    const startOf = async (over: Partial<TurnContext>) => {
      const server = happyTurn(new FakeAppServer());
      await collect(makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} }).startTurn(ctxOf(over)));
      return server.requests("thread/start")[0]?.params as Start;
    };
    for (const over of [{ planMode: true }, { disallowedTools: ["Edit", "Write"] }]) {
      const start = await startOf(over);
      expect(start.sandbox).toBeUndefined();
      expect(start.config?.permissions?.aftermath?.extends).toBe(":read-only");
      // Read-only: no write root, the credential denies still there.
      expect(start.config?.permissions?.aftermath?.filesystem).toEqual({
        "/repo/.aftermath": "read",
        "/home/.ssh": "deny",
        "/home/.claude": "deny",
        "/home/.claude/skills": "read",
      });
    }
    expect((await startOf({ sandbox: null })).sandbox).toBe("danger-full-access");
    expect((await startOf({ sandbox: null, planMode: true })).sandbox).toBe("read-only");
  });

  test("planUsage: an API key has no plan limits; a ChatGPT login reports its windows", async () => {
    const keyed = new FakeAppServer().on("account/read", () => ({ account: { type: "apiKey" } }));
    const report = await Effect.runPromise(makeCodexAdapter({ spawnServer: keyed.spawn, baseEnv: {} }).planUsage!(account));
    expect(report).toEqual({ available: false, windows: [], extraUsage: null });
    // A key set in Aftermath: said without starting Codex at all.
    const aftermathKey = new FakeAppServer();
    const keyedReport = await Effect.runPromise(
      makeCodexAdapter({ spawnServer: aftermathKey.spawn, baseEnv: {}, apiKey: async () => "sk-x" }).planUsage!(account),
    );
    expect(keyedReport).toEqual({ available: false, windows: [], extraUsage: null });
    expect(aftermathKey.spawns).toHaveLength(0);

    const plan = new FakeAppServer()
      .on("account/read", () => ({ account: { type: "chatgpt", email: "a@example.com", planType: "plus" } }))
      .on("account/rateLimits/read", () => ({
        rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 4102444800 }, secondary: { usedPercent: 40, windowDurationMins: 10080 } },
      }));
    const planReport = await Effect.runPromise(makeCodexAdapter({ spawnServer: plan.spawn, baseEnv: {} }).planUsage!(account));
    expect(planReport.windows).toEqual([
      { window: "five_hour", usedPct: 12, resetsAt: "2100-01-01T00:00:00.000Z" },
      { window: "seven_day", usedPct: 40, resetsAt: null },
    ]);
    expect(planReport.identity).toEqual({ email: "a@example.com", plan: "plus" });
    expect(plan.closed).toBe(true);
  });
});

describe("Codex adapter: what the gate sees, and the sandbox failing closed", () => {
  /** A turn that asks to change `changes` (item/started first, or not at all), then completes. */
  const fileChangeTurn = (server: FakeAppServer, changes: ReadonlyArray<string> | null, decisions: unknown[]) =>
    server.on("turn/start", () => {
      later(async () => {
        const base = { threadId: "codex-thread-1", turnId: "codex-turn-1" };
        if (changes !== null) {
          server.notify("item/started", { ...base, item: { type: "fileChange", id: "f1", changes: changes.map((path) => ({ path })) } });
        }
        decisions.push(await server.ask("item/fileChange/requestApproval", { ...base, itemId: "f1", grantRoot: null }));
        server.notify("turn/completed", { threadId: "codex-thread-1", turn: { id: "codex-turn-1", status: "completed" } });
      });
      return { turn: { id: "codex-turn-1" } };
    });

  test("a change of several files asks the gate once per path; one refusal declines the change", async () => {
    const server = new FakeAppServer();
    const decisions: unknown[] = [];
    fileChangeTurn(server, ["/repo/src/a.ts", "/home/.zshrc"], decisions);
    const asks: ToolAsk[] = [];
    const ctx = ctxOf(
      {
        approve: (ask) =>
          Effect.sync(() => {
            asks.push(ask);
            return ((ask.input as { file_path: string }).file_path.startsWith("/repo/") ? "allow" : "deny") as ApproveOutcome;
          }),
      },
      asks,
    );
    await collect(makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} }).startTurn(ctx));
    expect(asks.map((a) => [a.toolCallId, a.toolName, (a.input as { file_path: string }).file_path])).toEqual([
      ["f1", "Edit", "/repo/src/a.ts"],
      ["f1#1", "Edit", "/home/.zshrc"],
    ]);
    expect(decisions).toEqual([{ decision: "decline" }]);
  });

  test("a change whose paths are unknown is declined without asking (never judged by its grant root)", async () => {
    const server = new FakeAppServer();
    const decisions: unknown[] = [];
    fileChangeTurn(server, null, decisions);
    const asks: ToolAsk[] = [];
    await collect(makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} }).startTurn(ctxOf({}, asks)));
    expect(asks).toEqual([]);
    expect(decisions).toEqual([{ decision: "decline" }]);
  });

  test("a Codex too old for permission profiles refuses a sandboxed turn, and still runs an unsandboxed one", async () => {
    for (const userAgent of ["codex_cli_rs/0.137.9 (Mac OS 26.1; arm64)", "no version here"]) {
      const server = happyTurn(new FakeAppServer()).on("initialize", () => ({ userAgent }));
      const exit = await Effect.runPromiseExit(
        Stream.runCollect(makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} }).startTurn(ctxOf())),
      );
      expect(exit._tag).toBe("Failure");
      expect(JSON.stringify(exit)).toContain("sandbox-unavailable");
      expect(server.requests("thread/start")).toHaveLength(0);
      expect(server.requests("turn/start")).toHaveLength(0);
    }
    const old = happyTurn(new FakeAppServer()).on("initialize", () => ({ userAgent: "codex_cli_rs/0.120.0" }));
    const events = await collect(makeCodexAdapter({ spawnServer: old.spawn, baseEnv: {} }).startTurn(ctxOf({ sandbox: null })));
    expect(events.at(-1)).toEqual({ type: "turn-completed" });
  });

  test("a sandboxed turn runs only when Codex reports Aftermath's profile as the active one", async () => {
    // As codex-cli 0.177.3 answers: a legacy sandbox_mode (the owner's config.toml) reports no
    // profile; a built-in one reports its own id. Either way the turn never starts.
    for (const [over, active] of [
      [{}, null],
      [{}, { id: ":workspace", extends: null }],
      [{ planMode: true }, null],
    ] as const) {
      const server = happyTurn(new FakeAppServer()).on("thread/start", () => ({
        thread: { id: "codex-thread-1" },
        sandbox: { type: "workspaceWrite", writableRoots: ["/repo"] },
        activePermissionProfile: active,
      }));
      const exit = await Effect.runPromiseExit(
        Stream.runCollect(makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} }).startTurn(ctxOf(over))),
      );
      expect(exit._tag).toBe("Failure");
      expect(JSON.stringify(exit)).toContain("sandbox-unavailable");
      expect(server.requests("turn/start")).toHaveLength(0);
      expect(server.closed).toBe(true);
    }
    // Resumed the same way: refused.
    const resumed = happyTurn(new FakeAppServer()).on("thread/resume", (p) => ({ thread: { id: (p as { threadId: string }).threadId }, activePermissionProfile: null }));
    const exit = await Effect.runPromiseExit(
      Stream.runCollect(makeCodexAdapter({ spawnServer: resumed.spawn, baseEnv: {} }).startTurn(ctxOf({ resumeSessionId: "codex-thread-1" }))),
    );
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("sandbox-unavailable");
    // The profile it asked for: runs. An unsandboxed turn asks for none and is not checked.
    const ok = happyTurn(new FakeAppServer());
    expect((await collect(makeCodexAdapter({ spawnServer: ok.spawn, baseEnv: {} }).startTurn(ctxOf()))).at(-1)).toEqual({ type: "turn-completed" });
    const legacy = happyTurn(new FakeAppServer());
    const free = await collect(makeCodexAdapter({ spawnServer: legacy.spawn, baseEnv: {} }).startTurn(ctxOf({ sandbox: null })));
    expect(free.at(-1)).toEqual({ type: "turn-completed" });
    expect(legacy.requests("thread/start")[0]?.params).toMatchObject({ sandbox: "danger-full-access" });
    expect(legacy.requests("thread/start")[0]?.params).not.toHaveProperty("permissions");
  });
});

describe("Codex adapter: a sandboxed turn never escalates out of its sandbox", () => {
  /** A turn that asks one approval (`method`, `params`) and completes; `decisions` gets the answer. */
  const askTurn = (server: FakeAppServer, method: string, params: Record<string, unknown>, decisions: unknown[]) =>
    server.on("turn/start", () => {
      later(async () => {
        const base = { threadId: "codex-thread-1", turnId: "codex-turn-1" };
        server.notify("item/started", { ...base, item: { type: "fileChange", id: "f1", changes: [{ path: "/repo/a.ts" }] } });
        decisions.push(await server.ask(method, { ...base, ...params }));
        server.notify("turn/completed", { threadId: "codex-thread-1", turn: { id: "codex-turn-1", status: "completed" } });
      });
      return { turn: { id: "codex-turn-1" } };
    });

  test("extra permissions, a network host, terminal input or a write root are declined even when the gate would allow", async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["item/commandExecution/requestApproval", { itemId: "c1", command: "cat ~/.ssh/id_rsa", cwd: "/repo", additionalPermissions: { fileSystem: { read: ["/home/.ssh"] } } }],
      ["item/commandExecution/requestApproval", { itemId: "c2", command: "curl x", cwd: "/repo", networkApprovalContext: { host: "evil.test", protocol: "https" } }],
      ["item/commandExecution/requestApproval", { itemId: "c3", command: "y", cwd: "/repo", kind: "writeStdin" }],
      ["item/commandExecution/requestApproval", { itemId: "c4", command: "rm -rf /", cwd: "/repo", kind: "humanCommand" }],
      ["item/fileChange/requestApproval", { itemId: "f1", grantRoot: "/" }],
    ];
    for (const [method, params] of cases) {
      const server = new FakeAppServer();
      const decisions: unknown[] = [];
      askTurn(server, method, params, decisions);
      const asks: ToolAsk[] = [];
      // Auto mode inside the cwd: the gate allows every ask it is shown.
      await collect(makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} }).startTurn(ctxOf({}, asks, "allow")));
      expect(decisions, String(params["itemId"])).toEqual([{ decision: "decline" }]);
      expect(asks, String(params["itemId"])).toEqual([]);
    }
  });

  test("a plain command still reaches the gate; an unsandboxed turn may be asked for more (nothing to escape)", async () => {
    const plain = new FakeAppServer();
    const plainDecisions: unknown[] = [];
    askTurn(plain, "item/commandExecution/requestApproval", { itemId: "c1", command: "ls", cwd: "/repo", kind: "command", additionalPermissions: null, networkApprovalContext: null }, plainDecisions);
    const asks: ToolAsk[] = [];
    await collect(makeCodexAdapter({ spawnServer: plain.spawn, baseEnv: {} }).startTurn(ctxOf({}, asks)));
    expect(plainDecisions).toEqual([{ decision: "accept" }]);
    expect(asks.map((a) => a.toolName)).toEqual(["Bash"]);

    const open = new FakeAppServer();
    const openDecisions: unknown[] = [];
    askTurn(open, "item/commandExecution/requestApproval", { itemId: "c2", command: "curl x", cwd: "/repo", networkApprovalContext: { host: "example.com", protocol: "https" } }, openDecisions);
    await collect(makeCodexAdapter({ spawnServer: open.spawn, baseEnv: {} }).startTurn(ctxOf({ sandbox: null })));
    expect(openDecisions).toEqual([{ decision: "accept" }]);
  });

  test("a sandboxed turn that denies no reads never starts (Codex would retry a denied command unsandboxed)", async () => {
    const server = happyTurn(new FakeAppServer());
    const exit = await Effect.runPromiseExit(
      Stream.runCollect(
        makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} }).startTurn(
          ctxOf({ sandbox: { allowWrite: ["/repo"], denyWrite: [], denyRead: [], allowRead: [] } }),
        ),
      ),
    );
    expect(exit._tag).toBe("Failure");
    expect(JSON.stringify(exit)).toContain("sandbox-unavailable");
    expect(server.requests("thread/start")).toHaveLength(0);
  });
});

describe("Codex adapter: a stop pressed while the turn is starting", () => {
  test("is kept: the turn is never sent and its stream ends", async () => {
    const server = happyTurn(new FakeAppServer());
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    // A slow thread start (a cold app-server, a long resume).
    server.on("thread/start", async (params) => {
      await gate;
      return { thread: { id: "codex-thread-1" }, ...activeProfile(params) };
    });
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: {} });
    const done = collect(adapter.startTurn(ctxOf()));
    await new Promise((r) => setTimeout(r, 10));
    await Effect.runPromise(adapter.interrupt("t1"));
    release();
    const events = await done;
    expect(server.requests("turn/start")).toHaveLength(0);
    expect(events.map((e) => e.type)).toEqual(["session"]);
    // The next turn of the thread is not stopped by it.
    const next = await collect(adapter.startTurn(ctxOf({ turnId: "turn-b" })));
    expect(next.at(-1)).toEqual({ type: "turn-completed" });
  });
});

describe("codexEnv", () => {
  const base = { PATH: "/bin", HOME: "/h", SECRET_TOKEN: "x", OPENAI_API_KEY: "sk-leak", CODEX_HOME: "/other" };

  test("owner chat: the owner's env, minus inherited Codex credentials, plus the account's home", () => {
    const env = codexEnv({ account: { ...account, configDir: "/acc/codex" }, agentEnv: { FLAG: "1" } }, base);
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", SECRET_TOKEN: "x", CODEX_HOME: "/acc/codex", FLAG: "1" });
  });

  test("sandboxed card turn: an allowlist", () => {
    const env = codexEnv({ account, agentEnv: {}, agentEnvAllow: [] }, base);
    expect(env).toEqual({ PATH: "/bin", HOME: "/h" });
  });

  // As Claude's child env (`childEnvFor`): no AFTERMATH_* setting, no other agent's credential or
  // cloud routing, no inherited git redirection, on either path; GIT_EXEC_PATH and the
  // pass-through privacy switches still pass.
  const leaky = {
    PATH: "/bin",
    AFTERMATH_DATA_DIR: "/data",
    AFTERMATH_TEST_SWITCH: "1",
    ANTHROPIC_API_KEY: "sk-ant",
    CLAUDE_CODE_OAUTH_TOKEN: "tok",
    AWS_SECRET_ACCESS_KEY: "aws",
    NODE_OPTIONS: "--require /evil.js",
    SSL_CERT_FILE: "/evil.pem",
    GIT_DIR: "/other/.git",
    GIT_INDEX_FILE: "/other/index",
    GIT_EXEC_PATH: "/git/libexec",
    DISABLE_TELEMETRY: "1",
  };

  test("owner chat: Aftermath's settings, other agents' credentials and inherited GIT_* never pass", () => {
    const env = codexEnv({ account, agentEnv: {} }, leaky);
    expect(env).toEqual({ PATH: "/bin", GIT_EXEC_PATH: "/git/libexec", DISABLE_TELEMETRY: "1" });
  });

  test("sandboxed turn: a project's agentEnvAllow cannot let a denied name back in", () => {
    const env = codexEnv({ account, agentEnv: {}, agentEnvAllow: ["ANTHROPIC_API_KEY", "GIT_DIR", "AFTERMATH_DATA_DIR"] }, leaky);
    expect(env).toEqual({ PATH: "/bin" });
  });

  test("project env: stripped credential and routing names are dropped too", () => {
    const env = codexEnv(
      { account, agentEnv: {}, projectEnv: { DATABASE_URL: "pg://x", ANTHROPIC_API_KEY: "sk-ant", AWS_PROFILE: "prod", NODE_OPTIONS: "-r x", AFTERMATH_X: "1" } },
      { PATH: "/bin" },
    );
    expect(env).toEqual({ PATH: "/bin", DATABASE_URL: "pg://x" });
  });
});

describe("AFT-587: Codex's custom prompts", () => {
  test("the account's prompts are the chat's catalog, and /prompts:<name> reaches Codex expanded", async () => {
    const home = mkdtempSync(join(tmpdir(), "aft-codex-home-"));
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(home, "prompts"));
    writeFileSync(join(home, "prompts", "fix.md"), "---\ndescription: Fix an issue\nargument-hint: <issue>\n---\nFix issue $1 and add a test.\n");
    try {
      const server = happyTurn(new FakeAppServer());
      const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: { PATH: "/bin" } });
      const events = await collect(
        adapter.startTurn(ctxOf({ account: { ...account, configDir: home }, input: { text: "/prompts:fix 42", attachments: [] } })),
      );
      expect(events.filter((e) => e.type === "commands")).toEqual([
        { type: "commands", commands: [{ name: "prompts:fix", description: "Fix an issue", argumentHint: "<issue>", source: "personal" }] },
      ]);
      expect(server.requests("turn/start")[0]?.params).toMatchObject({ input: [{ type: "text", text: "Fix issue 42 and add a test." }] });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("AFT-587: Codex's own built-ins", () => {
  /** A command's turn: started by its own request (no turn in its answer), then a normal turn's notifications. */
  const commandTurn = (server: FakeAppServer, method: string) =>
    server.on(method, () => {
      later(() => {
        server.notify("turn/started", { threadId: "codex-thread-1", turn: { id: "codex-turn-9", status: "inProgress" } });
        server.notify("item/agentMessage/delta", { threadId: "codex-thread-1", turnId: "codex-turn-9", itemId: "m1", delta: "Done" });
        server.notify("turn/completed", { threadId: "codex-thread-1", turn: { id: "codex-turn-9", status: "completed" } });
      });
      return {};
    });

  test("/compact is the app-server's compaction, never a prompt", async () => {
    const server = commandTurn(new FakeAppServer(), "thread/compact/start");
    const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: { PATH: "/bin" } });
    const events = await collect(adapter.startTurn(ctxOf({ input: { text: "/compact", attachments: [] } })));
    expect(server.requests("turn/start")).toHaveLength(0);
    expect(server.requests("thread/compact/start")[0]?.params).toEqual({ threadId: "codex-thread-1" });
    expect(events.map((e) => e.type)).toContain("turn-completed");
  });

  test("/review reviews the uncommitted changes; with text, the text is its instructions", async () => {
    for (const [text, target] of [
      ["/review", { type: "uncommittedChanges" }],
      ["/review focus on the parser", { type: "custom", instructions: "focus on the parser" }],
    ] as const) {
      const server = commandTurn(new FakeAppServer(), "review/start");
      const adapter = makeCodexAdapter({ spawnServer: server.spawn, baseEnv: { PATH: "/bin" } });
      const events = await collect(adapter.startTurn(ctxOf({ input: { text, attachments: [] } })));
      expect(server.requests("turn/start")).toHaveLength(0);
      expect(server.requests("review/start")[0]?.params).toEqual({ threadId: "codex-thread-1", target });
      expect(events.map((e) => e.type)).toContain("turn-completed");
    }
  });
});
