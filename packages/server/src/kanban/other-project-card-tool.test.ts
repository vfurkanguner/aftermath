import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MODEL_ID, type TurnToolResult, type TurnToolServer } from "@aftermath/contracts";
import { Effect, Layer, Stream } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { AgentRegistry } from "../agents/registry.js";
import { ChatService, type TurnOrigin, type TurnToolsProvider } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { TerminalService } from "../terminal/terminal-service.js";
import { agentToolsLayer, OTHER_PROJECT_BACKLOG_ONLY, OTHER_PROJECT_OWNER_ONLY, otherProjectToolsOff } from "./agent-tools.js";
import { boardServiceLayer } from "./board-service.js";
import { boardSetupAgentLayer } from "./board-setup-agent-service.js";
import { KanbanEngine } from "./engine.js";
import { goalPlannerLayer } from "./goal-planner.js";

/*
 * AFT-607, through the real `board_create_card` tool: the owner's own chat opens a card on another
 * of their projects (by name) and it lands in that board's Backlog; a card's chat, an unprompted
 * turn or a remote non-owner is refused and nothing is made there.
 */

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

interface Ctx {
  /** Projects whose "Let agents manage cards" is off. */
  readonly manageOff: Set<string>;
  readonly homeId: string;
  readonly otherId: string;
  readonly tools: (
    threadId: string,
    opts?: { readonly cardTurn?: boolean; readonly origin?: TurnOrigin; readonly caller?: "local" | "remote-non-owner"; readonly sandboxed?: boolean },
  ) => ReadonlyArray<TurnToolServer>;
}

