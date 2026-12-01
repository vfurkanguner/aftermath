import { BoardRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { BoardService } from "../kanban/board-service.js";
import { KanbanEngine } from "../kanban/engine.js";
import { currentActor } from "../remote/caller.js";
import { TestReportCaps } from "../kanban/test-report-route.js";
import { worktreeChatBoardHandlers } from "../worktree-chats/handlers.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";

/**
 * The board RPCs: reads and card CRUD go to the board service, every run transition to the
 * engine. Repository defects become a typed `DbError` at this boundary. A worktree chat's
 * removal and Recreate (phase 10 T12) come from `worktree-chats/handlers.ts`.
 */
export const boardHandlersLayer = BoardRpcs.toLayer(
  Effect.gen(function* () {
    const board = yield* BoardService;
    const engine = yield* KanbanEngine;
    const reports = yield* TestReportCaps;
    const worktreeChats = yield* worktreeChatBoardHandlers;
    return {
      ...worktreeChats,
      WatchBoard: ({ projectId }) => board.watch(projectId).pipe(dbBoundaryStream("WatchBoard")),
      WatchAgentStarts: ({ projectIds }) => engine.agentStarts(projectIds),
      CreateCard: (payload) =>
        currentActor.pipe(
          Effect.flatMap((actor) => board.create({ ...payload, actor })),
          dbBoundary("CreateCard"),
        ),
      GetCard: ({ cardId }) => board.detail(cardId).pipe(dbBoundary("GetCard")),
      // Attribution (remote-access Task 11): a paired account's edit and move carry its actor.
      UpdateCard: (payload) =>
        currentActor.pipe(
          Effect.flatMap((actor) => board.update({ ...payload, actor })),
          dbBoundary("UpdateCard"),
        ),
      MoveCard: ({ cardId, toColumn, toIndex, confirmInterrupt }) =>
        currentActor
          .pipe(Effect.flatMap((actor) => engine.move({ cardId, toColumn, toIndex, confirmInterrupt: confirmInterrupt === true, actor })))
          .pipe(
            // Only an agent's move (board tools) is ever refused this way, never the owner's.
            Effect.catchTag("AgentMoveRefused", (e) => Effect.die(e)),
            Effect.flatMap((start) => Effect.map(board.cardView(cardId), (card) => ({ card, start }))),
            dbBoundary("MoveCard"),
          ),
      UndoStart: ({ cardId, runId }) =>
        engine.undo(cardId, runId).pipe(Effect.andThen(board.cardView(cardId)), dbBoundary("UndoStart")),
      ResumeCard: ({ cardId }) =>
        engine.resume(cardId).pipe(
          Effect.flatMap((start) => Effect.map(board.cardView(cardId), (card) => ({ card, start }))),
          dbBoundary("ResumeCard"),
        ),
      SetUpE2e: ({ cardId }) =>
        engine.setUpE2e(cardId).pipe(
          Effect.flatMap((start) => Effect.map(board.cardView(cardId), (card) => ({ card, start }))),
          dbBoundary("SetUpE2e"),
        ),
      OpenTestReport: ({ cardId }) =>
        board.cardView(cardId).pipe(
          Effect.andThen(reports.grant(cardId)),
          Effect.map((url) => ({ url })),
          dbBoundary("OpenTestReport"),
        ),
      StopCard: ({ cardId }) =>
        currentActor.pipe(
          Effect.flatMap((actor) => engine.stop(cardId, actor)),
          Effect.andThen(board.cardView(cardId)),
          dbBoundary("StopCard"),
        ),
      AddCardImage: ({ cardId, attachmentId }) =>
        currentActor.pipe(
          Effect.flatMap((actor) => board.addImage(cardId, attachmentId, actor)),
          dbBoundary("AddCardImage"),
        ),
      RemoveCardImage: ({ cardId, attachmentId }) =>
        currentActor.pipe(
          Effect.flatMap((actor) => board.removeImage(cardId, attachmentId, actor)),
          dbBoundary("RemoveCardImage"),
        ),
      RemoveWorktree: (payload) => board.removeWorktree(payload).pipe(dbBoundary("RemoveWorktree")),
      RecreateWorktree: ({ cardId }) => board.recreateWorktree(cardId).pipe(dbBoundary("RecreateWorktree")),
      DeleteCard: ({ cardId }) => board.remove(cardId).pipe(dbBoundary("DeleteCard")),
      ListOrphanWorktrees: ({ projectId }) =>
        board.listOrphans(projectId).pipe(dbBoundary("ListOrphanWorktrees")),
      RemoveOrphanWorktree: (payload) => board.removeOrphan(payload).pipe(dbBoundary("RemoveOrphanWorktree")),
      GetBoardSettings: () => Effect.sync(() => ({ maxRunning: engine.maxRunning(), ...engine.agentSettings() })),
      SetBoardSettings: ({ maxRunning, agentsManageCards, agentRunDepth }) =>
        Effect.gen(function* () {
          if (maxRunning !== undefined) yield* engine.setMaxRunning(maxRunning);
          yield* engine.setAgentSettings({
            ...(agentsManageCards === undefined ? {} : { agentsManageCards }),
            ...(agentRunDepth === undefined ? {} : { agentRunDepth }),
          });
          return { maxRunning: engine.maxRunning(), ...engine.agentSettings() };
        }).pipe(dbBoundary("SetBoardSettings")),
      GetTestSettings: ({ projectId }) => board.testSettings(projectId).pipe(dbBoundary("GetTestSettings")),
      SetTestSettings: (payload) => board.setTestSettings(payload).pipe(dbBoundary("SetTestSettings")),
    };
  }),
);
