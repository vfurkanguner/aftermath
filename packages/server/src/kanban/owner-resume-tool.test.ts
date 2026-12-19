import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_STARTS_PER_TURN_MAX,
  ASK_OWNER_TO_START_MORE_COPY,
  CardBusy,
  DEFAULT_MODEL_ID,
  type TurnToolResult,
  type TurnToolServer,
} from "@aftermath/contracts";
import { Effect, Layer, Stream } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { AgentRegistry } from "../agents/registry.js";
import { ChatService, type TurnToolsProvider } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { TerminalService } from "../terminal/terminal-service.js";
import { agentToolsLayer, NOTHING_PAUSED, ownerResumeLine, ownerResumeNowLine, resumeBusyCopy } from "./agent-tools.js";
import { boardServiceLayer } from "./board-service.js";
import { boardSetupAgentLayer } from "./board-setup-agent-service.js";
import { KanbanEngine } from "./engine.js";
import { goalPlannerLayer } from "./goal-planner.js";

/*
 * AFT-604 (regression), through the real `board_resume_card` tool from the owner's own chat: an
 * errored card was refused with "Nothing of this card waits on a retry or a rate limit" because the
 * tool only called `engine.resumeNow`. The engine here is scripted: `resumeNow` never finds a paused
 * run (as for an errored card), and `resumeForOwner` answers what each case needs, asking the
 * turn's start slot (`mayStart`) the way the real one does before a restart.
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

type Outcome = "resumed-now" | "restarted" | "busy" | "nothing";

interface Harness {
  readonly projectId: string;
  /** What the scripted `resumeForOwner` does next. */
  next: Outcome;
  /** The starts it was granted (`mayStart` true) and refused. */
  readonly granted: number[];
  readonly tools: (turnId: string) => ReadonlyArray<TurnToolServer>;
}

const harness = <A>(body: (h: Harness) => Effect.Effect<A, unknown, SqlClient.SqlClient>) => {
  const dir = mkdtempSync(join(tmpdir(), "owner-resume-tool-"));
  dirs.push(dir);
  mkdirSync(join(dir, "proj"));
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      yield* Threads.insert({ id: "owner-chat", projectId: project.id, title: "Owner chat", agent: "claude", model: DEFAULT_MODEL_ID, permissionMode: "auto", accountId: "claude-default" });
      yield* Cards.insert({
        id: "card-1",
        projectId: project.id,
        column: "in_progress",
        rank: "a0",
        title: "errored",
        description: "",
        agent: "claude",
        model: DEFAULT_MODEL_ID,
        permissionMode: "auto",
        accountId: "claude-default",
      });
      yield* Cards.setAttention("card-1", "failed", "The card's run could not start.");
      const toolProviders: TurnToolsProvider[] = [];
      const h: Harness = { projectId: project.id, next: "restarted", granted: [], tools: () => [] };
      let runs = 0;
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
        agentSettings: () => ({ autoRounds: 3, agentRunDepth: 3, agentsManageCards: true }),
        maxRunning: () => 3,
        usedSlots: () => 0,
        testRunsRunning: () => 0,
        wholeSuiteRunning: () => 0,
        isReviewThread: () => false,
        selfMoveEnded: () => false,
        // An errored card: nothing waits on a retry or a rate limit.
        resumeNow: () => Effect.succeed(false),
        resumeForOwner: (_cardId: string, _caller: unknown, _starter: unknown, mayStart: () => boolean) =>
          Effect.suspend(() => {
            if (h.next === "resumed-now") return Effect.succeed({ kind: "resumed-now" });
            if (h.next === "nothing") return Effect.succeed({ kind: "nothing" });
            if (!mayStart()) return Effect.succeed({ kind: "capped" });
            h.granted.push(runs);
            if (h.next === "busy") return Effect.fail(new CardBusy({ reason: "running" }));
            runs += 1;
            return Effect.succeed({ kind: "restarted", start: { runId: `run-${runs}`, queued: true, undoMs: 0 } });
          }),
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
      const harnessed: Harness = Object.assign(h, {
        tools: (turnId: string) =>
          toolProviders.flatMap((p) =>
            p({
              threadId: "owner-chat",
              turnId,
              projectId: project.id,
              cwd: join(dir, "proj"),
              roots: [],
              sandboxed: true,
              caller: "local",
              starterAccountId: undefined,
              cardTurn: false,
              unattended: false,
              origin: "owner",
            }),
          ),
      });
      return yield* body(harnessed);
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

const resume = (servers: ReadonlyArray<TurnToolServer>): Effect.Effect<TurnToolResult> => {
  const tool = servers.flatMap((s) => s.tools).find((t) => t.name === "board_resume_card");
  if (tool === undefined) return Effect.die(new Error("no board_resume_card"));
  return tool.call({ cardId: "card-1" }) as Effect.Effect<TurnToolResult>;
};

const lines = Effect.map(CardActivity.list("card-1", 20), (l) => l.map((x) => x.text));

describe("board_resume_card from the owner's chat", () => {
  test("an errored card is restarted, not refused as nothing paused", () =>
    harness((h) =>
      Effect.gen(function* () {
        const result = yield* resume(h.tools("turn-1"));
        expect(result.isError).toBe(false);
        expect(result.text).not.toContain(NOTHING_PAUSED);
        expect(JSON.parse(result.text)).toMatchObject({ resumed: true, restarted: true, start: { runId: "run-1", queued: true } });
        expect(h.granted).toHaveLength(1);
        expect(yield* lines).toContain(ownerResumeLine("Claude", "Owner chat"));
      }),
    ));

  test("a paused run is resumed now, as before", () =>
    harness((h) =>
      Effect.gen(function* () {
        h.next = "resumed-now";
        const result = yield* resume(h.tools("turn-1"));
        expect(result.isError).toBe(false);
        const body = JSON.parse(result.text);
        expect(body).toMatchObject({ resumed: true });
        expect(body.restarted).toBeUndefined();
        expect(yield* lines).toContain(ownerResumeNowLine("Claude", "Owner chat"));
      }),
    ));

  test("nothing to resume is refused, saying so", () =>
    harness((h) =>
      Effect.gen(function* () {
        h.next = "nothing";
        const result = yield* resume(h.tools("turn-1"));
        expect(result.isError).toBe(true);
        expect(result.text).toContain(NOTHING_PAUSED);
      }),
    ));

  test("a refused restart gives its slot back and says why; the turn's starts are capped", () =>
    harness((h) =>
      Effect.gen(function* () {
        // One turn's tools (its start count lives with them).
        const turn = h.tools("turn-1");
        h.next = "busy";
        const busy = yield* resume(turn);
        expect(busy.isError).toBe(true);
        expect(busy.text).toContain(resumeBusyCopy("running"));
        // The refused restart took no start: the turn still has all of them.
        h.next = "restarted";
        for (let i = 0; i < AGENT_STARTS_PER_TURN_MAX; i++) {
          expect((yield* resume(turn)).isError).toBe(false);
        }
        const over = yield* resume(turn);
        expect(over.isError).toBe(true);
        expect(over.text).toContain(ASK_OWNER_TO_START_MORE_COPY);
        // Another turn starts afresh.
        expect((yield* resume(h.tools("turn-2"))).isError).toBe(false);
      }),
    ));
});