const harness = <A>(body: (h: Ctx) => Effect.Effect<A, unknown, SqlClient.SqlClient>) => {
  const dir = mkdtempSync(join(tmpdir(), "other-project-card-"));
  dirs.push(dir);
  mkdirSync(join(dir, "home"));
  mkdirSync(join(dir, "rovenue"));
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      const home = yield* Projects.insertOrGet({ name: "broworks", path: join(dir, "home") });
      const other = yield* Projects.insertOrGet({ name: "Rovenue", path: join(dir, "rovenue") });
      const thread = { projectId: home.id, agent: "claude", model: DEFAULT_MODEL_ID, permissionMode: "auto", accountId: "claude-default" } as const;
      yield* Threads.insert({ id: "owner-chat", title: "Owner chat", ...thread });
      yield* Threads.insert({ id: "card-chat", title: "Card chat", ...thread });
      yield* Cards.insert({
        id: "card-1",
        projectId: home.id,
        column: "in_progress",
        rank: "a0",
        title: "a card",
        description: "",
        agent: "claude",
        model: DEFAULT_MODEL_ID,
        permissionMode: "auto",
        accountId: "claude-default",
      });
      const toolProviders: TurnToolsProvider[] = [];
      const manageOff = new Set<string>();
      const chat = stub<ChatService["Service"]>({
        activity: Stream.empty,
        addTurnTools: (p: TurnToolsProvider) => toolProviders.push(p),
        addTurnPrompt: () => undefined,
        workspaceChanged: Effect.void,
      });
      const engine = stub<KanbanEngine["Service"]>({
        withProject: (_: string, effect: Effect.Effect<unknown>) => effect,
        liveRunOf: () => undefined,
        waitingForOf: () => null,
        todoWaitingOf: () => null,
        retryAtOf: () => null,
        mainRedSlotOf: () => null,
        missingOf: () => undefined,
        unsavedEndOf: () => undefined,
        gitOf: () => undefined,
        mergeHooks: () => null,
        autoPullOf: () => Effect.succeed(false),
        agentSettings: (projectId?: string) => ({ autoRounds: 3, agentRunDepth: 3, agentsManageCards: projectId === undefined || !manageOff.has(projectId) }),
        maxRunning: () => 3,
        usedSlots: () => 0,
        testRunsRunning: () => 0,
        wholeSuiteRunning: () => 0,
        isReviewThread: () => false,
        selfMoveEnded: () => false,
      });
      const deps = Layer.mergeAll(
        Layer.succeed(KanbanEngine, engine),
        Layer.succeed(ChatService, chat),
        Layer.succeed(ThreadHub, stub<ThreadHub["Service"]>()),
        Layer.succeed(
          AgentRegistry,
          stub<AgentRegistry["Service"]>({
            list: () => [{ id: "claude" }],
            get: () => ({ info: { label: "Claude", models: [{ id: DEFAULT_MODEL_ID }] } }),
          }),
        ),
        Layer.succeed(
          AccountService,
          stub<AccountService["Service"]>({
            defaultFor: () => Effect.succeed({ id: "claude-default" }),
            get: () => Effect.succeed({ id: "claude-default", kind: "claude" }),
            contextFor: () => Effect.succeed({ id: "claude-default" }),
          }),
        ),
        Layer.succeed(TerminalService, stub<TerminalService["Service"]>()),
      );
      yield* Layer.build(
        agentToolsLayer.pipe(
          Layer.provideMerge(goalPlannerLayer),
          Layer.provideMerge(boardSetupAgentLayer),
          Layer.provideMerge(boardServiceLayer()),
          Layer.provideMerge(deps),
          Layer.provide(Layer.succeedContext(db)),
        ),
      );
      let turns = 0;
      const ctx: Ctx = {
        manageOff,
        homeId: home.id,
        otherId: other.id,
        tools: (threadId, opts = {}) =>
          toolProviders.flatMap((p) =>
            p({
              threadId,
              turnId: `turn-${++turns}`,
              projectId: home.id,
              cwd: join(dir, "home"),
              roots: [],
              sandboxed: opts.sandboxed ?? true,
              caller: opts.caller ?? "local",
              starterAccountId: undefined,
              cardTurn: opts.cardTurn ?? false,
              unattended: false,
              origin: opts.origin ?? "owner",
            }),
          ),
      };
      return yield* body(ctx);
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

const create = (servers: ReadonlyArray<TurnToolServer>, input: Record<string, unknown>): Effect.Effect<TurnToolResult> => {
  const tool = servers.flatMap((s) => s.tools).find((t) => t.name === "board_create_card");
  if (tool === undefined) return Effect.die(new Error("no board_create_card"));
  return tool.call(input) as Effect.Effect<TurnToolResult>;
};

describe("board_create_card on another project's board", () => {
  test("the owner's own chat opens a card in that project's Backlog, by name", () =>
    harness((h) =>
      Effect.gen(function* () {
        const result = yield* create(h.tools("owner-chat"), { title: "Web billing", body: "the spec", project: "rovenue", priority: "high" });
        expect(result.isError).toBe(false);
        const body = JSON.parse(result.text);
        expect(body).toMatchObject({ project: { id: h.otherId, name: "Rovenue" }, card: { title: "Web billing", column: "backlog" }, start: null });
        const made = (yield* Cards.listByProject(h.otherId)).filter((c) => c.title === "Web billing");
        expect(made).toHaveLength(1);
        expect(made[0]).toMatchObject({ column: "backlog", priority: "high" });
        expect((yield* Cards.listByProject(h.homeId)).some((c) => c.title === "Web billing")).toBe(false);
        const lines = (yield* CardActivity.list(made[0]!.id, 10)).map((l) => l.text);
        expect(lines.some((l) => l.startsWith("Created in Backlog by Claude"))).toBe(true);
      }),
    ));

  test("a card's chat, an unprompted turn and a remote non-owner are refused; nothing is made", () =>
    harness((h) =>
      Effect.gen(function* () {
        const tries = [
          h.tools("card-chat", { cardTurn: true }),
          h.tools("owner-chat", { origin: "agent" as TurnOrigin }),
          h.tools("owner-chat", { caller: "remote-non-owner" }),
        ];
        for (const tools of tries) {
          const result = yield* create(tools, { title: "Sneaky", column: "backlog", project: "Rovenue" });
          expect(result.isError).toBe(true);
          expect(result.text).toContain(OTHER_PROJECT_OWNER_ONLY);
        }
        // A name that is no project is refused the same way outside the owner's chat (no names leak).
        const unknown = yield* create(h.tools("card-chat", { cardTurn: true }), { title: "x", column: "backlog", project: "nope" });
        expect(unknown.text).toContain(OTHER_PROJECT_OWNER_ONLY);
        expect(yield* Cards.listByProject(h.otherId)).toHaveLength(0);
      }),
    ));

  test("only a bare Backlog card: other columns, goals and dependencies are refused", () =>
    harness((h) =>
      Effect.gen(function* () {
        for (const extra of [{ column: "in_progress" }, { kind: "goal" }, { dependsOn: "card-1" }, { parentId: "card-1" }]) {
          const result = yield* create(h.tools("owner-chat"), { title: "x", project: "Rovenue", ...extra });
          expect(result.isError).toBe(true);
          expect(result.text).toContain(OTHER_PROJECT_BACKLOG_ONLY);
        }
        const missing = yield* create(h.tools("owner-chat"), { title: "x", project: "Nope" });
        expect(missing.isError).toBe(true);
        expect(missing.text).toContain("Rovenue");
        expect(yield* Cards.listByProject(h.otherId)).toHaveLength(0);
      }),
    ));

  test("AFT-614: the other board's Let agents manage cards off refuses it; nothing is made", () =>
    harness((h) =>
      Effect.gen(function* () {
        h.manageOff.add(h.otherId);
        const result = yield* create(h.tools("owner-chat"), { title: "Web billing", project: "Rovenue" });
        expect(result.isError).toBe(true);
        expect(result.text).toContain(otherProjectToolsOff("Rovenue"));
        expect(yield* Cards.listByProject(h.otherId)).toHaveLength(0);
      }),
    ));

  test("project naming this board makes an ordinary card here, from any chat", () =>
    harness((h) =>
      Effect.gen(function* () {
        const result = yield* create(h.tools("card-chat", { cardTurn: true }), { title: "Here", column: "todo", project: "broworks" });
        expect(result.isError).toBe(false);
        expect((yield* Cards.listByProject(h.homeId)).some((c) => c.title === "Here" && c.column === "todo")).toBe(true);
      }),
    ));
});

describe("board_update_card and the sandbox of the card it writes", () => {
  const edit = (servers: ReadonlyArray<TurnToolServer>, input: Record<string, unknown>) =>
    servers.flatMap((s) => s.tools).find((t) => t.name === "board_update_card")!.call(input) as Effect.Effect<TurnToolResult>;

  test("a sandboxed agent's edit of a waiting card keeps that card sandboxed; an unsandboxed one's does not", () =>
    harness((h) =>
      Effect.gen(function* () {
        yield* Threads.setSandbox("owner-chat", "off");
        expect((yield* edit(h.tools("owner-chat", { sandboxed: false }), { cardId: "card-1", body: "mine" })).isError).toBe(false);
        expect(yield* Cards.mustSandbox("card-1")).toBe(false);
        // A priority is no text its agent acts on.
        expect((yield* edit(h.tools("card-chat"), { cardId: "card-1", priority: "low" })).isError).toBe(false);
        expect(yield* Cards.mustSandbox("card-1")).toBe(false);
        expect((yield* edit(h.tools("card-chat"), { cardId: "card-1", body: "write outside" })).isError).toBe(false);
        expect(yield* Cards.mustSandbox("card-1")).toBe(true);
      }),
    ));

  test("a sandboxed agent's re-import of a ticket's card keeps it sandboxed", () =>
    harness((h) =>
      Effect.gen(function* () {
        yield* Threads.setSandbox("owner-chat", "off");
        const ticket = { source: "jira", sourceKey: "WEB-1" };
        const made = yield* create(h.tools("owner-chat", { sandboxed: false }), { title: "Ticket", body: "a", column: "backlog", ...ticket });
        expect(made.isError).toBe(false);
        const id = (yield* Cards.listByProject(h.homeId)).find((c) => c.sourceKey === "WEB-1")!.id;
        expect(yield* Cards.mustSandbox(id)).toBe(false);
        expect((yield* create(h.tools("card-chat"), { title: "Ticket", body: "b", column: "backlog", ...ticket })).isError).toBe(false);
        expect(yield* Cards.mustSandbox(id)).toBe(true);
      }),
    ));

  test("a card a sandboxed turn makes stays sandboxed, here or on another board, also once its thread's sandbox is off", () =>
    harness((h) =>
      Effect.gen(function* () {
        yield* Threads.setSandbox("owner-chat", "off");
        const make = (title: string, sandboxed: boolean, extra: Record<string, unknown> = {}) =>
          Effect.gen(function* () {
            expect((yield* create(h.tools("owner-chat", { sandboxed }), { title, body: "b", column: "backlog", ...extra })).isError).toBe(false);
            const all = [...(yield* Cards.listByProject(h.homeId)), ...(yield* Cards.listByProject(h.otherId))];
            return yield* Cards.mustSandbox(all.find((c) => c.title === title)!.id);
          });
        expect(yield* make("free", false)).toBe(false);
        expect(yield* make("held", true)).toBe(true);
        expect(yield* make("free there", false, { project: "Rovenue" })).toBe(false);
        expect(yield* make("held there", true, { project: "Rovenue" })).toBe(true);
        expect(yield* make("ticket", true, { source: "jira", sourceKey: "WEB-2" })).toBe(true);
      }),
    ));
});
