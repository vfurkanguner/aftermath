import {
  type AgentId,
  BOARD_SETUP_AGENT_KEY_PREFIX,
  BOARD_SETUP_SERVER_NAME,
  BOARD_SETUP_STEPS_MAX,
  BOARD_SETUP_TOOL_NAME,
  type BoardSetup,
  BoardSetupAgentState,
  BoardSetupAgentUnavailable,
  BoardSetupProposal,
  type BoardSetupRun,
  DEFAULT_MODEL_ID,
  NotFound,
  type TurnTool,
  type TurnToolResult,
} from "@aftermath/contracts";
import { Cause, Context, Effect, Fiber, Layer, Option, Schema, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { AccountService } from "../accounts/account-service.js";
import { resolveAccountFor } from "../accounts/resolve.js";
import { ChatService, type TurnCaller } from "../chat/chat-service.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import * as Threads from "../db/threads.js";
import { boardDefaultAccountFor, readBoardAgents } from "./board-agents.js";
import {
  checkProposal,
  PROPOSE_SETUP_DESCRIPTION,
  PROPOSE_SETUP_PARAM_DESCRIPTION,
  SETUP_DISALLOWED_TOOLS,
  SETUP_ENDED_WITHOUT_PROPOSAL,
  SETUP_FAILED,
  SETUP_NOT_A_SETUP_CHAT,
  SETUP_RECORDED,
  SETUP_STOPPED,
  SETUP_SYSTEM_PROMPT,
  SETUP_TIMED_OUT,
  SETUP_TURN_MAX_MS,
  setupPrompt,
  stepOf,
} from "./board-setup-agent.js";
import { projectKey } from "./e2e-config.js";

/*
 * Board setup by an agent (owner decision 2026-12-19). "Set up board" (`start`) sends one turn to
 * the project's setup chat (a real thread, reused while its agent stays the board's default),
 * read-only like a review turn (`SETUP_DISALLOWED_TOOLS`, sandboxed: an unattended chat), told by
 * `SETUP_SYSTEM_PROMPT` and seeded with `DetectBoardSetup`. Its tool calls are the sheet's live
 * steps; `board_propose_setup` hands in the proposal, kept per project
 * (`board.setupAgent.<projectId>`) with the chat and when the board was last set up. A turn that
 * ends without one fails the run (the sheet falls back to detection). The owner's own message in
 * the setup chat ("Ask the agent") is a setup turn too: it may hand in a new proposal.
 */

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

/** What is kept per project (JSON under `board.setupAgent.<projectId>`). */
const Stored = Schema.Struct({
  threadId: Schema.String,
  agent: Schema.String,
  proposal: Schema.optionalKey(BoardSetupProposal),
  proposedAt: Schema.optionalKey(Schema.String),
  lastSetUpAt: Schema.optionalKey(Schema.String),
});
type Stored = typeof Stored.Type;
const decodeStored = Schema.decodeUnknownOption(Schema.fromJsonString(Stored));

interface LiveStep {
  readonly id: string;
  readonly verb: string;
  readonly target: string;
  done: boolean;
}

/** A project's run while the service runs (the sheet's view of it is `viewOf`). */
interface Live {
  readonly projectId: string;
  readonly threadId: string;
  readonly agent: AgentId;
  /** The checkout (steps show paths relative to it). */
  readonly cwd: string;
  startedAt: string;
  state: BoardSetupRun["state"];
  turnId: string | null;
  steps: LiveStep[];
  proposal: BoardSetupProposal | undefined;
  proposedAt: string | undefined;
  proposedThisTurn: boolean;
  error: string | undefined;
  timedOut: boolean;
  fibers: ReadonlyArray<Fiber.Fiber<unknown, unknown>>;
}

const viewOf = (l: Live): BoardSetupRun => ({
  projectId: l.projectId,
  state: l.state,
  threadId: l.threadId,
  agent: l.agent,
  startedAt: l.startedAt,
  steps: l.steps.map(({ verb, target, done }) => ({ verb, target, done })),
  ...(l.proposal === undefined ? {} : { proposal: l.proposal }),
  ...(l.proposedAt === undefined ? {} : { proposedAt: l.proposedAt }),
  ...(l.error === undefined ? {} : { error: l.error }),
});

export interface BoardSetupAgentShape {
  /** "Set up board": the setup turn starts (a run already working is returned as it is). */
  readonly start: (
    projectId: string,
    detected: BoardSetup,
    starter: { readonly caller: TurnCaller; readonly accountId: string | undefined },
  ) => Effect.Effect<BoardSetupRun, NotFound | BoardSetupAgentUnavailable>;
  readonly get: (projectId: string) => Effect.Effect<BoardSetupAgentState>;
  readonly cancel: (projectId: string) => Effect.Effect<void>;
  /** `ApplyBoardSetup` ran: "Last set up" is now. */
  readonly markSetUp: (projectId: string) => Effect.Effect<void>;
  /** `board_propose_setup`'s handler (exported for its tests). */
  readonly propose: (threadId: string, input: Readonly<Record<string, unknown>>) => Effect.Effect<TurnToolResult>;
  /** The project whose setup chat `threadId` is (synchronous: the turn providers ask it). */
  readonly projectOfThread: (threadId: string) => string | undefined;
}

export class BoardSetupAgent extends Context.Service<BoardSetupAgent, BoardSetupAgentShape>()("aftermath/BoardSetupAgent") {}

export const boardSetupAgentLayer = Layer.effect(
  BoardSetupAgent,
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const withDb = Effect.provideContext(db);
    const chat = yield* ChatService;
    const accounts = yield* AccountService;
    const scope = yield* Effect.scope;

    const keyOf = (projectId: string) => projectKey(BOARD_SETUP_AGENT_KEY_PREFIX, projectId);
    const readStored = (projectId: string) =>
      Settings.get(keyOf(projectId)).pipe(
        withDb,
        Effect.map((raw) => (Option.isNone(raw) ? undefined : Option.getOrUndefined(decodeStored(raw.value)))),
      );
    const writeStored = (projectId: string, patch: Partial<Stored> & Pick<Stored, "threadId" | "agent">) =>
      Effect.gen(function* () {
        const before = yield* readStored(projectId);
        const next: Stored = { ...before, ...patch };
        yield* Settings.set(keyOf(projectId), JSON.stringify(next)).pipe(withDb);
      });

    /** thread id → project id: every project's setup chat. */
    const setupThreads = new Map<string, string>();
    const prefix = `${BOARD_SETUP_AGENT_KEY_PREFIX}.`;
    for (const [key, raw] of yield* Settings.listPrefix(prefix).pipe(withDb)) {
      const stored = Option.getOrUndefined(decodeStored(raw));
      if (stored !== undefined) setupThreads.set(stored.threadId, key.slice(prefix.length));
    }
    const live = new Map<string, Live>();

    const stopFibers = (l: Live) =>
      Effect.gen(function* () {
        const fibers = l.fibers;
        l.fibers = [];
        for (const f of fibers) yield* Fiber.interrupt(f);
      });

    /** The turn's tool calls as live steps (the run's view), until the turn ends. */
    const watch = (l: Live, turnId: string) =>
      Effect.gen(function* () {
        const events = yield* chat.subscribeThread(l.threadId, 0);
        yield* Stream.runForEach(events, (e) =>
          Effect.sync(() => {
            if (e.turnId !== turnId || l.turnId !== turnId) return;
            const body = e.body;
            if (body.type === "tool-call") {
              const step = stepOf(body.name, body.input, l.cwd);
              if (step === null) return;
              l.steps.push({ id: body.toolCallId, ...step, done: false });
              if (l.steps.length > BOARD_SETUP_STEPS_MAX) l.steps.splice(0, l.steps.length - BOARD_SETUP_STEPS_MAX);
            } else if (body.type === "tool-result") {
              const step = l.steps.find((s) => s.id === body.toolCallId);
              if (step !== undefined) step.done = true;
            }
          }),
        );
      }).pipe(Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.void)));

    /** The turn may run this long; then it is stopped (the run fails "took too long"). */
    const deadline = (l: Live, turnId: string) =>
      Effect.sleep(SETUP_TURN_MAX_MS).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (l.turnId !== turnId || l.state !== "working") return Effect.void;
            l.timedOut = true;
            return chat.interruptTurn(l.threadId, undefined, undefined, turnId).pipe(Effect.asVoid);
          }),
        ),
      );

    /** A setup turn began (ours, or the owner's message in the setup chat): the run works again. */
    const beginTurn = (l: Live, turnId: string) =>
      Effect.gen(function* () {
        if (l.turnId === turnId) return;
        yield* stopFibers(l);
        l.turnId = turnId;
        l.state = "working";
        l.steps = [];
        l.error = undefined;
        l.proposedThisTurn = false;
        l.timedOut = false;
        const watcher = yield* Effect.forkIn(watch(l, turnId), scope);
        const timer = yield* Effect.forkIn(deadline(l, turnId), scope);
        l.fibers = [watcher, timer];
      });

    const agentLabel = (agent: AgentId) => chat.getAgents().find((a) => a.id === agent)?.label ?? agent;

    /** Projects a start is at work on: a second one waits for it and returns its run (never two turns). */
    const starting = new Set<string>();
    const start: BoardSetupAgentShape["start"] = (projectId, detected, starter) =>
      Effect.gen(function* () {
        while (starting.has(projectId)) yield* Effect.sleep(50);
        const after = live.get(projectId);
        if (after !== undefined && after.state === "working") return viewOf(after);
        starting.add(projectId);
        return yield* startClaimed(projectId, detected, starter).pipe(Effect.ensuring(Effect.sync(() => starting.delete(projectId))));
      });

    const startClaimed: BoardSetupAgentShape["start"] = (projectId, detected, starter) =>
      Effect.gen(function* () {
        const project = yield* Projects.get(projectId).pipe(withDb);
        if (Option.isNone(project)) return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
        const running = live.get(projectId);
        if (running !== undefined && running.state === "working") return viewOf(running);
        const unavailable = (reason: "no-account" | "start-failed", message: string) =>
          Effect.fail(new BoardSetupAgentUnavailable({ reason, message }));

        const registered = chat.getAgents().map((a) => a.id);
        const board = yield* readBoardAgents(projectId, registered).pipe(withDb);
        const agent = board.defaultAgent;
        const all = yield* accounts.list();
        const kindOf = (id: string) => all.find((a) => a.id === id)?.kind;
        const accountId = yield* resolveAccountFor(accounts, agent, boardDefaultAccountFor(board.defaultAccountId, agent, kindOf)).pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        const account = accountId === null ? undefined : all.find((a) => a.id === accountId);
        if (accountId === null || account?.status === "needs-login") {
          return yield* unavailable("no-account", `No ${agentLabel(agent)} account is signed in, so this is what we detected.`);
        }

        // The setup chat: the last one while it exists and runs the board's agent; else a new one.
        const stored = yield* readStored(projectId);
        const kept = stored === undefined ? Option.none() : yield* Threads.get(stored.threadId).pipe(withDb);
        const reuse = Option.isSome(kept) && kept.value.agent === agent && kept.value.projectId === projectId ? kept.value.id : null;
        const threadId =
          reuse ??
          (yield* chat
            .createThreadInternal({
              projectId,
              agent,
              model: DEFAULT_MODEL_ID,
              permissionMode: "auto",
              title: `Set up ${project.value.name}`,
              accountId,
              parentThreadId: null,
              hidden: false,
            })
            .pipe(
              Effect.map((t) => t.id),
              Effect.catch(() => Effect.succeed(null)),
            ));
        if (threadId === null) return yield* unavailable("start-failed", "The setup thread could not be made, so this is what we detected.");
        if (reuse === null) yield* chat.workspaceChanged;
        setupThreads.set(threadId, projectId);
        yield* writeStored(projectId, { threadId, agent });

        const previous = live.get(projectId);
        if (previous !== undefined) yield* stopFibers(previous);
        const l: Live = {
          projectId,
          threadId,
          agent,
          cwd: project.value.path,
          startedAt: new Date().toISOString(),
          state: "working",
          turnId: null,
          steps: [],
          proposal: undefined,
          proposedAt: undefined,
          proposedThisTurn: false,
          error: undefined,
          timedOut: false,
          fibers: [],
        };
        live.set(projectId, l);
        const sent = yield* chat.sendFromBoard(threadId, setupPrompt(detected), [], undefined, starter.caller, starter.accountId).pipe(
          Effect.map((s) => s.turnId),
          Effect.catch((e: { readonly _tag?: string }) => Effect.succeed({ failed: e._tag === "ThreadBusy" ? "busy" : "failed" } as const)),
        );
        if (typeof sent !== "string") {
          if (live.get(projectId) === l) live.delete(projectId);
          return yield* unavailable(
            "start-failed",
            sent.failed === "busy" ? "The setup thread is busy: wait for its turn to end." : "The agent could not start, so this is what we detected.",
          );
        }
        yield* beginTurn(l, sent);
        yield* log(`board setup ${projectId}: started (${agent})`);
        return viewOf(l);
      });

    const get: BoardSetupAgentShape["get"] = (projectId) =>
      Effect.gen(function* () {
        const stored = yield* readStored(projectId);
        const lastSetUpAt = stored?.lastSetUpAt ?? null;
        const l = live.get(projectId);
        if (l !== undefined) return { run: viewOf(l), lastSetUpAt };
        if (stored?.proposal === undefined) return { run: null, lastSetUpAt };
        const run: BoardSetupRun = {
          projectId,
          state: "proposed",
          threadId: stored.threadId,
          agent: stored.agent as AgentId,
          startedAt: stored.proposedAt ?? "",
          steps: [],
          proposal: stored.proposal,
          ...(stored.proposedAt === undefined ? {} : { proposedAt: stored.proposedAt }),
        };
        return { run, lastSetUpAt };
      });

    const cancel: BoardSetupAgentShape["cancel"] = (projectId) =>
      Effect.gen(function* () {
        const l = live.get(projectId);
        if (l === undefined || l.state !== "working") return;
        if (l.turnId !== null) yield* chat.interruptTurn(l.threadId, undefined, undefined, l.turnId);
      });

    const markSetUp: BoardSetupAgentShape["markSetUp"] = (projectId) =>
      Effect.gen(function* () {
        const stored = yield* readStored(projectId);
        const next: Stored = { threadId: stored?.threadId ?? "", agent: stored?.agent ?? "", ...stored, lastSetUpAt: new Date().toISOString() };
        yield* Settings.set(keyOf(projectId), JSON.stringify(next)).pipe(withDb);
      });

    const propose: BoardSetupAgentShape["propose"] = (threadId, input) =>
      Effect.gen(function* () {
        const projectId = setupThreads.get(threadId);
        if (projectId === undefined) return { text: SETUP_NOT_A_SETUP_CHAT, isError: true };
        const checked = checkProposal(input.proposal);
        if ("refused" in checked) return { text: checked.refused, isError: true };
        const at = new Date().toISOString();
        const l = live.get(projectId);
        if (l !== undefined && l.threadId === threadId) {
          l.proposal = checked.proposal;
          l.proposedAt = at;
          l.proposedThisTurn = true;
        }
        const stored = yield* readStored(projectId);
        yield* writeStored(projectId, { threadId, agent: l?.agent ?? stored?.agent ?? "", proposal: checked.proposal, proposedAt: at });
        yield* log(`board setup ${projectId}: proposal handed in`);
        return { text: SETUP_RECORDED, isError: false };
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.succeed({ text: "The proposal could not be stored.", isError: true }),
        ),
      );

    const proposeTool = (threadId: string): TurnTool => ({
      name: BOARD_SETUP_TOOL_NAME,
      description: PROPOSE_SETUP_DESCRIPTION,
      params: [{ name: "proposal", description: PROPOSE_SETUP_PARAM_DESCRIPTION, required: true }],
      call: (input) => propose(threadId, input),
    });

    // A setup chat reads only, whoever sends there (the setup run or the owner's own message).
    chat.addTurnPrompt(({ threadId }) =>
      Effect.succeed(
        setupThreads.has(threadId)
          ? { systemPromptAppend: SETUP_SYSTEM_PROMPT, disallowedTools: SETUP_DISALLOWED_TOOLS, timeLimitMs: SETUP_TURN_MAX_MS }
          : {},
      ),
    );
    chat.addTurnTools(({ threadId }) =>
      setupThreads.has(threadId) ? [{ name: BOARD_SETUP_SERVER_NAME, tools: [proposeTool(threadId)] }] : [],
    );

    const onActivity = (a: Stream.Success<typeof chat.activity>) =>
      Effect.gen(function* () {
        const projectId = setupThreads.get(a.threadId);
        if (projectId === undefined) return;
        let l = live.get(projectId);
        if (a.type === "turn-started") {
          if (l === undefined || l.threadId !== a.threadId) {
            // The owner's message in a setup chat the app no longer tracks (after a restart, or an older one).
            const stored = yield* readStored(projectId);
            if (stored === undefined || stored.threadId !== a.threadId) return;
            const project = yield* Projects.get(projectId).pipe(withDb);
            l = {
              projectId,
              threadId: a.threadId,
              agent: stored.agent as AgentId,
              cwd: Option.isSome(project) ? project.value.path : "",
              startedAt: new Date().toISOString(),
              state: "working",
              turnId: null,
              steps: [],
              proposal: stored.proposal,
              proposedAt: stored.proposedAt,
              proposedThisTurn: false,
              error: undefined,
              timedOut: false,
              fibers: [],
            };
            live.set(projectId, l);
          }
          yield* beginTurn(l, a.turnId);
          return;
        }
        if (a.type !== "turn-ended") return;
        if (l === undefined || l.threadId !== a.threadId || l.turnId !== a.turnId || l.state !== "working") return;
        yield* stopFibers(l);
        if (l.proposedThisTurn || l.proposal !== undefined) {
          l.state = "proposed";
          return;
        }
        l.state = "failed";
        l.error = l.timedOut
          ? SETUP_TIMED_OUT
          : a.outcome === "completed"
            ? SETUP_ENDED_WITHOUT_PROPOSAL
            : a.outcome === "interrupted"
              ? SETUP_STOPPED
              : SETUP_FAILED;
        yield* log(`board setup ${projectId}: ended without a proposal (${a.outcome})`);
      }).pipe(Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log("board setup activity failed"))));
    yield* Effect.forkScoped(Stream.runForEach(chat.activity, onActivity));
    // Let the forked fiber attach its `chat.activity` subscription before returning the service.
    yield* Effect.yieldNow;

    return {
      start,
      get,
      cancel,
      markSetUp,
      propose,
      projectOfThread: (threadId) => setupThreads.get(threadId),
    } satisfies BoardSetupAgentShape;
  }),
);
