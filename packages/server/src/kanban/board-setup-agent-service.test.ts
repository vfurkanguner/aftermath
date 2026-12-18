import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOARD_SETUP_SERVER_NAME,
  type BoardSetup,
  BoardSetupAgentUnavailable,
  type BoardSetupProposal,
  DEFAULT_MODEL_ID,
  type ThreadEvent,
  type TurnToolServer,
} from "@aftermath/contracts";
import { Context, Effect, Layer, PubSub, Stream } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { ChatService, type ThreadActivity, type TurnPromptProvider, type TurnToolsProvider } from "../chat/chat-service.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { SETUP_DISALLOWED_TOOLS, SETUP_ENDED_WITHOUT_PROPOSAL, SETUP_NOT_A_SETUP_CHAT, SETUP_RECORDED, SETUP_STOPPED } from "./board-setup-agent.js";
import { BoardSetupAgent, boardSetupAgentLayer } from "./board-setup-agent-service.js";

/*
 * Board setup by an agent: the service against a real database with a scripted chat. The tests
 * stand in for the setup turn: they read what was sent, emit its tool calls and hand in the
 * proposal through `board_propose_setup`, as the agent would.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PROPOSAL: BoardSetupProposal = {
  packageManager: { name: "pnpm", reason: "pnpm-lock.yaml" },
  worktreeSetup: { value: "pnpm install --frozen-lockfile", reason: "CI installs so" },
  e2eCommand: { value: null, reason: "No e2e suite" },
  mergeChecks: [{ label: "Unit tests", command: "pnpm test", reason: "CI runs it" }],
  autoMerge: { value: false, reason: "No CI yet" },
  template: { value: "ship", reason: "Code with tests" },
  environment: [],
  warnings: [],
  questions: [],
};

const DETECTED: BoardSetup = {
  projectId: "p",
  packageManager: { name: "pnpm", lockfile: "pnpm-lock.yaml", pinned: null, corepack: false },
  workspaces: { enabled: false, packages: [], taskRunner: "none" },
  scripts: ["test"],
  workspaceScripts: [],
  profileEdited: false,
  e2e: { configFile: null, defaultCommand: "", suggestedCommand: null, command: "", scripts: [] },
  worktreeSetup: { suggested: "", current: "" },
  mergeChecks: { defaults: [], current: [], autoMerge: false },
  scannedAt: "2026-12-19T00:00:00.000Z",
  warnings: [],
};

const stub = <T>(overrides: Record<string, unknown> = {}): T =>
  new Proxy(overrides, {
    get: (target, key) => {
      if (key in target) return target[key as string];
      if (key === "then") return undefined;
      return () => Effect.void;
    },
  }) as T;

interface Harness {
  readonly setup: BoardSetupAgent["Service"];
  readonly projectId: string;
  readonly cwd: string;
  readonly sent: Array<{ readonly threadId: string; readonly text: string; readonly turnId: string }>;
  readonly interrupted: string[];
  /** The account's status the next start sees. */
  readonly account: { status: "ok" | "needs-login" };
  readonly emit: (a: ThreadActivity) => Effect.Effect<void>;
  readonly event: (e: ThreadEvent) => Effect.Effect<void>;
  readonly tools: (threadId: string) => ReadonlyArray<TurnToolServer>;
  readonly prompts: TurnPromptProvider[];
}

const settle = Effect.sleep("30 millis");

