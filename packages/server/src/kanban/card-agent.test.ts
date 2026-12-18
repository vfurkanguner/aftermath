import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountInvalid, DEFAULT_MODEL_ID, NotFound } from "@aftermath/contracts";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { AgentRegistry } from "../agents/registry.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import { TerminalService } from "../terminal/terminal-service.js";
import { parseDefaultAgent, parseReviewAgent, reviewAgentFor } from "./board-agents.js";
import { BoardService, boardServiceLayer } from "./board-service.js";
import { KanbanEngine } from "./engine.js";

/* Codex as a second agent: a card's agent can change to Codex (and back) before its chat starts. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const stub = <T>(overrides: Record<string, unknown> = {}): T =>
  new Proxy(overrides, {
    get: (target, key) => {
      if (key in target) return target[key as string];
      if (key === "then") return undefined;
      return () => Effect.void;
    },
  }) as T;

const engineStub = stub<KanbanEngine["Service"]>({
  withProject: (_: string, effect: Effect.Effect<unknown>) => effect,
  liveRunOf: () => undefined,
  waitingForOf: () => undefined,
  todoWaitingOf: () => null,
  retryAtOf: () => null,
  mainRedSlotOf: () => null,
  missingOf: () => undefined,
  unsavedEndOf: () => undefined,
  gitOf: () => undefined,
  mergeHooks: () => null,
  autoPullOf: () => Effect.succeed(false),
  agentSettings: () => ({ autoRounds: 3, agentRunDepth: 3, agentsManageCards: true }),
  maxRunning: () => 3,
  usedSlots: () => 0,
  testRunsRunning: () => 0,
  wholeSuiteRunning: () => 0,
});

const KINDS: Record<string, "claude" | "codex"> = {
  "claude-default": "claude",
  "claude-work": "claude",
  "codex-default": "codex",
};

const withBoard = <A>(body: (board: BoardService["Service"], projectId: string) => Effect.Effect<A, unknown, SqlClient.SqlClient>) => {
  const dir = mkdtempSync(join(tmpdir(), "card-agent-"));
  dirs.push(dir);
  mkdirSync(join(dir, "proj"));
  const deps = Layer.mergeAll(
    Layer.succeed(KanbanEngine, engineStub),
    Layer.succeed(ChatService, stub<ChatService["Service"]>()),
    Layer.succeed(ThreadHub, stub<ThreadHub["Service"]>()),
    Layer.succeed(
      AgentRegistry,
      stub<AgentRegistry["Service"]>({
        list: () => [{ id: "claude" }, { id: "codex" }],
        get: (id: string) => ({ info: { label: id === "codex" ? "Codex" : "Claude", models: [{ id: DEFAULT_MODEL_ID }] } }),
      }),
    ),
    Layer.succeed(
      AccountService,
      stub<AccountService["Service"]>({
        defaultFor: (kind: string) => Effect.succeed({ id: `${kind}-default` }),
        get: (id: string) => Effect.succeed({ id, kind: KINDS[id] }),
        contextFor: (id: string) => Effect.succeed({ id, kind: KINDS[id], configDir: null }),
      }),
    ),
    Layer.succeed(TerminalService, stub<TerminalService["Service"]>()),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      const board = yield* Effect.gen(function* () {
        return yield* BoardService;
      }).pipe(Effect.provide(boardServiceLayer().pipe(Layer.provide(deps))));
      return yield* body(board, project.id);
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

describe("a card's agent: Claude or Codex", () => {
  test("the default Codex, Antigravity and Muse accounts are seeded beside Claude's", async () => {
    await withBoard(() =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ id: string; kind: string }>`SELECT id, kind FROM accounts ORDER BY id`;
        expect(rows.map((r) => [r.id, r.kind])).toEqual([
          ["antigravity-default", "antigravity"],
          ["claude-default", "claude"],
          ["codex-default", "codex"],
          ["muse-default", "muse"],
        ]);
      }),
    );
  });

  test("switching the agent with no account named moves the card to that agent's default account", async () => {
    await withBoard((board, projectId) =>
      Effect.gen(function* () {
        const card = yield* board.create({ projectId, title: "t", column: "backlog", accountId: "claude-work" });
        expect([card.agent, card.accountId]).toEqual(["claude", "claude-work"]);
        const stored = () => Cards.get(card.id).pipe(Effect.map((row) => Option.getOrThrow(row)));
        yield* board.update({ cardId: card.id, agent: "codex" });
        const codex = yield* stored();
        expect([codex.agent, codex.accountId]).toEqual(["codex", "codex-default"]);
        yield* board.update({ cardId: card.id, agent: "claude" });
        const back = yield* stored();
        expect([back.agent, back.accountId]).toEqual(["claude", "claude-default"]);
      }),
    );
  });

  test("an account of the other kind is still refused", async () => {
    await withBoard((board, projectId) =>
      Effect.gen(function* () {
        const card = yield* board.create({ projectId, title: "t", column: "backlog" });
        const error = yield* Effect.flip(board.update({ cardId: card.id, agent: "codex", accountId: "claude-work" }));
        expect(error).toBeInstanceOf(AccountInvalid);
      }),
    );
  });
});

describe("board agents: the project's card agent and its reviewer", () => {
  test("parsing: unknown or unregistered values fall back", () => {
    expect(parseDefaultAgent("codex", ["claude", "codex"])).toBe("codex");
    expect(parseDefaultAgent("codex", ["claude"])).toBe("claude");
    expect(parseDefaultAgent(undefined, ["claude", "codex"])).toBe("claude");
    expect(parseReviewAgent("other")).toBe("other");
    expect(parseReviewAgent("bogus")).toBe("same");
    expect(parseReviewAgent(undefined)).toBe("same");
  });

  test("cross-model review picks the other agent, or the card's own when there is none", () => {
    expect(reviewAgentFor("claude", "other", ["claude", "codex"])).toBe("codex");
    expect(reviewAgentFor("codex", "other", ["claude", "codex"])).toBe("claude");
    expect(reviewAgentFor("claude", "other", ["claude"])).toBe("claude");
    expect(reviewAgentFor("codex", "same", ["claude", "codex"])).toBe("codex");
  });

  test("the setting round-trips and a new card takes the default agent and its account", async () => {
    await withBoard((board, projectId) =>
      Effect.gen(function* () {
        expect(yield* board.boardAgents(projectId)).toEqual({ defaultAgent: "claude", reviewAgent: "same", defaultAccountId: null });
        const set = yield* board.setBoardAgents({ projectId, defaultAgent: "codex", reviewAgent: "other" });
        expect(set).toEqual({ defaultAgent: "codex", reviewAgent: "other", defaultAccountId: null });
        const card = yield* board.create({ projectId, title: "t", column: "backlog" });
        expect([card.agent, card.accountId]).toEqual(["codex", "codex-default"]);
        // A creator that names an agent still gets it.
        const named = yield* board.create({ projectId, title: "u", column: "backlog", agent: "claude" });
        expect(named.agent).toBe("claude");
      }),
    );
  });

  test("an unregistered default agent is refused", async () => {
    await withBoard((board, projectId) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(board.setBoardAgents({ projectId, defaultAgent: "nope" as "codex" }));
        expect(error).toBeInstanceOf(NotFound);
      }),
    );
  });
});
