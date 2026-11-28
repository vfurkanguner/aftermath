import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import {
  type AgentError,
  type AttachmentRejected,
  DEFAULT_CLAUDE_ACCOUNT_ID,
  InvalidTitle,
  NotFound,
  NotGitRepo,
  ThreadBusy,
  TITLE_MAX,
  type AgentEvent,
  type AgentId,
  type AgentInfo,
  type ApprovalDecision,
  type ApprovalNotPending,
  type EventBody,
  type PermissionMode,
  type Project,
  type RateLimitSignal,
  type Thread,
  type ThreadEvent,
  type TurnContext,
  type TurnInput,
  type Workspace,
} from "@aftermath/contracts";
import { Cause, Context, Deferred, Effect, Exit, FiberSet, Layer, Option, PubSub, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { AgentRegistry } from "../agents/registry.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import type { ThreadRow } from "../db/threads.js";
import { AttachmentStore } from "../media/attachment-store.js";
import { UsageService } from "../usage/usage-service.js";
import { excludedFor, workdirFor } from "../workdir.js";
import { ApprovalGate, isOutsideCwd } from "./approval-gate.js";
import {
  DELTA_COALESCE_MAX_CHARS,
  DELTA_COALESCE_MS,
  coalesceAgentGroups,
  makeToolCallLedger,
  makeWriteBarrier,
} from "./coalesce.js";
import { gitRoot } from "./git.js";
import { ThreadHub } from "./hub.js";

/** After an interrupt, how long the adapter gets to end its stream before it is cut. */
const INTERRUPT_GRACE_MS = 8_000;
const NO_RESULT_MESSAGE = "The agent stopped without a result.";
const INTERNAL_FAILURE_MESSAGE = "The turn stopped because of an internal error.";
/** Shown in the turn when the stored agent session no longer exists and a fresh one was used. */
export const FRESH_SESSION_NOTICE = "Previous Claude session not found; started a fresh session.";
const projectMissingMessage = (path: string) => `Project folder not found: ${path}`;
/** A card thread whose worktree folder is gone (removed, or deleted by hand). */
export const WORKTREE_MISSING_MESSAGE = "Worktree folder is missing";
/** A card thread whose worktree the owner removed: Recreate (or a move back to In Progress) restores it. */
export const WORKTREE_REMOVED_MESSAGE =
  "This card's worktree was removed. Press Recreate, or move the card back to In Progress.";

/** Who started a turn: the owner's own message, or the kanban engine for a card run. */
export type TurnOrigin = "owner" | "board";

/**
 * Turn lifecycle signals for the kanban engine (internal, never an RPC). `turn-ended` is
 * published after the terminal event is persisted and the thread is idle again.
 */
export type ThreadActivity =
  | {
      readonly type: "turn-started";
      readonly threadId: string;
      readonly turnId: string;
      readonly origin: TurnOrigin;
    }
  | {
      readonly type: "turn-ended";
      readonly threadId: string;
      readonly turnId: string;
      readonly outcome: "completed" | "failed" | "interrupted";
      readonly interruptReason?: InterruptReason;
      readonly message?: string;
    }
  /** After `turn-ended`, once the turn released the thread (it may take another turn now). */
  | { readonly type: "thread-idle"; readonly threadId: string };

type InterruptReason = Extract<EventBody, { readonly type: "turn-interrupted" }>["reason"];

type TerminalBody = Extract<
  EventBody,
  { readonly type: "turn-completed" | "turn-failed" | "turn-interrupted" }
>;
const USER_INTERRUPTED: TerminalBody = { type: "turn-interrupted", reason: "user" };
const failed = (message: string): TerminalBody => ({ type: "turn-failed", message });

const isAgentTerminal = (
  event: AgentEvent,
): event is Extract<AgentEvent, { readonly type: "turn-completed" | "turn-failed" }> =>
  event.type === "turn-completed" || event.type === "turn-failed";

/** True when the adapter failed because the session it was told to resume is gone. */
const resumeNotFound = (exit: Exit.Exit<void, AgentError>): boolean => {
  if (Exit.isSuccess(exit)) return false;
  const error = Cause.findErrorOption(exit.cause);
  return Option.isSome(error) && error.value.resumeNotFound === true;
};

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

interface RunningTurn {
  readonly turnId: string;
  readonly agent: AgentId;
  interrupted: boolean;
  /** Set once the turn is writing its terminal event; a late interrupt then does nothing. */
  ending: boolean;
  readonly interruptRequested: Deferred.Deferred<void>;
}

/** `withUsage` false while the usage back-fill runs: a partial total is never shown as final. */
const toThread = (row: ThreadRow, status: Thread["status"], withUsage: boolean): Thread => ({
  id: row.id,
  projectId: row.projectId,
  title: row.title,
  agent: row.agent,
  model: row.model,
  permissionMode: row.permissionMode,
  status,
  accountId: row.accountId,
  sandbox: row.sandbox,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  ...(row.usage === undefined || !withUsage ? {} : { usage: row.usage }),
  ...(row.worktree === undefined ? {} : { worktree: row.worktree }),
});

const validTitle = (raw: string): Effect.Effect<string, InvalidTitle> => {
  const title = raw.trim();
  if (title.length === 0) return Effect.fail(new InvalidTitle({ reason: "The title is empty." }));
  if (title.length > TITLE_MAX) {
    return Effect.fail(
      new InvalidTitle({ reason: `The title is longer than ${TITLE_MAX} characters.` }),
    );
  }
  return Effect.succeed(title);
};

const folderExists = (path: string): Effect.Effect<boolean> =>
  Effect.promise(() =>
    stat(path).then(
      (s) => s.isDirectory(),
      () => false,
    ),
  );

export interface ChatServiceShape {
  readonly getAgents: () => ReadonlyArray<AgentInfo>;
  readonly watchWorkspace: () => Stream.Stream<Workspace>;
  readonly addProject: (path: string) => Effect.Effect<Project, NotGitRepo>;
  readonly createThread: (p: {
    readonly projectId: string;
    readonly agent: AgentId;
    readonly model: string;
    readonly permissionMode: PermissionMode;
    readonly title: string;
  }) => Effect.Effect<Thread, NotFound | InvalidTitle>;
  readonly renameThread: (
    threadId: string,
    title: string,
  ) => Effect.Effect<Thread, NotFound | InvalidTitle>;
  readonly setPermissionMode: (
    threadId: string,
    mode: PermissionMode,
  ) => Effect.Effect<Thread, NotFound>;
  readonly sendMessage: (
    threadId: string,
    text: string,
    attachmentIds: ReadonlyArray<string>,
  ) => Effect.Effect<{ readonly turnId: string }, NotFound | ThreadBusy | AttachmentRejected>;
  readonly interruptTurn: (threadId: string) => Effect.Effect<void>;
  readonly respondToApproval: (
    threadId: string,
    requestId: string,
    decision: ApprovalDecision,
  ) => Effect.Effect<void, ApprovalNotPending>;
  readonly subscribeThread: (
    threadId: string,
    afterSeq: number,
  ) => Effect.Effect<Stream.Stream<ThreadEvent>, NotFound>;
  /** Diagnostics: running turns, a count only. */
  readonly stats: () => { readonly turns: number };
  /** Internal (the kanban engine): every turn's start and end, in order. */
  readonly activity: Stream.Stream<ThreadActivity>;
  /** Internal: `sendMessage` for a card run (origin `board`). */
  readonly sendFromBoard: (
    threadId: string,
    text: string,
    attachmentIds: ReadonlyArray<string>,
  ) => Effect.Effect<{ readonly turnId: string }, NotFound | ThreadBusy | AttachmentRejected>;
  /** Internal: a card's thread. No RPC title rules beyond `TITLE_MAX` (the card title's own cap). */
  readonly createThreadInternal: (p: {
    readonly projectId: string;
    readonly agent: AgentId;
    readonly model: string;
    readonly permissionMode: PermissionMode;
    readonly title: string;
  }) => Effect.Effect<Thread, NotFound>;
}

/** Every ChatRpcs procedure. DB failures surface as defects; the RPC layer maps them. */
export class ChatService extends Context.Service<ChatService, ChatServiceShape>()(
  "aftermath/ChatService",
) {}

export const chatServiceLayer = Layer.effect(
  ChatService,
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const hub = yield* ThreadHub;
    const gate = yield* ApprovalGate;
    const registry = yield* AgentRegistry;
    const attachments = yield* AttachmentStore;
    const usage = yield* UsageService;
    const withDb = Effect.provideContext(db);

    const turns = new Map<string, RunningTurn>();
    // Unbounded: the engine must see every start and end, in order. Ends with the server.
    const activityHub = yield* PubSub.unbounded<ThreadActivity>();
    yield* Effect.addFinalizer(() => PubSub.shutdown(activityHub));
    const publishActivity = (activity: ThreadActivity) =>
      PubSub.publish(activityHub, activity).pipe(Effect.asVoid);
    let shuttingDown = false;
    // Created before the shutdown finalizer, so (finalizers run in reverse) the flag is
    // set before the set interrupts the turns: a turn cut by shutdown writes nothing,
    // and boot recovery ends it as `app-restart` next time.
    const fibers = yield* FiberSet.make();
    // Thread totals appear in the sidebar and top bar once the usage back-fill is done.
    yield* FiberSet.run(fibers, usage.ready.pipe(Effect.andThen(Effect.suspend(() => hub.workspaceChanged))));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        shuttingDown = true;
      }),
    );

    const getThread = (threadId: string) =>
      Threads.get(threadId).pipe(
        withDb,
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(new NotFound({ what: "thread", id: threadId })),
            onSome: Effect.succeed,
          }),
        ),
      );

    const threadView = (threadId: string) =>
      Effect.map(getThread(threadId), (row) => toThread(row, hub.status(threadId), !usage.computing() && !usage.partial()));

    const buildWorkspace: Effect.Effect<Workspace> = Effect.gen(function* () {
      const projects = yield* Projects.list().pipe(withDb);
      const entries = yield* Effect.forEach(projects, (project) =>
        Effect.map(Threads.listByProject(project.id).pipe(withDb), (rows) => ({
          project,
          threads: rows.map((row) => toThread(row, hub.status(row.id), !usage.computing() && !usage.partial())),
        })),
      );
      return { projects: entries };
    });

    const runTurn = (thread: ThreadRow, project: Project, input: TurnInput, turn: RunningTurn) => {
      const threadId = thread.id;
      const { turnId } = turn;
      let terminalWritten = false;
      let released = false;

      /** Idle and free for the next turn; status goes first so a new turn's `running` wins. */
      const release = Effect.suspend(() => {
        if (released) return Effect.void;
        released = true;
        if (turns.get(threadId) !== turn) return Effect.void;
        return hub.setStatus(threadId, "idle").pipe(
          Effect.andThen(
            Effect.sync(() => {
              if (turns.get(threadId) === turn) turns.delete(threadId);
            }),
          ),
        );
      });

      // Pending approvals are cancelled before the terminal event, which is written once.
      const writeTerminal = (body: TerminalBody) =>
        Effect.sync(() => {
          turn.ending = true;
        }).pipe(
          Effect.andThen(gate.cancelAll(threadId)),
          Effect.andThen(hub.append(threadId, turnId, body)),
          Effect.andThen(
            Effect.sync(() => {
              terminalWritten = true;
              endedWith = body;
            }),
          ),
          Effect.andThen(log(`turn ${turnId} ended: ${body.type}`)),
        );

      /**
       * `turn-ended`, exactly once per turn (unless the process is shutting down), from the
       * `ensuring` block below: after the terminal was persisted, or, when it could not be
       * persisted (a DB defect), as `failed` with the internal-failure message, so the engine
       * never keeps a run Running. Published while the turn still holds the thread, so a next
       * turn's `turn-started` can never overtake it; `thread-idle` follows the release.
       */
      let endedWith: TerminalBody | undefined;
      let endPublished = false;
      const publishEnd = Effect.suspend(() => {
        if (endPublished) return Effect.void;
        endPublished = true;
        const body = endedWith ?? failed(INTERNAL_FAILURE_MESSAGE);
        return publishActivity(
          body.type === "turn-completed"
            ? { type: "turn-ended", threadId, turnId, outcome: "completed" }
            : body.type === "turn-failed"
              ? { type: "turn-ended", threadId, turnId, outcome: "failed", message: body.message }
              : { type: "turn-ended", threadId, turnId, outcome: "interrupted", interruptReason: body.reason },
        );
      });

      const produce: Effect.Effect<TerminalBody> = Effect.gen(function* () {
        if (turn.interrupted) return USER_INTERRUPTED;
        // The thread's workdir: a card's worktree, or the project root.
        const workdir = yield* workdirFor(thread.projectId, threadId).pipe(withDb, Effect.option);
        if (Option.isNone(workdir)) return failed(projectMissingMessage(project.path));
        const cwd = workdir.value.path;
        // A removed (or being removed) worktree is gone for the agent, whatever the disk says.
        const removed = workdir.value.kind === "worktree" && workdir.value.state !== "active";
        if (removed || !(yield* folderExists(cwd))) {
          return failed(
            removed
              ? WORKTREE_REMOVED_MESSAGE
              : workdir.value.kind === "worktree"
                ? WORKTREE_MISSING_MESSAGE
                : projectMissingMessage(cwd),
          );
        }
        // A root thread treats `.aftermath/` (the card worktrees) as outside its cwd.
        const excluded = yield* excludedFor(threadId).pipe(withDb);

        const adapter = registry.get(thread.agent);

        /** One run of the adapter; `captured` is the terminal it reported, if any. */
        const attempt = (resumeSessionId: string | null) =>
          Effect.gen(function* () {
            let captured: TerminalBody | undefined;
            /** Set when the group the Stop marker closed has been written: later output is dropped. */
            let stopped = false;
            // The approval gate is a second writer. Its request waits for its own tool call to be
            // stored (the ledger: an adapter may ask before the engine pulled the call), then for
            // every event already pulled (the barrier).
            const barrier = makeWriteBarrier();
            const calls = makeToolCallLedger();
            // The adapter reports this turn's own usage as the difference against the snapshot
            // the resumed session's previous turn stored; a fresh session has none.
            const usageBaseline =
              resumeSessionId === null ? null : yield* usage.baselineFor(threadId, resumeSessionId);
            const ctx: TurnContext = {
              threadId,
              turnId,
              cwd,
              model: thread.model,
              resumeSessionId,
              usageBaseline,
              input,
              approve: (ask) =>
                calls.stored(ask.toolCallId).pipe(
                  Effect.raceFirst(Deferred.await(turn.interruptRequested)),
                  Effect.andThen(barrier.drained),
                  Effect.andThen(
                    Effect.suspend(() =>
                      turn.interrupted ? Effect.succeed("deny" as const) : gate.approve(threadId, turnId, ask),
                    ),
                  ),
                ),
              isOutsideCwd: (toolName, input) => isOutsideCwd(cwd, toolName, input, excluded),
              // Phase 9 Task 0: compile defaults (the default account, no sandbox option) until
              // the account service and the sandbox policy are wired.
              account: { id: DEFAULT_CLAUDE_ACCOUNT_ID, kind: thread.agent, configDir: null },
              sandbox: null,
            };

            const write = (event: AgentEvent) =>
              Effect.suspend(() => {
                // Type narrowing only: rate-limit signals never reach a group (filtered above).
                if (event.type === "rate-limit") return Effect.void;
                // After Stop's group or a terminal event, nothing more from the adapter counts.
                if (stopped || captured !== undefined) return Effect.void;
                if (isAgentTerminal(event)) {
                  captured = event;
                  return Effect.void;
                }
                const persisted = hub.append(threadId, turnId, event);
                if (event.type === "tool-call") return persisted.pipe(Effect.andThen(calls.wrote(event.toolCallId)));
                // The trigger has projected the row by now: open usage watchers recompute.
                if (event.type === "usage") return persisted.pipe(Effect.andThen(usage.changed));
                return event.type === "session"
                  ? persisted.pipe(
                      Effect.andThen(Threads.setSessionId(threadId, event.sessionId).pipe(withDb)),
                    )
                  : persisted;
              });

            const exit = yield* adapter.startTurn(ctx).pipe(
              Stream.takeUntil(isAgentTerminal),
              // A rate-limit observation goes to `rate_limits`, never to the thread. It is taken
              // out before coalescing, so it can never split a run of deltas into two rows.
              Stream.tap((event) =>
                event.type === "rate-limit"
                  ? usage
                      .recordRateLimit(thread.agent, event)
                      .pipe(Effect.catchCause(() => log("rate limit not stored (database)")))
                  : Effect.void,
              ),
              Stream.filter((event): event is Exclude<AgentEvent, RateLimitSignal> => event.type !== "rate-limit"),
              Stream.tap(() => Effect.sync(barrier.enter)),
              // One row and one published event per window and part, not per adapter chunk.
              // Stop closes the open window: text produced before Stop is written (before the
              // `turn-interrupted` terminal), anything produced after it is dropped.
              coalesceAgentGroups(DELTA_COALESCE_MS, DELTA_COALESCE_MAX_CHARS, Deferred.await(turn.interruptRequested)),
              // The adapter's interrupt should end the stream; if it does not, cut it.
              Stream.interruptWhen(
                Deferred.await(turn.interruptRequested).pipe(Effect.delay(INTERRUPT_GRACE_MS)),
              ),
              Stream.runForEach((group) =>
                Effect.forEach(group.events, write, { discard: true }).pipe(
                  Effect.andThen(
                    Effect.suspend(() => {
                      if (group.stopped) stopped = true;
                      // After Stop's group or a terminal nothing more is stored: no ask may wait.
                      return stopped || captured !== undefined ? calls.close : Effect.void;
                    }),
                  ),
                  Effect.andThen(barrier.wrote(group.size)),
                ),
              ),
              Effect.exit,
              // However the stream ended, no ask may wait for a call that will never be stored.
              Effect.ensuring(calls.close),
            );
            return { exit, captured: captured as TerminalBody | undefined };
          });

        let { exit, captured } = yield* attempt(thread.agentSessionId);
        // The stored session is gone (pruned or deleted transcript): forget it, say so, and
        // run the turn once more without resume. A fresh run cannot hit this again, so no loop.
        if (!turn.interrupted && thread.agentSessionId !== null && resumeNotFound(exit)) {
          yield* Threads.clearSessionId(threadId).pipe(withDb);
          yield* hub.append(threadId, turnId, { type: "notice", text: FRESH_SESSION_NOTICE });
          yield* log(`turn ${turnId} resume session not found; retrying with a fresh session`);
          // A Stop during the bookkeeping above: no fresh run; the interrupt check below ends it.
          if (!turn.interrupted) ({ exit, captured } = yield* attempt(null));
        }

        // Deliberate (brief precedence): an interrupt that lands after the adapter's own
        // terminal was captured, but before it was written, still records the turn as
        // `turn-interrupted{user}`, because the owner asked to stop and the UI showed Stop.
        if (turn.interrupted) return USER_INTERRUPTED;
        if (Exit.isSuccess(exit)) return captured ?? failed(NO_RESULT_MESSAGE);
        if (shuttingDown) return yield* Effect.interrupt;
        const error = Cause.findErrorOption(exit.cause);
        if (Option.isSome(error)) return failed(error.value.message);
        if (Cause.hasInterruptsOnly(exit.cause)) return failed(NO_RESULT_MESSAGE);
        yield* log(`turn ${turnId} stream died`);
        return failed(INTERNAL_FAILURE_MESSAGE);
      });

      return produce.pipe(
        Effect.flatMap(writeTerminal),
        Effect.catchCause((cause) => {
          // Shutdown: write nothing; boot recovery ends the turn as `app-restart`.
          if (shuttingDown) return Effect.failCause(cause);
          if (terminalWritten) return log(`turn ${turnId} cleanup failed`);
          // A DB defect mid-turn: still try to end the turn exactly once.
          return log(`turn ${turnId} failed internally`).pipe(
            Effect.andThen(
              writeTerminal(turn.interrupted ? USER_INTERRUPTED : failed(INTERNAL_FAILURE_MESSAGE)),
            ),
            Effect.catchCause(() => log(`turn ${turnId} could not be ended (database)`)),
          );
        }),
        Effect.ensuring(
          Effect.suspend(() => {
            if (shuttingDown) {
              if (turns.get(threadId) === turn) turns.delete(threadId);
              return Effect.void;
            }
            return publishEnd.pipe(
              Effect.andThen(release),
              // The thread is free: the engine may start a card run queued on it.
              Effect.andThen(publishActivity({ type: "thread-idle", threadId })),
              Effect.andThen(Threads.touch(threadId).pipe(withDb)),
              Effect.andThen(hub.workspaceChanged),
              Effect.catchCause(() => log(`turn ${turnId} touch failed (database)`)),
            );
          }),
        ),
      );
    };

    const sendMessage = (
      threadId: string,
      text: string,
      attachmentIds: ReadonlyArray<string>,
      origin: TurnOrigin,
    ) =>
      Effect.gen(function* () {
        const thread = yield* getThread(threadId);
        const project = yield* Projects.get(thread.projectId).pipe(withDb);
        if (Option.isNone(project)) {
          return yield* Effect.fail(new NotFound({ what: "project", id: thread.projectId }));
        }
        const turn: RunningTurn = {
          turnId: randomUUID(),
          agent: thread.agent,
          interrupted: false,
          ending: false,
          interruptRequested: Deferred.makeUnsafe<void>(),
        };
        // Check-and-claim in one synchronous step: two sends cannot both pass.
        yield* Effect.suspend(() => {
          if (turns.has(threadId)) return Effect.fail(new ThreadBusy({ threadId }));
          turns.set(threadId, turn);
          return Effect.void;
        });

        // Set once the binding exists and no message carries it yet: only then is an unbind right.
        let bound = false;
        const start = Effect.gen(function* () {
          // Before anything is written: a rejected binding appends nothing.
          const turnAttachments = yield* attachments.bindForTurn(attachmentIds, threadId, turn.turnId);
          bound = turnAttachments.length > 0;
          const refs = turnAttachments.map(({ id, name, mime, kind, size }) => ({
            id,
            name,
            mime,
            kind,
            size,
          }));
          yield* gate.beginTurn(threadId, turn.turnId);
          yield* hub.setStatus(threadId, "running");
          // One transaction: a user message never exists without its turn.
          yield* hub.appendAll(threadId, turn.turnId, [
            refs.length === 0
              ? { type: "user-message", text }
              : { type: "user-message", text, attachments: refs },
            {
              type: "turn-started",
              agent: thread.agent,
              model: thread.model,
              permissionMode: thread.permissionMode,
            },
          ]);
          bound = false;
          yield* FiberSet.run(
            fibers,
            Effect.interruptible(
              runTurn(thread, project.value, { text, attachments: turnAttachments }, turn),
            ),
          );
          yield* log(`thread ${threadId} turn ${turn.turnId} started`);
          yield* publishActivity({ type: "turn-started", threadId, turnId: turn.turnId, origin });
          return { turnId: turn.turnId };
        });

        // Once claimed, either the turn fiber owns the claim or it is released here.
        return yield* start.pipe(
          Effect.onError(() =>
            Effect.suspend(() => {
              if (turns.get(threadId) !== turn) return Effect.void;
              turns.delete(threadId);
              // The turn never started: its attachments go back to pending.
              const unbind = bound ? attachments.unbindTurn(turn.turnId) : Effect.void;
              return unbind.pipe(
                Effect.andThen(gate.cancelAll(threadId)),
                Effect.andThen(hub.setStatus(threadId, "idle")),
                Effect.catchCause(() => Effect.void),
              );
            }),
          ),
          Effect.uninterruptible,
        );
      });

    const interruptTurn = (threadId: string) =>
      Effect.suspend(() => {
        const turn = turns.get(threadId);
        // A turn already writing its terminal is over: never let this reach the next turn.
        if (turn === undefined || turn.interrupted || turn.ending) return Effect.void;
        turn.interrupted = true;
        return Deferred.succeed(turn.interruptRequested, undefined).pipe(
          Effect.andThen(log(`thread ${threadId} turn ${turn.turnId} interrupt requested`)),
          Effect.andThen(
            gate
              .cancelAll(threadId)
              .pipe(Effect.catchCause(() => log(`turn ${turn.turnId} cancel failed (database)`))),
          ),
          // The adapter may take a while to stop; the RPC does not wait for it.
          // The adapter's interrupt is keyed by thread, so it only fires while this very
          // turn is still the running, non-ending one.
          Effect.andThen(
            FiberSet.run(
              fibers,
              Effect.interruptible(
                Effect.suspend(() =>
                  turns.get(threadId) === turn && !turn.ending
                    ? registry.get(turn.agent).interrupt(threadId)
                    : Effect.void,
                ),
              ),
            ),
          ),
          Effect.asVoid,
        );
      });

    const addProject = (path: string) =>
      Effect.gen(function* () {
        const real = yield* gitRoot(path);
        const project = yield* Projects.insertOrGet({ name: basename(real), path: real }).pipe(
          withDb,
        );
        yield* hub.workspaceChanged;
        return project;
      });

    const insertThread = (p: Parameters<ChatServiceShape["createThreadInternal"]>[0], title: string) =>
      Effect.gen(function* () {
        const project = yield* Projects.get(p.projectId).pipe(withDb);
        if (Option.isNone(project)) {
          return yield* Effect.fail(new NotFound({ what: "project", id: p.projectId }));
        }
        // The model is fixed for the thread's life: only an id the agent offers is stored.
        const offered = registry.get(p.agent).info.models.some((m) => m.id === p.model);
        if (!offered) return yield* Effect.fail(new NotFound({ what: "model", id: p.model }));
        const row = yield* Threads.insert({
          id: randomUUID(),
          projectId: p.projectId,
          title,
          agent: p.agent,
          model: p.model,
          permissionMode: p.permissionMode,
        }).pipe(withDb);
        yield* hub.workspaceChanged;
        return toThread(row, hub.status(row.id), !usage.computing() && !usage.partial());
      });

    const createThread: ChatServiceShape["createThread"] = (p) =>
      Effect.flatMap(validTitle(p.title), (title) => insertThread(p, title));

    /** A card title is already 1..TITLE_MAX; this only guards the cap and an empty title. */
    const CARD_THREAD_FALLBACK_TITLE = "Card";
    const createThreadInternal: ChatServiceShape["createThreadInternal"] = (p) =>
      insertThread(p, p.title.trim().slice(0, TITLE_MAX) || CARD_THREAD_FALLBACK_TITLE);

    const renameThread = (threadId: string, rawTitle: string) =>
      Effect.gen(function* () {
        const title = yield* validTitle(rawTitle);
        yield* getThread(threadId);
        yield* Threads.rename(threadId, title).pipe(withDb);
        yield* hub.workspaceChanged;
        return yield* threadView(threadId);
      });

    const setPermissionMode = (threadId: string, mode: PermissionMode) =>
      Effect.gen(function* () {
        yield* getThread(threadId);
        yield* Threads.setPermissionMode(threadId, mode).pipe(withDb);
        yield* hub.workspaceChanged;
        return yield* threadView(threadId);
      });

    const subscribeThread = (threadId: string, afterSeq: number) =>
      Effect.map(getThread(threadId), () => hub.subscribe(threadId, afterSeq));

    return ChatService.of({
      stats: () => ({ turns: turns.size }),
      getAgents: () => registry.list(),
      watchWorkspace: () =>
        hub
          .watchWorkspace(
            // A failed build skips that one emission; the stream lives on to the next change.
            buildWorkspace.pipe(
              Effect.map(Option.some),
              Effect.catchCause(() =>
                log("workspace build failed (database)").pipe(Effect.as(Option.none<Workspace>())),
              ),
            ),
          )
          .pipe(
            Stream.filter(Option.isSome),
            Stream.map((built) => built.value),
          ),
      addProject,
      createThread,
      renameThread,
      setPermissionMode,
      sendMessage: (threadId, text, attachmentIds) => sendMessage(threadId, text, attachmentIds, "owner"),
      sendFromBoard: (threadId, text, attachmentIds) => sendMessage(threadId, text, attachmentIds, "board"),
      createThreadInternal,
      activity: Stream.fromPubSub(activityHub),
      interruptTurn,
      respondToApproval: (threadId, requestId, decision) =>
        gate.respond(threadId, requestId, decision),
      subscribeThread,
    });
  }),
);