const harness = <A>(body: (h: Harness) => Effect.Effect<A, unknown, SqlClient.SqlClient>) => {
  const dir = mkdtempSync(join(tmpdir(), "board-setup-agent-"));
  dirs.push(dir);
  mkdirSync(join(dir, "proj"));
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      const project = yield* Projects.insertOrGet({ name: "proj", path: join(dir, "proj") });
      const hub = yield* PubSub.unbounded<ThreadActivity>();
      const events = yield* PubSub.unbounded<ThreadEvent>();
      const sent: Harness["sent"] = [];
      const interrupted: string[] = [];
      const toolProviders: TurnToolsProvider[] = [];
      const prompts: TurnPromptProvider[] = [];
      const account: Harness["account"] = { status: "ok" };
      let threads = 0;
      let turns = 0;
      const chat = stub<ChatService["Service"]>({
        activity: Stream.fromPubSub(hub),
        getAgents: () => [{ id: "claude", label: "Claude Code" }],
        addTurnTools: (p: TurnToolsProvider) => toolProviders.push(p),
        addTurnPrompt: (p: TurnPromptProvider) => prompts.push(p),
        workspaceChanged: Effect.void,
        subscribeThread: () => Effect.succeed(Stream.fromPubSub(events)),
        createThreadInternal: (p: { title: string }) =>
          Effect.gen(function* () {
            threads += 1;
            const id = `setup-chat-${threads}`;
            yield* Threads.insert({
              id,
              projectId: project.id,
              title: p.title,
              agent: "claude",
              model: DEFAULT_MODEL_ID,
              permissionMode: "auto",
              accountId: "claude-default",
              parentThreadId: null,
            });
            return { id };
          }).pipe(Effect.provideContext(db)),
        sendFromBoard: (threadId: string, text: string) =>
          Effect.sync(() => {
            turns += 1;
            const turnId = `turn-${turns}`;
            sent.push({ threadId, text, turnId });
            return { turnId };
          }),
        interruptTurn: (threadId: string) => Effect.sync(() => interrupted.push(threadId)).pipe(Effect.as(true)),
      });
      const claude = () => ({ id: "claude-default", kind: "claude", status: account.status });
      const deps = Layer.mergeAll(
        Layer.succeed(ChatService, chat),
        Layer.succeed(
          AccountService,
          stub<AccountService["Service"]>({
            list: () => Effect.succeed([claude()]),
            defaultFor: () => Effect.succeed(claude()),
            get: () => Effect.succeed(claude()),
            contextFor: () => Effect.succeed(claude()),
          }),
        ),
      );
      const services = yield* Layer.build(boardSetupAgentLayer.pipe(Layer.provide(deps), Layer.provide(Layer.succeedContext(db))));
      const setup = Context.get(services, BoardSetupAgent);
      return yield* body({
        setup,
        projectId: project.id,
        cwd: join(dir, "proj"),
        sent,
        interrupted,
        account,
        emit: (a) => PubSub.publish(hub, a).pipe(Effect.andThen(settle), Effect.asVoid),
        event: (e) => PubSub.publish(events, e).pipe(Effect.andThen(settle), Effect.asVoid),
        tools: (threadId) =>
          toolProviders.flatMap((p) =>
            p({
              threadId,
              turnId: "t",
              projectId: project.id,
              cwd: join(dir, "proj"),
              roots: [],
              sandboxed: true,
              caller: "local",
              starterAccountId: undefined,
              cardTurn: false,
              unattended: true,
              origin: "board",
            }),
          ),
        prompts,
      });
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

const LOCAL = { caller: "local" as const, accountId: undefined };

const propose = (servers: ReadonlyArray<TurnToolServer>, proposal: unknown) => {
  const tool = servers.flatMap((s) => s.tools).find((t) => t.name === "board_propose_setup");
  if (tool === undefined) return Effect.die(new Error("no board_propose_setup"));
  return tool.call({ proposal: typeof proposal === "string" ? proposal : JSON.stringify(proposal) });
};

const ended = (threadId: string, turnId: string, outcome: "completed" | "failed" | "interrupted" = "completed"): ThreadActivity => ({
  type: "turn-ended",
  threadId,
  turnId,
  outcome,
  origin: "board",
  at: 0,
});

describe("board setup by an agent", () => {
  test("Set up board starts a read-only turn in the project's setup chat; the proposal it hands in is kept", () =>
    harness((h) =>
      Effect.gen(function* () {
        const run = yield* h.setup.start(h.projectId, DETECTED, LOCAL);
        expect(run.state).toBe("working");
        expect(h.sent).toHaveLength(1);
        expect(h.sent[0]!.threadId).toBe(run.threadId);
        expect(h.sent[0]!.text.startsWith("Inspect")).toBe(true);
        // Read-only, like a review turn; its only tool is the proposal.
        const options = yield* h.prompts[0]!({ threadId: run.threadId, turnId: "turn-1", projectId: h.projectId });
        expect(options.disallowedTools).toEqual(SETUP_DISALLOWED_TOOLS);
        expect(options.systemPromptAppend).toContain("board_propose_setup");
        const servers = h.tools(run.threadId);
        expect(servers.map((s) => s.name)).toEqual([BOARD_SETUP_SERVER_NAME]);
        expect(servers[0]!.tools.map((t) => t.name)).toEqual(["board_propose_setup"]);
        // Another chat gets nothing from it.
        expect(h.tools("other-chat")).toEqual([]);
        expect(yield* h.prompts[0]!({ threadId: "other-chat", turnId: "x", projectId: h.projectId })).toEqual({});

        // A second Set up board while it works is the same run.
        const again = yield* h.setup.start(h.projectId, DETECTED, LOCAL);
        expect(again.threadId).toBe(run.threadId);
        expect(h.sent).toHaveLength(1);

        // Its tool calls are the live steps, done once their result is in.
        yield* settle;
        yield* h.event({
          threadId: run.threadId,
          seq: 1,
          turnId: "turn-1",
          at: "",
          body: { type: "tool-call", toolCallId: "c1", name: "Read", input: { file_path: `${h.cwd}/package.json` } },
        });
        yield* h.event({ threadId: run.threadId, seq: 2, turnId: "turn-1", at: "", body: { type: "tool-result", toolCallId: "c1", output: "{}", isError: false } });
        yield* h.event({
          threadId: run.threadId,
          seq: 3,
          turnId: "turn-1",
          at: "",
          body: { type: "tool-call", toolCallId: "c2", name: "Bash", input: { command: "pnpm --version" } },
        });
        // Another turn's calls are not this run's.
        yield* h.event({
          threadId: run.threadId,
          seq: 4,
          turnId: "turn-0",
          at: "",
          body: { type: "tool-call", toolCallId: "c0", name: "Read", input: { file_path: "old" } },
        });
        expect((yield* h.setup.get(h.projectId)).run!.steps).toEqual([
          { verb: "Read", target: "package.json", done: true },
          { verb: "Run", target: "pnpm --version", done: false },
        ]);

        // A bad proposal is refused with why; the agent fixes it and calls again.
        const bad = yield* propose(servers, { ...PROPOSAL, template: { value: "nope", reason: "r" } });
        expect(bad.isError).toBe(true);
        expect(bad.text).toContain("shape");
        const good = yield* propose(servers, PROPOSAL);
        expect(good).toEqual({ text: SETUP_RECORDED, isError: false });
        yield* h.emit(ended(run.threadId, "turn-1"));
        const state = yield* h.setup.get(h.projectId);
        expect(state.run?.state).toBe("proposed");
        expect(state.run?.proposal).toEqual(PROPOSAL);
        expect(state.lastSetUpAt).toBeNull();

        // Applying it: "Last set up" is now.
        yield* h.setup.markSetUp(h.projectId);
        expect((yield* h.setup.get(h.projectId)).lastSetUpAt).not.toBeNull();

        // Set up again: the same setup chat, a fresh run.
        const second = yield* h.setup.start(h.projectId, DETECTED, LOCAL);
        expect(second.threadId).toBe(run.threadId);
        expect(second.proposal).toBeUndefined();
        expect(h.sent).toHaveLength(2);
      }),
    ));

  test("two Set up board at once start one turn and share its run", () =>
    harness((h) =>
      Effect.gen(function* () {
        const [a, b] = yield* Effect.all([h.setup.start(h.projectId, DETECTED, LOCAL), h.setup.start(h.projectId, DETECTED, LOCAL)], {
          concurrency: "unbounded",
        });
        expect(a.threadId).toBe(b.threadId);
        expect(h.sent).toHaveLength(1);
        expect((yield* h.setup.get(h.projectId)).run?.state).toBe("working");
      }),
    ));

  test("a turn that ends without a proposal fails the run; Cancel stops the turn", () =>
    harness((h) =>
      Effect.gen(function* () {
        const run = yield* h.setup.start(h.projectId, DETECTED, LOCAL);
        yield* h.emit(ended(run.threadId, "turn-1"));
        const failed = (yield* h.setup.get(h.projectId)).run!;
        expect(failed.state).toBe("failed");
        expect(failed.error).toBe(SETUP_ENDED_WITHOUT_PROPOSAL);

        const next = yield* h.setup.start(h.projectId, DETECTED, LOCAL);
        yield* h.setup.cancel(h.projectId);
        expect(h.interrupted).toEqual([next.threadId]);
        yield* h.emit(ended(next.threadId, "turn-2", "interrupted"));
        expect((yield* h.setup.get(h.projectId)).run).toMatchObject({ state: "failed", error: SETUP_STOPPED });
      }),
    ));

  test("the owner's message in the setup chat works again and may re-propose", () =>
    harness((h) =>
      Effect.gen(function* () {
        const run = yield* h.setup.start(h.projectId, DETECTED, LOCAL);
        yield* propose(h.tools(run.threadId), PROPOSAL);
        yield* h.emit(ended(run.threadId, "turn-1"));
        yield* h.emit({ type: "turn-started", threadId: run.threadId, turnId: "owner-turn", origin: "owner" });
        expect((yield* h.setup.get(h.projectId)).run?.state).toBe("working");
        yield* propose(h.tools(run.threadId), { ...PROPOSAL, autoMerge: { value: true, reason: "Asked by the owner" } });
        yield* h.emit(ended(run.threadId, "owner-turn"));
        const state = (yield* h.setup.get(h.projectId)).run!;
        expect(state.state).toBe("proposed");
        expect(state.proposal?.autoMerge.value).toBe(true);
      }),
    ));

  test("no signed-in account: unavailable (the sheet shows the detection); another chat cannot propose", () =>
    harness((h) =>
      Effect.gen(function* () {
        h.account.status = "needs-login";
        const refused = yield* Effect.flip(h.setup.start(h.projectId, DETECTED, LOCAL));
        expect(refused).toBeInstanceOf(BoardSetupAgentUnavailable);
        expect((refused as BoardSetupAgentUnavailable).reason).toBe("no-account");
        expect(h.sent).toHaveLength(0);
        const out = yield* h.setup.propose("some-chat", { proposal: JSON.stringify(PROPOSAL) });
        expect(out).toEqual({ text: SETUP_NOT_A_SETUP_CHAT, isError: true });
        expect((yield* h.setup.get(h.projectId)).run).toBeNull();
      }),
    ));
});
