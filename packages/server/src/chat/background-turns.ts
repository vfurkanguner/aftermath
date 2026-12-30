import type { AgentAdapter, TurnMcpServer } from "@aftermath/contracts";
import { UNPROMPTED_TURN_NOTICE } from "@aftermath/contracts";
import { Effect } from "effect";

/*
 * Work an agent does between turns (Claude's background subagents): who an unprompted turn runs
 * as, when one starts, and the session lifecycle the engine drives (stop one subagent, close a
 * thread's session). The engine (`chat-service.ts`) wires it to its turns, holds and the hub.
 */

/** Who started a turn, as the engine's `TurnCaller` (re-declared here to keep this module leaf). */
export type BackgroundCaller = "local" | "remote-owner" | "remote-non-owner";

/**
 * Who started a thread's last turn a message started, and with what: an unprompted turn is the
 * open session's own work, so it runs as that turn ran. A remote non-owner's session stays
 * sandboxed and asking and its asks stay that account's; a Test card's session keeps its turn
 * MCP servers (otherwise its options would differ from the session's and the adapter could not
 * run the work).
 */
export interface TurnStarter {
  readonly caller: BackgroundCaller;
  readonly accountId: string | undefined;
  readonly turnMcpServers: Readonly<Record<string, TurnMcpServer>> | undefined;
  /** An outside agent's message started it (`ChatServiceShape.sendOutside`). */
  readonly outside?: boolean;
}

/**
 * The origin of an unprompted turn: neither the owner nor the board started it. The board must
 * not read it as the owner replying on a card thread (that ends a live review).
 */
export const UNPROMPTED_ORIGIN = "agent" as const;

/**
 * Whether a turn holds until its background subagents end (`TurnContext.holdForBackground`): a
 * board run's does. Its run is live only while its turn runs, and its turn options (the review
 * preset, its disallowed tools, its verdict tool, a test run's preset and MCP servers) and its
 * verdict (accepted from the run's own turn only) are bound to that turn; an unprompted turn after
 * it would have none of them. So the run's turn takes the subagents' results itself.
 */
export const holdsForBackground = (origin: "owner" | "board" | typeof UNPROMPTED_ORIGIN): boolean =>
  origin === "board";

export { UNPROMPTED_TURN_NOTICE };
/**
 * Written at the end of an unprompted turn the agent streamed nothing for: its session ended (or
 * the thread's settings changed) between the work arriving and the turn starting.
 */
export const UNPROMPTED_LOST_NOTICE =
  "Claude could not pick the background work up: its session ended first. Send a message to continue.";
/**
 * AFT-603: the same, when the session did not end: it still runs other background work, and
 * this chat's settings changed since it started, so its answer could not be shown.
 */
export const UNPROMPTED_NOT_SHOWN_NOTICE =
  "Claude's answer to finished background work could not be shown: this thread's settings changed since its session started. Its other background work still runs. Send a message to continue.";

/** The notice for an unprompted turn the agent streamed nothing for. */
export const unpromptedLostNotice = (adapter: AgentAdapter | undefined, threadId: string): string =>
  adapter?.backgroundRunning?.(threadId) === true ? UNPROMPTED_NOT_SHOWN_NOTICE : UNPROMPTED_LOST_NOTICE;

export interface BackgroundTurnsDeps {
  /** True while the thread cannot start a turn (one runs, it is held, the server is stopping). */
  readonly blocked: (threadId: string) => boolean;
  /** The thread's agent; `undefined` when the thread is gone. */
  readonly adapterOf: (threadId: string) => Effect.Effect<AgentAdapter | undefined>;
  /** Starts the unprompted turn (the engine's send, with `unprompted`). */
  readonly sendUnprompted: (threadId: string, starter: TurnStarter | undefined) => Effect.Effect<unknown, unknown>;
  /** The agent's task id of the thread's running subagent line `runId` (the hub's). */
  readonly taskIdOf: (threadId: string, runId: string) => string | undefined;
  readonly log: (line: string) => Effect.Effect<void>;
}

