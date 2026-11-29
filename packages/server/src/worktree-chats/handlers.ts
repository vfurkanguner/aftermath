import { Effect } from "effect";
import { dbBoundary } from "../handlers/chat.js";
import { BoardService } from "../kanban/board-service.js";

/**
 * Phase 10 T12: the two `BoardRpcs` procedures of a worktree chat's header menu, served by the
 * board service's own guarded removal and Recreate (scoped to `origin = 'chat'` rows). Spread
 * into `boardHandlersLayer`, which serves the rest of the group.
 */
export const worktreeChatBoardHandlers = Effect.gen(function* () {
  const board = yield* BoardService;
  return {
    RemoveThreadWorktree: (payload: { readonly threadId: string; readonly force: boolean; readonly deleteBranch: boolean }) =>
      board.removeForThread(payload).pipe(dbBoundary("RemoveThreadWorktree")),
    RecreateThreadWorktree: ({ threadId }: { readonly threadId: string }) =>
      board.recreateForThread(threadId).pipe(dbBoundary("RecreateThreadWorktree")),
  };
});