export interface BackgroundTurns {
  /** Records who started a turn a message started (not an unprompted one). */
  readonly noteStarter: (threadId: string, starter: TurnStarter) => void;
  readonly starterOf: (threadId: string) => TurnStarter | undefined;
  /**
   * An unprompted turn for work the agent started on its own, when the thread is free and the
   * agent still has that work waiting; otherwise nothing (a turn that ends, or a hold that is
   * released, checks again). Never fails.
   */
  readonly startUnprompted: (threadId: string) => Effect.Effect<void>;
  /** Stops one subagent of the thread by its sidebar line. Never fails. */
  readonly stopSubagent: (threadId: string, runId: string) => Effect.Effect<void>;
  /** Stops one background task of the thread's agent by the agent's own id (a shell or a subagent). */
  readonly stopTask: (threadId: string, taskId: string) => Effect.Effect<void>;
  /**
   * An unprompted turn ended. If the agent streamed nothing in it (the turn was refused before the
   * adapter ran: a sandbox or account check, a missing folder; or the session was already gone),
   * the work it was for is dropped with the thread's session: it stays waiting otherwise, and the
   * next turn end would start the same refused turn again, without end. The next message resumes
   * the transcript in a new child.
   */
  readonly afterUnprompted: (threadId: string, streamed: boolean, adapter: AgentAdapter) => void;
  /** Ends the thread's open session (deleted, or moved to another account). */
  readonly closeThread: (threadId: string, adapter: AgentAdapter) => void;
  /** The thread is gone: nothing of it is kept. */
  readonly forget: (threadId: string) => void;
}

export const makeBackgroundTurns = (deps: BackgroundTurnsDeps): BackgroundTurns => {
  const starters = new Map<string, TurnStarter>();

  const startUnprompted = (threadId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (deps.blocked(threadId)) return;
      // A deleted thread has nothing to run (its session was closed with it).
      const adapter = yield* deps.adapterOf(threadId);
      if (adapter === undefined || adapter.pendingTurn?.(threadId) !== true) return;
      yield* deps.sendUnprompted(threadId, starters.get(threadId));
    }).pipe(Effect.catchCause(() => deps.log(`thread ${threadId} unprompted turn not started`)));

  const stopTask = (threadId: string, taskId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const adapter = yield* deps.adapterOf(threadId);
      const stop = adapter?.stopSubagent;
      if (stop !== undefined) yield* stop(threadId, taskId);
    });

  const stopSubagent = (threadId: string, runId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const taskId = deps.taskIdOf(threadId, runId);
      if (taskId !== undefined) yield* stopTask(threadId, taskId);
    }).pipe(Effect.catchCause(() => deps.log(`thread ${threadId} subagent not stopped`)));

  const closeThread = (threadId: string, adapter: AgentAdapter): void => {
    try {
      adapter.closeThread?.(threadId);
    } catch {
      // Best effort: an adapter that throws has nothing left to close.
    }
  };

  return {
    noteStarter: (threadId, starter) => {
      starters.set(threadId, starter);
    },
    starterOf: (threadId) => starters.get(threadId),
    startUnprompted,
    stopSubagent,
    stopTask,
    closeThread,
    afterUnprompted: (threadId, streamed, adapter) => {
      if (streamed || adapter.pendingTurn?.(threadId) !== true) return;
      // AFT-603: a session that still runs other background work keeps it: only the waiting
      // answer goes (closing would cut that work, though nothing ended).
      if (adapter.backgroundRunning?.(threadId) === true && adapter.dropPendingTurn !== undefined) {
        try {
          adapter.dropPendingTurn(threadId);
          return;
        } catch {
          // Falls back to the close.
        }
      }
      closeThread(threadId, adapter);
    },
    forget: (threadId) => {
      starters.delete(threadId);
    },
  };
};
